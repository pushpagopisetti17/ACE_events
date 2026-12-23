import crypto from "crypto";
import QRCode from "qrcode";
import mongoose from "mongoose";
import CheckIn from "../models/CheckIn.js";
import Event from "../models/Event.js";
import {
    findAcmMemberInAceReg,
    findAcmMemberByStudentToken,
    findEvolvexRegistrationByAcmId,
    findEvolvexRegistrationByQrToken,
    findEvolvexRegistrationByEmail,
    getEvolvexAcmIdByEmailMap,
} from "../config/externalDbs.js";

const ACM_ID_PATTERN = /^\d{2}(?:ACM|ACE)[A-Z0-9]+$/i;
const EVOLVEX_QR_PATTERN = /^EVOV?LEX-/i;
const EVOLVEX_HOST_PATTERN = /evolv?ex|evovlex/i;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVALID_STATUS_PATTERN = /^(invalid|cancelled|canceled|rejected|failed|pending|unpaid|refunded|expired|revoked|blocked|incomplete)$/i;
const TWELVE_DIGIT_UTR_PATTERN = /^\d{12}$/;

const isEvolvexEvent = (event) => {
    const name = String(event?.eventName || "").trim();
    return EVOLVEX_HOST_PATTERN.test(name);
};

/*
 * Check explicit registration/payment status fields if present on an external record.
 */
const hasInvalidExternalStatus = (reg = {}) => {
    const regStatus = reg.registrationStatus ?? reg.status;
    if (regStatus !== undefined && regStatus !== null && String(regStatus).trim() !== "") {
        if (INVALID_STATUS_PATTERN.test(String(regStatus).trim())) {
            return { invalid: true, reason: `Registration status is "${String(regStatus).trim()}".` };
        }
    }
    const payStatus = reg.paymentStatus;
    if (payStatus !== undefined && payStatus !== null && String(payStatus).trim() !== "") {
        if (INVALID_STATUS_PATTERN.test(String(payStatus).trim())) {
            return { invalid: true, reason: `Payment status is "${String(payStatus).trim()}".` };
        }
    }
    return { invalid: false, reason: "" };
};

/*
 * Authoritative validation for Non-ACM EvolveX registrations.
 * Requires:
 *   - isAcmMember === false
 *   - valid email address
 *   - declarationConfirmed !== false
 *   - valid paymentMode ("Online" or "Offline"; never "Free")
 *   - for "Online", if utrId is present it must be 12 numeric digits
 *   - no explicitly invalid registration/payment status
 */
const validateEvolvexNonAcmRegistration = (evolvexReg) => {
    if (!evolvexReg) {
        return {
            valid: false,
            code: "EVOLVEX_REGISTRATION_NOT_FOUND",
            message: "No EvolveX registration found for this participant.",
        };
    }

    if (evolvexReg.isAcmMember === true) {
        return {
            valid: false,
            code: "WRONG_CATEGORY",
            message:
                "This participant is registered as an ACM member. Please verify them using their ACM membership card QR or ACM ID instead.",
        };
    }

    if (evolvexReg.isAcmMember !== false) {
        return {
            valid: false,
            code: "INVALID_REGISTRATION_STATUS",
            message: "Participant membership category is missing or invalid in EvolveX registrations.",
        };
    }

    const email = String(evolvexReg.email || "").trim().toLowerCase();
    if (!email || !EMAIL_PATTERN.test(email)) {
        return {
            valid: false,
            code: "INVALID_REGISTRATION_STATUS",
            message: "EvolveX registration is missing a valid email address.",
        };
    }

    if (evolvexReg.declarationConfirmed === false) {
        return {
            valid: false,
            code: "INVALID_REGISTRATION_STATUS",
            message: "EvolveX registration declaration is not confirmed.",
        };
    }

    const statusCheck = hasInvalidExternalStatus(evolvexReg);
    if (statusCheck.invalid) {
        return {
            valid: false,
            code: "INVALID_REGISTRATION_STATUS",
            message: `Invalid EvolveX registration: ${statusCheck.reason}`,
        };
    }

    const paymentMode = String(evolvexReg.paymentMode || "").trim();
    if (!["Online", "Offline"].includes(paymentMode)) {
        return {
            valid: false,
            code: "INVALID_PAYMENT_STATUS",
            message:
                paymentMode === "Free"
                    ? "Invalid payment mode (Free) for a non-ACM EvolveX registration."
                    : `Invalid payment mode "${paymentMode || "missing"}" for a non-ACM EvolveX registration.`,
        };
    }

    if (paymentMode === "Online") {
        const utrId = String(evolvexReg.utrId || "").trim();
        if (utrId && !TWELVE_DIGIT_UTR_PATTERN.test(utrId)) {
            return {
                valid: false,
                code: "INVALID_PAYMENT_STATUS",
                message: "Non-ACM online registration has an invalid payment reference (UTR).",
            };
        }
    }

    return { valid: true, email, paymentMode };
};

/*
 * Authoritative validation for ACM EvolveX registrations.
 * Requires:
 *   - isAcmMember === true
 *   - valid email address
 *   - declarationConfirmed !== false
 *   - no explicitly invalid registration/payment status
 */
const validateEvolvexAcmRegistration = (evolvexReg) => {
    if (!evolvexReg) {
        return {
            valid: false,
            code: "EVOLVEX_REGISTRATION_NOT_FOUND",
            message: "ACM participant is not registered for EvolveX.",
        };
    }

    if (evolvexReg.isAcmMember !== true) {
        return {
            valid: false,
            code: "WRONG_CATEGORY",
            message:
                "This EvolveX registration is marked as a non-ACM participant. Please verify them using the Non-ACM QR or Gmail fallback.",
        };
    }

    const email = String(evolvexReg.email || "").trim().toLowerCase();
    if (!email || !EMAIL_PATTERN.test(email)) {
        return {
            valid: false,
            code: "INVALID_REGISTRATION_STATUS",
            message: "EvolveX registration is missing a valid email address.",
        };
    }

    if (evolvexReg.declarationConfirmed === false) {
        return {
            valid: false,
            code: "INVALID_REGISTRATION_STATUS",
            message: "EvolveX registration declaration is not confirmed.",
        };
    }

    const statusCheck = hasInvalidExternalStatus(evolvexReg);
    if (statusCheck.invalid) {
        return {
            valid: false,
            code: "INVALID_REGISTRATION_STATUS",
            message: `Invalid EvolveX registration: ${statusCheck.reason}`,
        };
    }

    return { valid: true, email };
};

/*
 * Race-safe find-or-create for CheckIn records in the main ACE database.
 * Handles concurrent E11000 duplicate-key races gracefully by re-fetching.
 */
const findOrCreateCheckInAtomic = async ({
    event,
    queryOr,
    createDoc,
}) => {
    let checkIn = await CheckIn.findOne({
        eventId: event._id,
        $or: queryOr,
    });

    if (checkIn) return checkIn;

    try {
        checkIn = await CheckIn.create(createDoc);
        return checkIn;
    } catch (err) {
        if (err?.code === 11000) {
            const existing = await CheckIn.findOne({
                eventId: event._id,
                $or: queryOr,
            });
            if (existing) return existing;

            // Handle rare global qrToken collision by retrying once with a fresh internal token
            if (err.keyPattern?.qrToken || String(err.message || "").includes("qrToken")) {
                checkIn = await CheckIn.create({
                    ...createDoc,
                    qrToken: generateQrToken(),
                });
                return checkIn;
            }
        }
        throw err;
    }
};

/*
 * Atomically mark a session checked in inside the main ACE database.
 * Guarantees duplicate and concurrent check-in requests (QR + QR, QR + manual,
 * ACM QR + ACM ID) can only succeed once per event + participant + session.
 */
const markCheckInSessionAtomic = async ({
    checkInId,
    event,
    targetSession,
    method,
}) => {
    // 1. Ensure session subdocument exists (atomic conditional $push)
    await CheckIn.updateOne(
        {
            _id: checkInId,
            "sessions.sessionId": { $ne: targetSession.sessionId },
        },
        {
            $push: {
                sessions: {
                    sessionId: targetSession.sessionId,
                    date: targetSession.date,
                    sessionName: targetSession.name,
                    checkedIn: false,
                    checkedInAt: null,
                    method,
                },
            },
        }
    );

    // 2. Atomically claim attendance only if checkedIn is not already true
    const claimed = await CheckIn.findOneAndUpdate(
        {
            _id: checkInId,
            sessions: {
                $elemMatch: {
                    sessionId: targetSession.sessionId,
                    checkedIn: { $ne: true },
                },
            },
        },
        {
            $set: {
                "sessions.$.checkedIn": true,
                "sessions.$.checkedInAt": new Date(),
                "sessions.$.method": method,
            },
        },
        { new: true }
    );

    if (!claimed) {
        const current = await CheckIn.findById(checkInId);
        return { alreadyCheckedIn: true, checkIn: current };
    }

    // 3. Recompute and atomically persist attendance summary metrics
    const totalSessions =
        event?.checkIn?.sessions?.length || claimed.sessions.length || 1;
    const attendedSessions = claimed.sessions.filter(
        (s) => s.checkedIn === true
    ).length;
    const attendancePercentage =
        totalSessions > 0
            ? Math.round((attendedSessions / totalSessions) * 100)
            : 0;
    const requiredAttendance = event?.checkIn?.attendanceRequired ?? 75;
    const eligible = attendancePercentage >= requiredAttendance;

    const updated = await CheckIn.findByIdAndUpdate(
        checkInId,
        {
            $set: {
                totalSessions,
                attendedSessions,
                attendancePercentage,
                eligible,
            },
        },
        { new: true }
    );

    return { alreadyCheckedIn: false, checkIn: updated || claimed };
};

const cleanScannedQrToken = (rawToken = "") => {
    let cleanToken = String(rawToken).trim();
    if (cleanToken.includes("/verify/")) {
        cleanToken = cleanToken.split("/verify/")[1].split("?")[0].split("/")[0].trim();
    } else if (cleanToken.includes("/checkin/scan/")) {
        cleanToken = cleanToken.split("/checkin/scan/")[1].split("?")[0].split("/")[0].trim();
    }
    return cleanToken;
};

/*
 * Inspect and classify any scanned QR payload without blindly trusting it:
 *   - "evolvex_qr": Non-ACM / EvolveX registration QR token (EVOVLEX-... / EVOLVEX-...)
 *   - "acm_qr":     ACM membership card URL (e.g. https://acm-2026-register.onrender.com/verify/26ACMC010),
 *                   ACM certificate URL, query param, JSON payload, or raw ACM ID
 *   - "ace_checkin": Standard ACE Events /checkin/scan/:token URL
 *   - "token":       Raw token or Xcelerate /verify/:token pass QR
 */
export const parseQrPayload = (rawInput = "") => {
    const raw = String(rawInput || "").trim();
    if (!raw) {
        return {
            raw: "",
            cleanToken: "",
            acmIdCandidate: null,
            studentTokenCandidate: null,
            kind: "empty",
        };
    }

    let cleanToken = raw;
    let acmIdCandidate = null;
    let studentTokenCandidate = null;
    let isAcmDomain = false;
    let isEvolvexDomain = false;
    let isAceCheckinUrl = false;
    let isAcmRoute = false;

    if (/^https?:\/\//i.test(raw)) {
        try {
            const parsed = new URL(raw);
            isEvolvexDomain = EVOLVEX_HOST_PATTERN.test(parsed.hostname);
            // Hostnames like srkracm-evovlex.vercel.app contain "acm" — do NOT misclassify
            // invalid EvolveX pass URLs as ACM membership cards.
            isAcmDomain = !isEvolvexDomain && /acm/i.test(parsed.hostname);

            const pathSegments = parsed.pathname
                .split("/")
                .map((s) => decodeURIComponent(s).trim())
                .filter(Boolean);

            const hashPath = parsed.hash ? parsed.hash.replace(/^#\/?/, "") : "";
            const hashSegments = hashPath
                .split("?")[0]
                .split("/")
                .map((s) => {
                    try {
                        return decodeURIComponent(s).trim();
                    } catch {
                        return s.trim();
                    }
                })
                .filter(Boolean);

            const allSegments = pathSegments.length > 0 ? pathSegments : hashSegments;
            const lowerPath = `${parsed.pathname}/${hashPath}`.toLowerCase();

            if (lowerPath.includes("/checkin/scan/") || lowerPath.startsWith("checkin/scan/")) {
                isAceCheckinUrl = true;
                const scanIdx = allSegments.findIndex((s) => s.toLowerCase() === "scan");
                if (scanIdx !== -1 && allSegments[scanIdx + 1]) {
                    cleanToken = allSegments[scanIdx + 1];
                }
            } else {
                const paramKeys = ["acmid", "acm_id", "aceid", "ace_id", "memberid", "qrtoken", "token", "id"];
                let queryMatch = null;
                for (const [k, v] of parsed.searchParams.entries()) {
                    if (paramKeys.includes(k.toLowerCase()) && v && v.trim()) {
                        queryMatch = v.trim();
                        break;
                    }
                }

                const routeIdx = allSegments.findIndex((s) =>
                    ["verify", "certificate", "certificates", "cert", "member", "acm"].includes(s.toLowerCase())
                );
                if (routeIdx !== -1) {
                    const segLower = allSegments[routeIdx].toLowerCase();
                    if (segLower !== "verify") isAcmRoute = true;
                    if (allSegments[routeIdx + 1]) {
                        cleanToken = allSegments[routeIdx + 1];
                    } else if (queryMatch) {
                        cleanToken = queryMatch;
                    }
                } else if (queryMatch) {
                    cleanToken = queryMatch;
                } else if (allSegments.length > 0) {
                    cleanToken = allSegments[allSegments.length - 1];
                }

                for (const seg of allSegments) {
                    if (ACM_ID_PATTERN.test(seg)) {
                        acmIdCandidate = seg.toUpperCase();
                        break;
                    }
                }
                if (!acmIdCandidate && queryMatch && ACM_ID_PATTERN.test(queryMatch)) {
                    acmIdCandidate = queryMatch.toUpperCase();
                }
            }
        } catch {
            cleanToken = cleanScannedQrToken(raw);
        }
    } else if (raw.startsWith("{") && raw.endsWith("}")) {
        try {
            const obj = JSON.parse(raw);
            const jsonAcmId = obj.acmId || obj.acm_id || obj.aceId || obj.ace_id;
            const jsonToken = obj.qrToken || obj.token || obj.participantId || obj.id || jsonAcmId;
            if (jsonAcmId) {
                acmIdCandidate = String(jsonAcmId).trim().toUpperCase();
                isAcmRoute = true;
            }
            if (jsonToken) {
                cleanToken = String(jsonToken).trim();
            }
        } catch {
            // Keep raw value if not valid JSON
        }
    } else {
        cleanToken = cleanScannedQrToken(raw);
    }

    if (!acmIdCandidate && ACM_ID_PATTERN.test(cleanToken)) {
        acmIdCandidate = cleanToken.toUpperCase();
    }

    if (EVOLVEX_QR_PATTERN.test(cleanToken) || (isEvolvexDomain && !acmIdCandidate)) {
        return {
            raw,
            cleanToken,
            acmIdCandidate: null,
            studentTokenCandidate: null,
            kind: "evolvex_qr",
        };
    }

    if (!isAceCheckinUrl && (acmIdCandidate || isAcmDomain || isAcmRoute)) {
        if (!acmIdCandidate && isAcmDomain && cleanToken) {
            acmIdCandidate = cleanToken.toUpperCase();
            studentTokenCandidate = cleanToken;
        }
        return {
            raw,
            cleanToken,
            acmIdCandidate,
            studentTokenCandidate,
            kind: "acm_qr",
        };
    }

    return {
        raw,
        cleanToken,
        acmIdCandidate: null,
        studentTokenCandidate: null,
        kind: isAceCheckinUrl ? "ace_checkin" : "token",
    };
};


// ============================================================
// QR TOKEN
// ============================================================

const generateQrToken = () => {
    return crypto.randomBytes(32).toString("hex");
};


// ============================================================
// PARTICIPANT IDENTITY
// ============================================================

/*
 * Determine the universal participant identity.
 *
 * ACE member:
 *     participantId = ACE ID
 *     aceId = ACE ID
 *     memberType = "ace"
 *
 * Non-ACE participant:
 *     participantId = email
 *     aceId = null
 *     memberType = "non-ace"
 */
const PLACEHOLDER_ACE_IDS = new Set([
    "",
    "NULL",
    "UNDEFINED",
    "N/A",
    "NA",
    "NONE",
    "NIL",
    "-",
    "--",
    "NO",
    "FALSE",
]);

const normalizeAceIdValue = (raw = "") => {
    const cleaned = String(raw || "")
        .trim()
        .replace(/\s+/g, "")
        .toUpperCase();
    return PLACEHOLDER_ACE_IDS.has(cleaned) ? "" : cleaned;
};

const getParticipantIdentity = (participant = {}) => {
    const email = String(participant.email || "")
        .trim()
        .toLowerCase();

    if (!email) {
        throw new Error("Participant email is required.");
    }

    // Must match recipientService.normalizePeople()'s normalization
    // exactly (trim, collapse internal whitespace, uppercase, ignore placeholders).
    const aceId = normalizeAceIdValue(participant.aceId);

    if (aceId) {
        return {
            participantId: aceId,
            aceId,
            memberType: "ace",
        };
    }

    return {
        participantId: email,
        aceId: null,
        memberType: "non-ace",
    };
};

// ============================================================
// EVENT ATTENDANCE STATS (UNIQUE PARTICIPANT COUNTS)
// ============================================================

/*
 * Group legacy duplicate CheckIn documents (e.g. an ACM member stored once
 * as "ace" with ACM ID and once as "non-ace" with email) so stats always
 * reflect unique participants without deleting or resetting any DB records.
 */
const dedupeCheckInGroups = (checkIns = []) => {
    const n = checkIns.length;
    if (n === 0) return [];

    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (x) => {
        while (parent[x] !== x) {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        return x;
    };
    const union = (a, b) => {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) parent[ra] = rb;
    };

    const byKey = new Map();
    const link = (key, idx) => {
        if (!key) return;
        if (byKey.has(key)) union(byKey.get(key), idx);
        else byKey.set(key, idx);
    };

    for (let i = 0; i < n; i++) {
        const rec = checkIns[i];
        const normEmail = String(rec.email || "").trim().toLowerCase();
        const normAceId = normalizeAceIdValue(rec.aceId);
        const normPid = String(rec.participantId || "").trim().toUpperCase();

        if (normAceId) {
            link(`ace:${normAceId}`, i);
        } else if (rec.memberType === "ace" && normPid && !normPid.includes("@")) {
            link(`ace:${normPid.replace(/\s+/g, "")}`, i);
        }
        if (normEmail) {
            link(`email:${normEmail}`, i);
        } else if (normPid) {
            link(`pid:${normPid}`, i);
        }
    }

    const groups = new Map();
    for (let i = 0; i < n; i++) {
        const root = find(i);
        if (!groups.has(root)) groups.set(root, []);
        groups.get(root).push(checkIns[i]);
    }
    return [...groups.values()];
};

/*
 * Compute real-time event-wide and session-wise UNIQUE participant counts
 * directly from persisted CheckIn records in the main ACE database.
 */
export const getEventAttendanceStats = async (eventId, eventObj = null) => {
    const empty = {
        totalRegistered: 0,
        totalAttended: 0,
        remaining: 0,
        eligibleCount: 0,
        aceCount: 0,
        nonAceCount: 0,
        rawDocuments: 0,
        duplicateDocuments: 0,
        sessions: [],
    };

    if (!eventId || !mongoose.Types.ObjectId.isValid(eventId)) {
        return empty;
    }

    const event = eventObj || (await Event.findById(eventId).select("checkIn"));
    const configuredSessions = event?.checkIn?.sessions || [];
    const requiredAttendance = event?.checkIn?.attendanceRequired ?? 75;

    const checkIns = await CheckIn.find({ eventId }).select(
        "participantId aceId email memberType attendedSessions totalSessions eligible sessions"
    );

    const groups = dedupeCheckInGroups(checkIns);
    const totalRegistered = groups.length;
    const rawDocuments = checkIns.length;
    const duplicateDocuments = Math.max(0, rawDocuments - totalRegistered);

    let totalAttended = 0;
    let eligibleCount = 0;
    let aceCount = 0;
    let nonAceCount = 0;

    const sessionAttendedMap = new Map();
    for (const s of configuredSessions) {
        sessionAttendedMap.set(s.sessionId, 0);
    }

    for (const group of groups) {
        // Never double-classify an ACM member as non-ace if any record in the group is "ace"
        const isAce = group.some((rec) => rec.memberType === "ace" || Boolean(normalizeAceIdValue(rec.aceId)));
        if (isAce) aceCount++;
        else nonAceCount++;

        const checkedInSessionIds = new Set();
        let anyAttended = false;
        let anyEligible = false;

        for (const rec of group) {
            if ((rec.attendedSessions || 0) > 0) anyAttended = true;
            if (rec.eligible) anyEligible = true;
            if (Array.isArray(rec.sessions)) {
                for (const s of rec.sessions) {
                    if (s.checkedIn === true && s.sessionId) {
                        checkedInSessionIds.add(s.sessionId);
                        anyAttended = true;
                    }
                }
            }
        }

        if (anyAttended) totalAttended++;

        for (const sid of checkedInSessionIds) {
            sessionAttendedMap.set(sid, (sessionAttendedMap.get(sid) || 0) + 1);
        }

        const totalSessions = configuredSessions.length;
        if (totalSessions > 0) {
            const pct = Math.round((checkedInSessionIds.size / totalSessions) * 100);
            if (pct >= requiredAttendance) eligibleCount++;
        } else if (anyEligible) {
            eligibleCount++;
        }
    }

    const sessions = configuredSessions.map((s) => {
        const attended = sessionAttendedMap.get(s.sessionId) || 0;
        return {
            sessionId: s.sessionId,
            name: s.name,
            date: s.date,
            attended,
            remaining: Math.max(0, totalRegistered - attended),
        };
    });

    return {
        totalRegistered,
        totalAttended,
        remaining: Math.max(0, totalRegistered - totalAttended),
        eligibleCount,
        aceCount,
        nonAceCount,
        rawDocuments,
        duplicateDocuments,
        sessions,
    };
};


// ============================================================
// TIME HELPERS
// ============================================================

/*
 * Convert HH:MM into minutes from midnight.
 *
 * "09:30" -> 570
 * "13:30" -> 810
 */
const timeToMinutes = (time = "") => {
    const [hours, minutes] = String(time)
        .split(":")
        .map(Number);

    if (
        Number.isNaN(hours) ||
        Number.isNaN(minutes) ||
        hours < 0 ||
        hours > 23 ||
        minutes < 0 ||
        minutes > 59
    ) {
        return null;
    }

    return hours * 60 + minutes;
};


// ============================================================
// IST DATE / TIME
// ============================================================

/*
 * Get today's date in YYYY-MM-DD format.
 *
 * Application currently assumes IST.
 */
const getCurrentDateIST = (now = new Date()) => {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
    }).format(now);
};


/*
 * Get current time in IST as minutes from midnight.
 *
 * Example:
 * 10:30 AM -> 630
 */
const getCurrentTimeMinutesIST = (now = new Date()) => {
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
    }).formatToParts(now);

    const hour = Number(
        parts.find((part) => part.type === "hour")?.value
    );

    const minute = Number(
        parts.find((part) => part.type === "minute")?.value
    );

    return hour * 60 + minute;
};

const formatMinutesToTime12h = (min) => {
    const h = Math.floor(min / 60);
    const m = min % 60;
    const ampm = h >= 12 ? "PM" : "AM";
    const h12 = h % 12 || 12;
    return `${String(h12).padStart(2, "0")}:${String(m).padStart(2, "0")} ${ampm}`;
};

/*
 * Check whether a session is strictly active within its configured IST window.
 * No grace-period overlap so consecutive sessions never swallow each other's scans.
 */
export const isSessionActiveNow = (session, now = new Date()) => {
    if (!session || !session.date) return false;
    const currentDate = getCurrentDateIST(now);
    if (session.date !== currentDate) return false;

    const startMinutes = timeToMinutes(session.startTime);
    const endMinutes = timeToMinutes(session.endTime);
    if (startMinutes === null || endMinutes === null || endMinutes < startMinutes) {
        return false;
    }

    const currentMinutes = getCurrentTimeMinutesIST(now);
    return currentMinutes >= startMinutes && currentMinutes <= endMinutes;
};

/*
 * Validate an explicitly requested session against its strict IST time window.
 */
export const validateTargetSessionWindow = (session, event, now = new Date()) => {
    if (!session) {
        return { active: false, ...getInactiveSessionReason(event, now) };
    }

    const currentDate = getCurrentDateIST(now);
    const currentMinutes = getCurrentTimeMinutesIST(now);
    const startMinutes = timeToMinutes(session.startTime);
    const endMinutes = timeToMinutes(session.endTime);
    const label = session.name || session.sessionId;

    if (startMinutes === null || endMinutes === null || endMinutes < startMinutes) {
        return {
            active: false,
            code: "NO_ACTIVE_SESSION",
            message: `Session "${label}" has an invalid configured time window.`,
        };
    }

    if (session.date > currentDate) {
        return {
            active: false,
            code: "EVENT_NOT_STARTED",
            message: `Session "${label}" has not started yet. Scheduled for ${session.date} (${formatMinutesToTime12h(startMinutes)} - ${formatMinutesToTime12h(endMinutes)} IST).`,
        };
    }

    if (session.date < currentDate) {
        return {
            active: false,
            code: "SESSION_ENDED",
            message: `Session "${label}" (${session.date}) has already ended.`,
        };
    }

    if (currentMinutes < startMinutes) {
        return {
            active: false,
            code: "SESSION_NOT_STARTED",
            message: `Check-in for "${label}" has not started yet. Window: ${formatMinutesToTime12h(startMinutes)} - ${formatMinutesToTime12h(endMinutes)} IST.`,
        };
    }

    if (currentMinutes > endMinutes) {
        const nextSession = getCurrentSession(event, now);
        return {
            active: false,
            code: "SESSION_ENDED",
            message: nextSession
                ? `Session "${label}" has ended. Please select the currently active session "${nextSession.name || nextSession.sessionId}".`
                : `Check-in for "${label}" ended at ${formatMinutesToTime12h(endMinutes)} IST.`,
        };
    }

    return { active: true, code: "ACTIVE", message: "" };
};


// ============================================================
// CURRENT SESSION
// ============================================================

/*
 * Find the session that is strictly active right now (configured startTime <= now <= endTime in IST).
 * If two configured windows overlap, prefers the session with the latest startTime so a newer
 * session is never shadowed by an earlier one.
 */
export const getCurrentSession = (event, now = new Date()) => {
    const sessions = event?.checkIn?.sessions || [];

    if (!sessions.length) {
        return null;
    }

    const currentDate = getCurrentDateIST(now);
    const currentMinutes = getCurrentTimeMinutesIST(now);

    const activeMatches = sessions
        .filter((session) => {
            if (session.date !== currentDate) return false;
            const startMinutes = timeToMinutes(session.startTime);
            const endMinutes = timeToMinutes(session.endTime);
            if (startMinutes === null || endMinutes === null || endMinutes < startMinutes) {
                return false;
            }
            return currentMinutes >= startMinutes && currentMinutes <= endMinutes;
        })
        .sort((a, b) => (timeToMinutes(b.startTime) || 0) - (timeToMinutes(a.startTime) || 0));

    return activeMatches[0] || null;
};

/*
 * Generate clear explanation when no session is active.
 */
export const getInactiveSessionReason = (event, now = new Date()) => {
    const sessions = event?.checkIn?.sessions || [];
    if (!sessions.length) {
        return {
            code: "NO_SESSIONS_CONFIGURED",
            message: "No check-in sessions are configured for this event.",
        };
    }

    const currentDate = getCurrentDateIST(now);
    const currentMinutes = getCurrentTimeMinutesIST(now);

    // 1. Check if there's an upcoming session today
    const upcomingToday = sessions
        .filter((s) => s.date === currentDate)
        .sort((a, b) => (timeToMinutes(a.startTime) || 0) - (timeToMinutes(b.startTime) || 0))
        .find((s) => {
            const start = timeToMinutes(s.startTime);
            return start !== null && start > currentMinutes;
        });

    if (upcomingToday) {
        const startMin = timeToMinutes(upcomingToday.startTime);
        const endMin = timeToMinutes(upcomingToday.endTime);
        const opensAt = formatMinutesToTime12h(startMin);
        const closesAt = endMin !== null ? formatMinutesToTime12h(endMin) : upcomingToday.endTime;
        return {
            code: "SESSION_NOT_STARTED",
            message: `Check-in for "${upcomingToday.name || upcomingToday.sessionId}" has not started yet. Window: ${opensAt} - ${closesAt} IST.`,
        };
    }

    // 2. Check if sessions today have ended
    const todaySessions = sessions.filter((s) => s.date === currentDate);
    if (todaySessions.length > 0) {
        const futureSession = sessions
            .filter((s) => s.date > currentDate)
            .sort((a, b) => a.date.localeCompare(b.date))[0];

        if (futureSession) {
            return {
                code: "SESSION_ENDED",
                message: `Today's check-in sessions have closed. Next session "${futureSession.name}" is on ${futureSession.date} at ${futureSession.startTime} IST.`,
            };
        }

        return {
            code: "SESSION_ENDED",
            message: "All check-in sessions for today have concluded.",
        };
    }

    // 3. Event is on future date
    const futureSession = sessions
        .filter((s) => s.date > currentDate)
        .sort((a, b) => a.date.localeCompare(b.date))[0];

    if (futureSession) {
        return {
            code: "EVENT_NOT_STARTED",
            message: `Event has not started yet. First session starts on ${futureSession.date} at ${futureSession.startTime} IST.`,
        };
    }

    return {
        code: "NO_ACTIVE_SESSION",
        message: "Check-in is currently closed. No active session available.",
    };
};


// ============================================================
// CREATE CHECK-IN FOR ONE PARTICIPANT
// ============================================================

/*
 * Create or retrieve a CheckIn record for one participant.
 *
 * One participant gets ONE QR token for the entire event.
 */
/*
 * Helper to find an existing CheckIn record for a participant within an event,
 * preventing duplicates when ACM ID casing/whitespace differs or when a record
 * was previously imported as non-ace (keyed by email).
 */
const findExistingCheckInForImport = async (eventId, identity, normalizedEmail) => {
    const escapeForRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    // 1. Prioritize authoritative ACM/ACE ID match (case-insensitive to catch legacy unnormalized docs)
    if (identity.aceId) {
        const aceRegex = new RegExp(`^\\s*${escapeForRegex(identity.aceId)}\\s*$`, "i");
        const byAce = await CheckIn.findOne({
            eventId,
            $or: [
                { participantId: identity.participantId },
                { aceId: identity.aceId },
                { participantId: aceRegex },
                { aceId: aceRegex },
            ],
        });
        if (byAce) return byAce;
    }

    // 2. Fallback to exact normalized email match (catches previously misclassified non-ace records
    //    OR same ACM member appearing with a different identifier / missing aceId)
    if (normalizedEmail) {
        const byEmail = await CheckIn.findOne({
            eventId,
            email: normalizedEmail,
        });
        if (byEmail) return byEmail;
    }

    // 3. Final fallback by participantId (non-ACM case)
    if (identity.participantId) {
        return CheckIn.findOne({
            eventId,
            participantId: identity.participantId,
        });
    }

    return null;
};

/*
 * Build a merged session snapshot that preserves all existing attendance
 * and adds any newly configured event sessions without overwriting checkedIn state.
 */
const mergeSessionsPreservingAttendance = (existingSessions = [], configuredSessions = []) => {
    const existingMap = new Map();
    for (const s of existingSessions || []) {
        if (s?.sessionId) existingMap.set(s.sessionId, s);
    }

    const merged = (configuredSessions || []).map((cs) => {
        const prev = existingMap.get(cs.sessionId);
        if (prev) {
            return {
                sessionId: cs.sessionId,
                date: cs.date,
                sessionName: cs.name,
                checkedIn: Boolean(prev.checkedIn),
                checkedInAt: prev.checkedInAt || null,
                method: prev.method || "qr",
            };
        }
        return {
            sessionId: cs.sessionId,
            date: cs.date,
            sessionName: cs.name,
            checkedIn: false,
            checkedInAt: null,
            method: "qr",
        };
    });

    // Preserve any historical session records not in current config
    const configuredIds = new Set((configuredSessions || []).map((cs) => cs.sessionId));
    for (const s of existingSessions || []) {
        if (s?.sessionId && !configuredIds.has(s.sessionId)) {
            merged.push(s);
        }
    }

    return merged;
};

/*
 * Create or retrieve a CheckIn record for one participant.
 * Idempotent: never duplicates ACM/non-ACM participants and never overwrites attendance.
 * Returns { checkIn, status: "created" | "updated" | "existing" }.
 */
const upsertCheckInForParticipant = async ({
    event,
    participant,
}) => {
    if (!event?._id) {
        throw new Error("Event is required.");
    }

    const identity = getParticipantIdentity(participant);
    const { participantId, aceId, memberType } = identity;

    const normalizedEmail = String(participant.email)
        .trim()
        .toLowerCase();
    const incomingName = String(participant.name || "").trim();
    const configuredSessions = event.checkIn?.sessions || [];

    const existing = await findExistingCheckInForImport(
        event._id,
        identity,
        normalizedEmail
    );

    if (existing) {
        const updates = {};

        // Safely upgrade a previously misclassified non-ace (email-keyed) record to ACM/ACE
        // when the import supplies a valid ACM/ACE ID and no other doc in this event owns it.
        if (memberType === "ace" && existing.participantId !== participantId) {
            const conflicting = await CheckIn.findOne({
                eventId: event._id,
                participantId,
                _id: { $ne: existing._id },
            });
            if (!conflicting) {
                updates.participantId = participantId;
                updates.aceId = aceId;
                updates.memberType = "ace";
            }
        } else if (memberType === "ace" && (!existing.aceId || existing.memberType !== "ace")) {
            updates.aceId = aceId;
            updates.memberType = "ace";
        }

        // Fill in name/email only if missing — never overwrite existing attendance or qrToken
        if (incomingName && !String(existing.name || "").trim()) {
            updates.name = incomingName;
        }
        if (normalizedEmail && !String(existing.email || "").trim()) {
            updates.email = normalizedEmail;
        }

        // Add any newly configured sessions while preserving all existing attendance
        const existingSessionIds = new Set(
            (existing.sessions || []).map((s) => s.sessionId)
        );
        const hasMissingSession = configuredSessions.some(
            (cs) => !existingSessionIds.has(cs.sessionId)
        );
        if (hasMissingSession) {
            const mergedSessions = mergeSessionsPreservingAttendance(
                existing.sessions,
                configuredSessions
            );
            const totalSessions = configuredSessions.length || mergedSessions.length || 1;
            const attendedSessions = mergedSessions.filter((s) => s.checkedIn === true).length;
            const attendancePercentage =
                totalSessions > 0 ? Math.round((attendedSessions / totalSessions) * 100) : 0;
            const requiredAttendance = event.checkIn?.attendanceRequired ?? 75;

            updates.sessions = mergedSessions;
            updates.totalSessions = totalSessions;
            updates.attendedSessions = attendedSessions;
            updates.attendancePercentage = attendancePercentage;
            updates.eligible = attendancePercentage >= requiredAttendance;
        }

        if (Object.keys(updates).length > 0) {
            const updatedDoc = await CheckIn.findByIdAndUpdate(
                existing._id,
                { $set: updates },
                { new: true }
            );
            return { checkIn: updatedDoc || existing, status: "updated" };
        }

        return { checkIn: existing, status: "existing" };
    }

    const qrToken = generateQrToken();
    const sessions = configuredSessions.map((session) => ({
        sessionId: session.sessionId,
        date: session.date,
        sessionName: session.name,
        checkedIn: false,
        checkedInAt: null,
        method: "qr",
    }));

    try {
        const checkIn = await CheckIn.create({
            eventId: event._id,
            participantId,
            aceId,
            memberType,
            name: incomingName || normalizedEmail.split("@")[0],
            email: normalizedEmail,
            qrToken,
            sessions,
            totalSessions: sessions.length,
            attendedSessions: 0,
            attendancePercentage: 0,
            eligible: false,
        });
        return { checkIn, status: "created" };
    } catch (err) {
        // Concurrent/duplicate key race: return existing record instead of failing
        if (err?.code === 11000) {
            const winner = await findExistingCheckInForImport(
                event._id,
                identity,
                normalizedEmail
            );
            if (winner) {
                return { checkIn: winner, status: "existing" };
            }
        }
        throw err;
    }
};

export const createCheckInForParticipant = async ({
    event,
    participant,
}) => {
    const { checkIn } = await upsertCheckInForParticipant({ event, participant });
    return checkIn;
};


// ============================================================
// CREATE CHECK-IN RECORDS FOR ALL PARTICIPANTS
// ============================================================

export const createCheckInsForParticipants = async ({
    event,
    participants = [],
}) => {
    if (!event?._id) {
        throw new Error("Event is required.");
    }

    if (!event.checkIn?.enabled) {
        throw new Error(
            "Check-In is not enabled for this event."
        );
    }

    if (!participants.length) {
        throw new Error("No participants found.");
    }

    const results = {
        created: [],
        updated: [],
        existing: [],
        removed: 0,
        failed: [],
    };

    const seenAceIds = new Set();
    const seenRegNos = new Set();
    const seenEmails = new Set();
    const configuredSessions = event.checkIn?.sessions || [];
    const requiredAttendance = event.checkIn?.attendanceRequired ?? 75;

    // Fetch existing CheckIn records and EvolveX ACM map in parallel (2 queries total instead of N*3!)
    const [existingDocs, evolvexAcmByEmail] = await Promise.all([
        CheckIn.find({ eventId: event._id }).lean(),
        isEvolvexEvent(event) && process.env.EVENT_REGISTRATIONS_MONGO_URI
            ? getEvolvexAcmIdByEmailMap().catch((extErr) => {
                  console.warn("[CheckIn Import] EvolveX ACM map lookup skipped:", extErr.message);
                  return new Map();
              })
            : Promise.resolve(new Map()),
    ]);

    // Build O(1) in-memory lookup indexes for existing documents
    const byAceId = new Map();
    const byEmail = new Map();
    const byParticipantId = new Map();
    const usedQrTokens = new Set();

    const indexExisting = (doc) => {
        const pid = String(doc.participantId || "").trim();
        const normAce = normalizeAceIdValue(doc.aceId);
        const normEmail = String(doc.email || "").trim().toLowerCase();
        if (doc.qrToken) usedQrTokens.add(String(doc.qrToken).trim());
        if (pid) byParticipantId.set(pid.toUpperCase(), doc);
        if (normAce) {
            byAceId.set(normAce, doc);
        } else if (doc.memberType === "ace" && pid && !pid.includes("@")) {
            byAceId.set(pid.replace(/\s+/g, "").toUpperCase(), doc);
        }
        // Always prefer keeping an "ace" record indexed under email when both exist
        if (normEmail) {
            const cur = byEmail.get(normEmail);
            if (!cur || (cur.memberType !== "ace" && doc.memberType === "ace")) {
                byEmail.set(normEmail, doc);
            }
        }
    };
    for (const doc of existingDocs) indexExisting(doc);

    const bulkOps = [];
    const createdPlaceholders = [];
    const updatedPlaceholders = [];
    const matchedExistingIds = new Set();

    for (const rawParticipant of participants) {
        try {
            const normalizedEmail = String(rawParticipant?.email || "").trim().toLowerCase();
            const rawAceId = normalizeAceIdValue(rawParticipant?.aceId);
            const resolvedAceId = rawAceId || (normalizedEmail ? evolvexAcmByEmail.get(normalizedEmail) || "" : "");
            const participant = resolvedAceId && resolvedAceId !== rawAceId
                ? {
                    ...rawParticipant,
                    aceId: resolvedAceId,
                    participantId: resolvedAceId,
                    memberType: "ace",
                }
                : rawParticipant;

            const identity = getParticipantIdentity(participant);
            const regNo = String(participant?.registrationNumber || "").trim().toUpperCase();

            // Batch-level dedupe:
            //   - ACM members are keyed primarily by normalized ACM ID (handles same ACM ID with different emails).
            //   - Non-ACM members are deduplicated by EvolveX registration number and normalized email.
            if (identity.aceId && seenAceIds.has(identity.aceId)) {
                results.existing.push({ participantId: identity.participantId, email: normalizedEmail });
                continue;
            }
            if (identity.memberType === "non-ace" && ((regNo && seenRegNos.has(regNo)) || (normalizedEmail && seenEmails.has(normalizedEmail)))) {
                results.existing.push({ participantId: identity.participantId, email: normalizedEmail });
                continue;
            }
            if (identity.aceId) seenAceIds.add(identity.aceId);
            if (regNo) seenRegNos.add(regNo);
            if (normalizedEmail) seenEmails.add(normalizedEmail);

            // O(1) lookup against preloaded existing records (prioritize ACM ID over email)
            const existing =
                (identity.aceId && byAceId.get(identity.aceId)) ||
                (normalizedEmail && byEmail.get(normalizedEmail)) ||
                (identity.participantId && byParticipantId.get(identity.participantId.toUpperCase())) ||
                null;

            if (existing) {
                if (existing._id) matchedExistingIds.add(String(existing._id));
                const updates = {};
                const incomingName = String(participant.name || "").trim();

                if (identity.memberType === "ace" && existing.participantId !== identity.participantId) {
                    const conflicting = byParticipantId.get(identity.participantId.toUpperCase());
                    if (!conflicting || String(conflicting._id) === String(existing._id)) {
                        updates.participantId = identity.participantId;
                        updates.aceId = identity.aceId;
                        updates.memberType = "ace";
                    }
                } else if (identity.memberType === "ace" && (!existing.aceId || existing.memberType !== "ace")) {
                    updates.aceId = identity.aceId;
                    updates.memberType = "ace";
                }

                if (incomingName && incomingName !== String(existing.name || "").trim()) {
                    updates.name = incomingName;
                }
                if (normalizedEmail && !String(existing.email || "").trim()) {
                    updates.email = normalizedEmail;
                }

                const existingSessionIds = new Set((existing.sessions || []).map((s) => s.sessionId));
                const hasMissingSession = configuredSessions.some((cs) => !existingSessionIds.has(cs.sessionId));
                if (hasMissingSession) {
                    const mergedSessions = mergeSessionsPreservingAttendance(existing.sessions, configuredSessions);
                    const totalSessions = configuredSessions.length || mergedSessions.length || 1;
                    const attendedSessions = mergedSessions.filter((s) => s.checkedIn === true).length;
                    const attendancePercentage =
                        totalSessions > 0 ? Math.round((attendedSessions / totalSessions) * 100) : 0;

                    updates.sessions = mergedSessions;
                    updates.totalSessions = totalSessions;
                    updates.attendedSessions = attendedSessions;
                    updates.attendancePercentage = attendancePercentage;
                    updates.eligible = attendancePercentage >= requiredAttendance;
                }

                if (Object.keys(updates).length > 0) {
                    bulkOps.push({
                        updateOne: {
                            filter: { _id: existing._id },
                            update: { $set: updates },
                        },
                    });
                    Object.assign(existing, updates);
                    indexExisting(existing);
                    updatedPlaceholders.push(existing);
                } else {
                    results.existing.push(existing);
                }
                continue;
            }

            const incomingName = String(participant.name || "").trim();
            const sessions = configuredSessions.map((session) => ({
                sessionId: session.sessionId,
                date: session.date,
                sessionName: session.name,
                checkedIn: false,
                checkedInAt: null,
                method: "qr",
            }));

            const candidateNonAceToken =
                identity.memberType === "non-ace" && participant?.qrToken
                    ? String(participant.qrToken).trim()
                    : "";
            const resolvedQrToken =
                candidateNonAceToken && !usedQrTokens.has(candidateNonAceToken)
                    ? candidateNonAceToken
                    : generateQrToken();
            usedQrTokens.add(resolvedQrToken);

            const newDoc = {
                eventId: event._id,
                participantId: identity.participantId,
                aceId: identity.aceId,
                memberType: identity.memberType,
                name: incomingName || normalizedEmail.split("@")[0],
                email: normalizedEmail,
                qrToken: resolvedQrToken,
                sessions,
                totalSessions: sessions.length,
                attendedSessions: 0,
                attendancePercentage: 0,
                eligible: false,
            };

            bulkOps.push({ insertOne: { document: newDoc } });
            indexExisting(newDoc);
            createdPlaceholders.push(newDoc);
        } catch (error) {
            results.failed.push({
                participantId:
                    rawParticipant?.participantId ||
                    rawParticipant?.aceId ||
                    rawParticipant?.email ||
                    "",
                aceId: rawParticipant?.aceId || null,
                email: rawParticipant?.email || "",
                error: error.message,
            });
        }
    }

    // Prune stale un-attended CheckIn records that are no longer in the initialized participant list
    // so Check-In Records always mirror Initialize Participants (never deleting anyone with attendance).
    let staleDeleteCount = 0;
    for (const doc of existingDocs) {
        if (!doc?._id || matchedExistingIds.has(String(doc._id))) continue;
        const hasAttendance =
            (doc.attendedSessions || 0) > 0 ||
            (Array.isArray(doc.sessions) && doc.sessions.some((s) => s.checkedIn === true));
        if (!hasAttendance) {
            bulkOps.push({
                deleteOne: {
                    filter: {
                        _id: doc._id,
                        eventId: event._id,
                        attendedSessions: 0,
                        "sessions.checkedIn": { $ne: true },
                    },
                },
            });
            staleDeleteCount++;
        }
    }

    if (bulkOps.length > 0) {
        if (typeof CheckIn.bulkWrite === "function") {
            try {
                await CheckIn.bulkWrite(bulkOps, { ordered: false });
                results.created.push(...createdPlaceholders);
                results.updated.push(...updatedPlaceholders);
                results.removed = staleDeleteCount;
            } catch (bulkErr) {
                // Gracefully classify any rare E11000 duplicate-key races as existing
                const writeErrors = bulkErr?.writeErrors || [];
                const dupIndices = new Set();
                for (const we of writeErrors) {
                    if (we.code === 11000) {
                        dupIndices.add(we.index);
                        results.existing.push({ index: we.index });
                    } else {
                        results.failed.push({ error: we.errmsg || we.message || "Bulk write error" });
                    }
                }
                let createdIdx = 0;
                for (let i = 0; i < bulkOps.length; i++) {
                    if (bulkOps[i].insertOne) {
                        if (!dupIndices.has(i)) results.created.push(createdPlaceholders[createdIdx]);
                        createdIdx++;
                    }
                }
                results.updated.push(...updatedPlaceholders);
                results.removed = staleDeleteCount;
            }
        } else {
            // Fallback for test stubs that only mock CheckIn.create / findByIdAndUpdate
            for (const op of bulkOps) {
                if (op.insertOne) {
                    const created = await CheckIn.create(op.insertOne.document);
                    results.created.push(created);
                } else if (op.updateOne) {
                    const updated = await CheckIn.findByIdAndUpdate(
                        op.updateOne.filter._id,
                        op.updateOne.update,
                        { new: true }
                    );
                    results.updated.push(updated);
                } else if (op.deleteOne && typeof CheckIn.deleteOne === "function") {
                    await CheckIn.deleteOne(op.deleteOne.filter);
                    results.removed++;
                }
            }
        }
    }

    return results;
};


// ============================================================
// GENERATE PARTICIPANT QR
// ============================================================

/*
 * Generate the QR image.
 *
 * QR contains the frontend scanner URL.
 *
 * Scanning it does NOT directly mark attendance.
 */
export const generateParticipantQr = async ({
    eventId,
    qrToken,
}) => {
    if (!eventId) {
        throw new Error("Event ID is required.");
    }

    if (!qrToken) {
        throw new Error("QR token is required.");
    }

    const frontendBase = (process.env.FRONTEND_URL || "http://localhost:5173").trim().replace(/\/+$/, "");
    const checkInUrl = `${frontendBase}/checkin/scan/${qrToken}`;


    const qrBuffer = await QRCode.toBuffer(
        checkInUrl,
        {
            type: "png",

            errorCorrectionLevel: "H",

            width: 600,

            margin: 2,
        }
    );


    return {
        buffer: qrBuffer,
        url: checkInUrl,
    };
};


// ============================================================
// RECALCULATE ATTENDANCE
// ============================================================

export const recalculateAttendance = async (
    checkIn,
    event
) => {
    const totalSessions =
        event?.checkIn?.sessions?.length || checkIn.sessions.length || 1;


    const attendedSessions =
        checkIn.sessions.filter(
            (session) =>
                session.checkedIn === true
        ).length;


    const attendancePercentage =
        totalSessions > 0
            ? Math.round(
                (attendedSessions /
                    totalSessions) *
                100
            )
            : 0;


    const requiredAttendance =
        event.checkIn?.attendanceRequired ?? 75;


    checkIn.totalSessions =
        totalSessions;

    checkIn.attendedSessions =
        attendedSessions;

    checkIn.attendancePercentage =
        attendancePercentage;

    checkIn.eligible =
        attendancePercentage >=
        requiredAttendance;


    await checkIn.save();


    return checkIn;
};


// ============================================================
// QR CHECK-IN
// ============================================================

/*
 * Process a QR check-in.
 *
 * This is the MAIN attendance function.
 */
export const processCheckIn = async ({
    qrToken,
    eventId = null,
}) => {
    if (!qrToken) {
        throw new Error("QR token is required.");
    }

    const parsedQr = parseQrPayload(qrToken);
    const rawToken = parsedQr.raw;
    const cleanToken = parsedQr.cleanToken;

    let targetEvent = null;
    if (eventId) {
        if (!mongoose.Types.ObjectId.isValid(eventId)) {
            return {
                success: false,
                code: "INVALID_EVENT_ID",
                message: "Invalid Event ID provided.",
            };
        }
        targetEvent = await Event.findById(eventId);
        if (!targetEvent) {
            return {
                success: false,
                code: "EVENT_NOT_FOUND",
                message: "Selected event was not found.",
            };
        }
    }

    /*
     * 0. ACM Membership QR / ACM Certificate QR / Raw ACM ID flow.
     *    Kept strictly separate from Non-ACM registration QR scanning.
     *    For EvolveX (or when no non-EvolveX event record matches), always
     *    authoritatively validates BOTH ACE_REG membership AND EvolveX registration,
     *    and routes into the unified ACE.checkins record so manual ACM ID + ACM QR
     *    + EvolveX QR can NEVER create duplicate attendance.
     */
    if (parsedQr.kind === "acm_qr") {
        let resolvedEvent = targetEvent;
        if (!resolvedEvent) {
            resolvedEvent = await Event.findOne({
                eventName: { $regex: /evolv?ex|evovlex/i },
                archived: { $ne: true },
            });
        }

        // Preserve backward compatibility if an Xcelerate/non-EvolveX event was explicitly selected
        // and already holds a CheckIn record under that participantId.
        const isExistingNonEvolvexCheckIn =
            resolvedEvent &&
            !isEvolvexEvent(resolvedEvent) &&
            parsedQr.acmIdCandidate &&
            (await CheckIn.exists({
                eventId: resolvedEvent._id,
                participantId: parsedQr.acmIdCandidate,
            }));

        if (resolvedEvent && isEvolvexEvent(resolvedEvent)) {
            let acmIdToVerify = parsedQr.acmIdCandidate || cleanToken.toUpperCase();

            // If ACM domain URL carried a students.token, resolve acm_id from ACE_REG.students
            if (parsedQr.studentTokenCandidate) {
                try {
                    const directMember = await findAcmMemberInAceReg(acmIdToVerify);
                    if (!directMember) {
                        const byToken = await findAcmMemberByStudentToken(parsedQr.studentTokenCandidate);
                        if (byToken?.acmId) {
                            acmIdToVerify = byToken.acmId;
                        }
                    }
                } catch (extErr) {
                    console.error("[ACM QR] Student token lookup failed:", extErr.message);
                    return {
                        success: false,
                        code: "EXTERNAL_DB_ERROR",
                        message: "Unable to connect to ACM members database right now. Please try again.",
                    };
                }
            }

            return await processAcmCheckIn({
                eventId: resolvedEvent._id,
                acmId: acmIdToVerify,
                sessionId: null,
                checkInMethod: "acm_qr",
            });
        }

        if (resolvedEvent && !isEvolvexEvent(resolvedEvent) && !isExistingNonEvolvexCheckIn) {
            return {
                success: false,
                code: "WRONG_EVENT",
                message: `Participant (${parsedQr.acmIdCandidate || cleanToken}) is not registered for "${resolvedEvent.eventName}". Select EvolveX for ACM card verification.`,
            };
        }
    }

    /*
     * 0b. Non-ACM EvolveX QR flow.
     *     Strictly rejects wrong event, rejects ACM members (who must use their ACM card QR/ID),
     *     and authoritatively validates against evovlex_real_registrations (isAcmMember === false
     *     and valid registration/payment status) on every scan.
     */
    let evolvexNonAcmMeta = null;
    if (parsedQr.kind === "evolvex_qr") {
        if (targetEvent && !isEvolvexEvent(targetEvent)) {
            return {
                success: false,
                code: "WRONG_EVENT",
                message: `This EvolveX QR code is not valid for "${targetEvent.eventName}". Please select the EvolveX event.`,
            };
        }

        if (!process.env.EVENT_REGISTRATIONS_MONGO_URI) {
            return {
                success: false,
                code: "EXTERNAL_DB_ERROR",
                message: "EvolveX registration database is not configured.",
            };
        }

        let evolvexReg = null;
        try {
            evolvexReg = await findEvolvexRegistrationByQrToken(cleanToken);
        } catch (extErr) {
            console.error("[EvolveX QR] External DB lookup failed:", extErr.message);
            return {
                success: false,
                code: "EXTERNAL_DB_ERROR",
                message: "Unable to connect to EvolveX registration database right now. Please try again.",
            };
        }

        if (!evolvexReg) {
            return {
                success: false,
                code: "INVALID_QR",
                message: "This QR code is not found in EvolveX registrations.",
            };
        }

        const validation = validateEvolvexNonAcmRegistration(evolvexReg);
        if (!validation.valid) {
            return {
                success: false,
                code: validation.code,
                message: validation.message,
                participant: {
                    name: evolvexReg.name || "",
                    email: String(evolvexReg.email || "").trim().toLowerCase(),
                    registrationNumber: evolvexReg.registrationNumber || "",
                    branch: evolvexReg.branch || "",
                    section: evolvexReg.section || "",
                    paymentMode: evolvexReg.paymentMode || "",
                    memberType: evolvexReg.isAcmMember ? "ace" : "non-ace",
                },
            };
        }

        // Resolve EvolveX event if not explicitly passed
        if (!targetEvent) {
            targetEvent = await Event.findOne({
                eventName: { $regex: /evolv?ex|evovlex/i },
                archived: { $ne: true },
            });
        }

        if (!targetEvent) {
            return {
                success: false,
                code: "EVENT_NOT_FOUND",
                message: "Please select the EvolveX event before scanning this QR code.",
            };
        }

        if (!targetEvent.checkIn?.enabled) {
            return {
                success: false,
                code: "CHECKIN_DISABLED",
                message: "Check-in is not enabled for this event.",
            };
        }

        const normalizedEmail = validation.email;
        evolvexNonAcmMeta = {
            registrationNumber: evolvexReg.registrationNumber || "",
            branch: evolvexReg.branch || "",
            section: evolvexReg.section || "",
            paymentMode: validation.paymentMode,
        };

        const sessionsSnapshot = (targetEvent.checkIn?.sessions || []).map((session) => ({
            sessionId: session.sessionId,
            date: session.date,
            sessionName: session.name,
            checkedIn: false,
            checkedInAt: null,
            method: "qr",
        }));

        const checkIn = await findOrCreateCheckInAtomic({
            event: targetEvent,
            queryOr: [
                { participantId: normalizedEmail },
                { qrToken: evolvexReg.qrToken || cleanToken },
                { email: normalizedEmail },
            ],
            createDoc: {
                eventId: targetEvent._id,
                participantId: normalizedEmail,
                aceId: null,
                memberType: "non-ace",
                name: evolvexReg.name || normalizedEmail.split("@")[0],
                email: normalizedEmail,
                qrToken: evolvexReg.qrToken || cleanToken,
                sessions: sessionsSnapshot,
                totalSessions: sessionsSnapshot.length,
                attendedSessions: 0,
                attendancePercentage: 0,
                eligible: false,
            },
        });

        // Guard against an ACM member record ever colliding with a non-ACM EvolveX QR
        if (checkIn.memberType === "ace") {
            return {
                success: false,
                code: "WRONG_CATEGORY",
                message:
                    "This participant is an ACM member. Please verify them using their ACM membership card QR or ACM ID instead.",
            };
        }

        const currentSession = getCurrentSession(targetEvent);
        if (!currentSession) {
            const inactiveReason = getInactiveSessionReason(targetEvent);
            return {
                success: false,
                code: inactiveReason.code,
                message: inactiveReason.message,
            };
        }

        const atomicRes = await markCheckInSessionAtomic({
            checkInId: checkIn._id,
            event: targetEvent,
            targetSession: currentSession,
            method: "qr",
        });

        const updatedCheckIn = atomicRes.checkIn || checkIn;

        if (atomicRes.alreadyCheckedIn) {
            return {
                success: false,
                code: "ALREADY_CHECKED_IN",
                message: "Already scanned for this session",
                participant: {
                    participantId: updatedCheckIn.participantId,
                    aceId: updatedCheckIn.aceId,
                    memberType: updatedCheckIn.memberType,
                    name: updatedCheckIn.name,
                    email: updatedCheckIn.email,
                    ...evolvexNonAcmMeta,
                },
                session: {
                    sessionId: currentSession.sessionId,
                    name: currentSession.name,
                    date: currentSession.date,
                },
                attendance: {
                    attendedSessions: updatedCheckIn.attendedSessions,
                    totalSessions: updatedCheckIn.totalSessions,
                    percentage: updatedCheckIn.attendancePercentage,
                    eligible: updatedCheckIn.eligible,
                },
            };
        }

        const stats = await getEventAttendanceStats(targetEvent._id, targetEvent);

        return {
            success: true,
            code: "CHECKED_IN",
            message: "Non-ACM participant verified and checked in successfully.",
            method: "qr",
            participant: {
                participantId: updatedCheckIn.participantId,
                aceId: updatedCheckIn.aceId,
                memberType: updatedCheckIn.memberType,
                name: updatedCheckIn.name,
                email: updatedCheckIn.email,
                ...evolvexNonAcmMeta,
            },
            session: {
                sessionId: currentSession.sessionId,
                name: currentSession.name,
                date: currentSession.date,
                startTime: currentSession.startTime,
                endTime: currentSession.endTime,
            },
            attendance: {
                attendedSessions: updatedCheckIn.attendedSessions,
                totalSessions: updatedCheckIn.totalSessions,
                percentage: updatedCheckIn.attendancePercentage,
                eligible: updatedCheckIn.eligible,
            },
            stats,
        };
    }

    /*
     * 1. Find participant in main ACE.checkins database.
     *    When eventId is provided, strictly scope lookup to that event
     *    to prevent cross-event participant matching.
     *    (Preserves Xcelerate and internal ACE QR formats.)
     */
    const lookupOr = [
        { qrToken: cleanToken },
        { qrToken: rawToken },
        { participantId: cleanToken },
    ];
    if (parsedQr.acmIdCandidate) {
        lookupOr.push({ participantId: parsedQr.acmIdCandidate });
        lookupOr.push({ aceId: parsedQr.acmIdCandidate });
    }

    const lookupQuery = { $or: lookupOr };
    if (targetEvent) {
        lookupQuery.eventId = targetEvent._id;
    }

    let checkIn = await CheckIn.findOne(lookupQuery);

    /*
     * 1b. If EvolveX is selected and a raw token wasn't found in ACE.checkins,
     *     check evovlex_real_registrations (read-only) with full non-ACM validation.
     */
    if (!checkIn && process.env.EVENT_REGISTRATIONS_MONGO_URI && isEvolvexEvent(targetEvent)) {
        let evolvexReg = null;
        try {
            evolvexReg = await findEvolvexRegistrationByQrToken(cleanToken);
        } catch (extErr) {
            console.error("[EvolveX QR] External DB lookup failed:", extErr.message);
            return {
                success: false,
                code: "EXTERNAL_DB_ERROR",
                message: "Unable to connect to EvolveX registration database right now. Please try again.",
            };
        }

        if (!evolvexReg) {
            return {
                success: false,
                code: "INVALID_QR",
                message: "This QR code is not found in EvolveX registrations.",
            };
        }

        const validation = validateEvolvexNonAcmRegistration(evolvexReg);
        if (!validation.valid) {
            return {
                success: false,
                code: validation.code,
                message: validation.message,
                participant: {
                    name: evolvexReg.name || "",
                    email: String(evolvexReg.email || "").trim().toLowerCase(),
                    registrationNumber: evolvexReg.registrationNumber || "",
                    branch: evolvexReg.branch || "",
                    section: evolvexReg.section || "",
                    paymentMode: evolvexReg.paymentMode || "",
                    memberType: evolvexReg.isAcmMember ? "ace" : "non-ace",
                },
            };
        }

        if (!targetEvent.checkIn?.enabled) {
            return {
                success: false,
                code: "CHECKIN_DISABLED",
                message: "Check-in is not enabled for this event.",
            };
        }

        const normalizedEmail = validation.email;
        evolvexNonAcmMeta = {
            registrationNumber: evolvexReg.registrationNumber || "",
            branch: evolvexReg.branch || "",
            section: evolvexReg.section || "",
            paymentMode: validation.paymentMode,
        };

        const sessions = (targetEvent.checkIn?.sessions || []).map((session) => ({
            sessionId: session.sessionId,
            date: session.date,
            sessionName: session.name,
            checkedIn: false,
            checkedInAt: null,
            method: "qr",
        }));

        checkIn = await findOrCreateCheckInAtomic({
            event: targetEvent,
            queryOr: [
                { participantId: normalizedEmail },
                { qrToken: evolvexReg.qrToken || cleanToken },
                { email: normalizedEmail },
            ],
            createDoc: {
                eventId: targetEvent._id,
                participantId: normalizedEmail,
                aceId: null,
                memberType: "non-ace",
                name: evolvexReg.name || normalizedEmail.split("@")[0],
                email: normalizedEmail,
                qrToken: evolvexReg.qrToken || cleanToken,
                sessions,
                totalSessions: sessions.length,
                attendedSessions: 0,
                attendancePercentage: 0,
                eligible: false,
            },
        });
    }

    if (!checkIn) {
        return {
            success: false,

            code: "INVALID_QR",

            message:
                "Invalid or unrecognized QR code.",
        };
    }


    /*
     * 2. Find event.
     */
    const event =
        targetEvent ||
        (await Event.findById(
            checkIn.eventId
        ));


    if (!event) {
        return {
            success: false,

            code: "EVENT_NOT_FOUND",

            message:
                "Event associated with this QR was not found.",
        };
    }


    /*
     * 3. Check whether check-in is enabled.
     */
    if (!event.checkIn?.enabled) {
        return {
            success: false,

            code: "CHECKIN_DISABLED",

            message:
                "Check-in is not enabled for this event.",
        };
    }


    /*
     * 4. Determine active session (Strict window + 30 min grace).
     */
    const currentSession =
        getCurrentSession(event);


    if (!currentSession) {
        const inactiveReason = getInactiveSessionReason(event);
        return {
            success: false,
            code: inactiveReason.code,
            message: inactiveReason.message,
        };
    }


    /*
     * 5-8. Atomically record attendance and prevent duplicate/concurrent scans.
     */
    const atomicRes = await markCheckInSessionAtomic({
        checkInId: checkIn._id,
        event,
        targetSession: currentSession,
        method: "qr",
    });

    const updatedCheckIn = atomicRes.checkIn || checkIn;

    if (atomicRes.alreadyCheckedIn) {
        return {
            success: false,

            code: "ALREADY_CHECKED_IN",

            message:
                "Already scanned for this session",

            participant: {
                participantId:
                    updatedCheckIn.participantId,

                aceId:
                    updatedCheckIn.aceId,

                memberType:
                    updatedCheckIn.memberType,

                name:
                    updatedCheckIn.name,

                email:
                    updatedCheckIn.email,

                ...(evolvexNonAcmMeta || {}),
            },

            session: {
                sessionId:
                    currentSession.sessionId,

                name:
                    currentSession.name,

                date:
                    currentSession.date,
            },

            attendance: {
                attendedSessions:
                    updatedCheckIn.attendedSessions,

                totalSessions:
                    updatedCheckIn.totalSessions,

                percentage:
                    updatedCheckIn.attendancePercentage,

                eligible:
                    updatedCheckIn.eligible,
            },
        };
    }


    /*
     * 9. Return useful information
     *    to scanner UI.
     */
    const stats = await getEventAttendanceStats(event._id, event);

    return {
        success: true,

        code: "CHECKED_IN",

        message:
            "Participant checked in successfully.",

        method: "qr",

        participant: {
            participantId:
                updatedCheckIn.participantId,

            aceId:
                updatedCheckIn.aceId,

            memberType:
                updatedCheckIn.memberType,

            name:
                updatedCheckIn.name,

            email:
                updatedCheckIn.email,

            ...(evolvexNonAcmMeta || {}),
        },

        session: {
            sessionId:
                currentSession.sessionId,

            name:
                currentSession.name,

            date:
                currentSession.date,

            startTime:
                currentSession.startTime,

            endTime:
                currentSession.endTime,
        },

        attendance: {
            attendedSessions:
                updatedCheckIn.attendedSessions,

            totalSessions:
                updatedCheckIn.totalSessions,

            percentage:
                updatedCheckIn.attendancePercentage,

            eligible:
                updatedCheckIn.eligible,
        },

        stats,
    };
};


// ============================================================
// MANUAL CHECK-IN
// ============================================================

/*
 * Manual check-in.
 *
 * Supports both:
 *
 * ACE:
 *     participantId = ACE ID
 *
 * Non-ACE:
 *     participantId = email
 */
export const processManualCheckIn = async ({
    eventId,
    participantId,
    sessionId,
}) => {
    if (!eventId) {
        return {
            success: false,
            code: "EVENT_NOT_FOUND",
            message: "Event ID is required.",
        };
    }

    if (!mongoose.Types.ObjectId.isValid(eventId)) {
        return {
            success: false,
            code: "EVENT_NOT_FOUND",
            message: "Invalid Event ID provided.",
        };
    }

    if (!participantId) {
        return {
            success: false,
            code: "PARTICIPANT_NOT_FOUND",
            message: "Participant ID is required.",
        };
    }

    if (!sessionId) {
        return {
            success: false,
            code: "SESSION_NOT_FOUND",
            message: "Session ID is required.",
        };
    }

    /*
     * 1. Find event.
     */
    const event = await Event.findById(eventId);

    if (!event) {
        return {
            success: false,
            code: "EVENT_NOT_FOUND",
            message: "Event was not found.",
        };
    }

    /*
     * 2. Check whether check-in is enabled.
     */
    if (!event.checkIn?.enabled) {
        return {
            success: false,
            code: "CHECKIN_DISABLED",
            message: "Check-in is not enabled for this event.",
        };
    }

    /*
     * 3. Find requested session.
     */
    const eventSession = event.checkIn?.sessions?.find(
        (session) => session.sessionId === sessionId
    );

    if (!eventSession) {
        return {
            success: false,
            code: "SESSION_NOT_FOUND",
            message: "Session was not found for this event.",
        };
    }

    // Enforce strict session window on EvolveX events (preserve historical Xcelerate manual behavior)
    if (isEvolvexEvent(event)) {
        const windowCheck = validateTargetSessionWindow(eventSession, event);
        if (!windowCheck.active) {
            return {
                success: false,
                code: windowCheck.code,
                message: windowCheck.message,
            };
        }
    }

    const rawParticipantId = String(participantId).trim();

    // Same rule as recipientService.normalizePeople() /
    // getParticipantIdentity(): email-shaped input is lowercased,
    // everything else (an ACE ID) is uppercased.
    const normalizedParticipantId = rawParticipantId.includes("@")
        ? rawParticipantId.toLowerCase()
        : rawParticipantId.replace(/\s+/g, "").toUpperCase();

    /*
     * 4. Find participant using the
     * universal participant identity.
     */
    const checkIn = await CheckIn.findOne({
        eventId: event._id,
        $or: [
            { participantId: normalizedParticipantId },
            { email: rawParticipantId.toLowerCase() },
            { qrToken: rawParticipantId }
        ]
    });

    if (!checkIn) {
        return {
            success: false,
            code: "PARTICIPANT_NOT_FOUND",
            message: "Participant was not found for this event.",
        };
    }

    /*
     * 5-8. Atomically mark manual attendance and prevent duplicates/races.
     */
    const atomicRes = await markCheckInSessionAtomic({
        checkInId: checkIn._id,
        event,
        targetSession: eventSession,
        method: "manual",
    });

    const updatedCheckIn = atomicRes.checkIn || checkIn;

    if (atomicRes.alreadyCheckedIn) {
        return {
            success: false,
            code: "ALREADY_CHECKED_IN",
            message: "Already scanned for this session",
            participant: {
                participantId: updatedCheckIn.participantId,
                aceId: updatedCheckIn.aceId,
                memberType: updatedCheckIn.memberType,
                name: updatedCheckIn.name,
                email: updatedCheckIn.email,
            },
            session: {
                sessionId: eventSession.sessionId,
                name: eventSession.name,
                date: eventSession.date,
            },
            attendance: {
                attendedSessions: updatedCheckIn.attendedSessions,
                totalSessions: updatedCheckIn.totalSessions,
                percentage: updatedCheckIn.attendancePercentage,
                eligible: updatedCheckIn.eligible,
            },
        };
    }

    const stats = await getEventAttendanceStats(event._id, event);

    return {
        success: true,
        code: "CHECKED_IN",
        message: "Participant manually checked in successfully.",
        method: "manual",
        participant: {
            participantId: updatedCheckIn.participantId,
            aceId: updatedCheckIn.aceId,
            memberType: updatedCheckIn.memberType,
            name: updatedCheckIn.name,
            email: updatedCheckIn.email,
        },
        session: {
            sessionId: eventSession.sessionId,
            name: eventSession.name,
            date: eventSession.date,
        },
        attendance: {
            attendedSessions: updatedCheckIn.attendedSessions,
            totalSessions: updatedCheckIn.totalSessions,
            percentage: updatedCheckIn.attendancePercentage,
            eligible: updatedCheckIn.eligible,
        },
        stats,
    };
};


// ============================================================
// EVOLVEX ACM MEMBER SEARCH & VERIFICATION
// ============================================================

/*
 * Verify an ACM participant against BOTH:
 *   1. External EvolveX registrations DB (event registration confirmation)
 *   2. External ACM members DB - ACE_REG (ACM membership verification across
 *      registrations, batch_2025, and students collections)
 *
 * Strictly read-only on both external databases.
 */
export const searchAcmParticipant = async ({
    eventId,
    acmId,
    sessionId = null,
}) => {
    if (!eventId || !mongoose.Types.ObjectId.isValid(eventId)) {
        return {
            success: false,
            code: "INVALID_EVENT_ID",
            message: "A valid event is required.",
        };
    }

    const normalizedAcmId = String(acmId || "").trim().replace(/\s+/g, "").toUpperCase();
    if (!normalizedAcmId) {
        return {
            success: false,
            code: "ACM_ID_REQUIRED",
            message: "Please enter an ACM ID.",
        };
    }

    const event = await Event.findById(eventId);
    if (!event) {
        return {
            success: false,
            code: "EVENT_NOT_FOUND",
            message: "Event not found.",
        };
    }

    if (!event.checkIn?.enabled) {
        return {
            success: false,
            code: "CHECKIN_DISABLED",
            message: "Check-in is not enabled for this event.",
        };
    }

    if (!isEvolvexEvent(event)) {
        return {
            success: false,
            code: "WRONG_EVENT",
            message: `ACM EvolveX verification is only available for EvolveX events (selected: "${event.eventName}").`,
        };
    }

    let acmMember = null;
    let evolvexReg = null;

    try {
        [acmMember, evolvexReg] = await Promise.all([
            findAcmMemberInAceReg(normalizedAcmId),
            findEvolvexRegistrationByAcmId(normalizedAcmId),
        ]);
    } catch (extErr) {
        console.error("[ACM Verification] External DB error:", extErr.message);
        return {
            success: false,
            code: "EXTERNAL_DB_ERROR",
            message: "Unable to verify against external databases right now. Please try again.",
        };
    }

    const acmMemberVerified = Boolean(acmMember);
    const evolvexRegistered = Boolean(evolvexReg);

    if (!acmMemberVerified && !evolvexRegistered) {
        return {
            success: false,
            code: "ACM_AND_REGISTRATION_NOT_FOUND",
            message: `ACM ID "${normalizedAcmId}" was not found in ACM members database (ACE_REG) or EvolveX registrations.`,
            acmMemberVerified: false,
            evolvexRegistered: false,
        };
    }

    if (!acmMemberVerified) {
        return {
            success: false,
            code: "ACM_MEMBERSHIP_NOT_FOUND",
            message: `ACM ID "${normalizedAcmId}" is registered for EvolveX, but was NOT found in the ACM members database (ACE_REG).`,
            acmMemberVerified: false,
            evolvexRegistered: true,
            participant: {
                acmId: normalizedAcmId,
                name: evolvexReg.name || "",
                email: evolvexReg.email || "",
                branch: evolvexReg.branch || "",
                section: evolvexReg.section || "",
                registrationNumber: evolvexReg.registrationNumber || "",
                memberType: "ace",
            },
        };
    }

    if (!evolvexRegistered) {
        return {
            success: false,
            code: "EVOLVEX_REGISTRATION_NOT_FOUND",
            message: `ACM ID "${normalizedAcmId}" is a valid ACM member (${acmMember.sourceCollection}), but is NOT registered for EvolveX.`,
            acmMemberVerified: true,
            evolvexRegistered: false,
            participant: {
                acmId: acmMember.acmId,
                name: acmMember.name || "",
                email: acmMember.email || "",
                branch: acmMember.branch || "",
                year: acmMember.year || "",
                acmSourceCollection: acmMember.sourceCollection,
                memberType: "ace",
            },
        };
    }

    const acmRegValidation = validateEvolvexAcmRegistration(evolvexReg);
    if (!acmRegValidation.valid) {
        return {
            success: false,
            code: acmRegValidation.code,
            message: acmRegValidation.message,
            acmMemberVerified: true,
            evolvexRegistered: false,
            participant: {
                acmId: normalizedAcmId,
                name: evolvexReg.name || acmMember.name || "",
                email: String(evolvexReg.email || "").trim().toLowerCase(),
                branch: evolvexReg.branch || acmMember.branch || "",
                section: evolvexReg.section || "",
                registrationNumber: evolvexReg.registrationNumber || "",
                acmSourceCollection: acmMember.sourceCollection,
                memberType: evolvexReg.isAcmMember ? "ace" : "non-ace",
            },
        };
    }

    // Both verified — check existing CheckIn status for this event/session
    const normalizedEmail = acmRegValidation.email;
    const existingCheckIn = await CheckIn.findOne({
        eventId: event._id,
        $or: [
            { participantId: normalizedAcmId },
            { aceId: normalizedAcmId },
            ...(normalizedEmail ? [{ email: normalizedEmail }] : []),
        ],
    });

    const activeSession = sessionId
        ? event.checkIn?.sessions?.find((s) => s.sessionId === sessionId) || null
        : getCurrentSession(event);

    const sessionActive = activeSession ? isSessionActiveNow(activeSession) : false;

    let alreadyCheckedIn = false;
    if (existingCheckIn && activeSession) {
        const sess = existingCheckIn.sessions.find(
            (s) => s.sessionId === activeSession.sessionId
        );
        alreadyCheckedIn = Boolean(sess?.checkedIn);
    }

    return {
        success: true,
        code: alreadyCheckedIn ? "ALREADY_CHECKED_IN" : "VERIFIED",
        message: alreadyCheckedIn
            ? "Already scanned for this session"
            : sessionActive
            ? "ACM membership and EvolveX registration verified successfully."
            : validateTargetSessionWindow(activeSession, event).message,
        acmMemberVerified: true,
        evolvexRegistered: true,
        sessionActive,
        alreadyCheckedIn,
        canCheckIn: !alreadyCheckedIn && sessionActive,
        participant: {
            participantId: normalizedAcmId,
            acmId: normalizedAcmId,
            aceId: normalizedAcmId,
            memberType: "ace",
            name: evolvexReg.name || acmMember.name || "",
            email: normalizedEmail,
            branch: evolvexReg.branch || acmMember.branch || "",
            section: evolvexReg.section || "",
            registrationNumber: evolvexReg.registrationNumber || "",
            phone: evolvexReg.whatsappNumber || acmMember.phone || "",
            acmSourceCollection: acmMember.sourceCollection,
        },
        session: activeSession
            ? {
                sessionId: activeSession.sessionId,
                name: activeSession.name,
                date: activeSession.date,
                startTime: activeSession.startTime,
                endTime: activeSession.endTime,
            }
            : null,
        attendance: existingCheckIn
            ? {
                attendedSessions: existingCheckIn.attendedSessions,
                totalSessions: existingCheckIn.totalSessions,
                percentage: existingCheckIn.attendancePercentage,
                eligible: existingCheckIn.eligible,
            }
            : null,
    };
};

/*
 * Verify & mark attendance for an ACM participant.
 * Always re-verifies BOTH EvolveX registration and ACE_REG membership server-side.
 * Stores attendance strictly in the main ACE.checkins collection.
 */
export const processAcmCheckIn = async ({
    eventId,
    acmId,
    sessionId = null,
    checkInMethod = "acm_id",
}) => {
    if (!eventId || !mongoose.Types.ObjectId.isValid(eventId)) {
        return {
            success: false,
            code: "INVALID_EVENT_ID",
            message: "A valid event ID is required.",
        };
    }

    const normalizedAcmId = String(acmId || "").trim().replace(/\s+/g, "").toUpperCase();
    if (!normalizedAcmId) {
        return {
            success: false,
            code: "ACM_ID_REQUIRED",
            message: "ACM ID is required.",
        };
    }

    const event = await Event.findById(eventId);
    if (!event) {
        return {
            success: false,
            code: "EVENT_NOT_FOUND",
            message: "Event was not found.",
        };
    }

    if (!event.checkIn?.enabled) {
        return {
            success: false,
            code: "CHECKIN_DISABLED",
            message: "Check-in is not enabled for this event.",
        };
    }

    if (!isEvolvexEvent(event)) {
        return {
            success: false,
            code: "WRONG_EVENT",
            message: `ACM EvolveX verification is only available for EvolveX events (selected: "${event.eventName}").`,
        };
    }

    // Re-verify BOTH external databases server-side
    let acmMember = null;
    let evolvexReg = null;
    try {
        [acmMember, evolvexReg] = await Promise.all([
            findAcmMemberInAceReg(normalizedAcmId),
            findEvolvexRegistrationByAcmId(normalizedAcmId),
        ]);
    } catch (extErr) {
        console.error("[ACM Check-In] External DB error:", extErr.message);
        return {
            success: false,
            code: "EXTERNAL_DB_ERROR",
            message: "Unable to connect to external databases to verify ACM participant.",
        };
    }

    if (!acmMember) {
        return {
            success: false,
            code: "ACM_MEMBERSHIP_NOT_FOUND",
            message: `ACM ID "${normalizedAcmId}" is not a valid ACM member in ACE_REG.`,
        };
    }

    if (!evolvexReg) {
        return {
            success: false,
            code: "EVOLVEX_REGISTRATION_NOT_FOUND",
            message: `ACM ID "${normalizedAcmId}" is not registered for EvolveX.`,
        };
    }

    const acmRegValidation = validateEvolvexAcmRegistration(evolvexReg);
    if (!acmRegValidation.valid) {
        return {
            success: false,
            code: acmRegValidation.code,
            message: acmRegValidation.message,
        };
    }

    const normalizedEmail = acmRegValidation.email;

    // Resolve session: explicit sessionId or currently active session
    // Resolve session and strictly enforce its configured IST time window
    const targetSession = sessionId
        ? event.checkIn?.sessions?.find((s) => s.sessionId === sessionId)
        : getCurrentSession(event);

    if (!targetSession) {
        if (sessionId) {
            return {
                success: false,
                code: "SESSION_NOT_FOUND",
                message: "Session was not found for this event.",
            };
        }
        const inactiveReason = getInactiveSessionReason(event);
        return {
            success: false,
            code: inactiveReason.code,
            message: inactiveReason.message,
        };
    }

    const windowCheck = validateTargetSessionWindow(targetSession, event);
    if (!windowCheck.active) {
        return {
            success: false,
            code: windowCheck.code,
            message: windowCheck.message,
        };
    }

    // Find or create CheckIn record in main ACE DB (race-safe)
    const sessions = (event.checkIn?.sessions || []).map((session) => ({
        sessionId: session.sessionId,
        date: session.date,
        sessionName: session.name,
        checkedIn: false,
        checkedInAt: null,
        method: checkInMethod,
    }));

    const checkIn = await findOrCreateCheckInAtomic({
        event,
        queryOr: [
            { participantId: normalizedAcmId },
            { aceId: normalizedAcmId },
            { email: normalizedEmail },
        ],
        createDoc: {
            eventId: event._id,
            participantId: normalizedAcmId,
            aceId: normalizedAcmId,
            memberType: "ace",
            name: evolvexReg.name || acmMember.name || normalizedEmail.split("@")[0],
            email: normalizedEmail,
            // Do NOT reuse any EvolveX QR token for ACM members; ACM members use their ACM card QR/ID.
            qrToken: generateQrToken(),
            sessions,
            totalSessions: sessions.length,
            attendedSessions: 0,
            attendancePercentage: 0,
            eligible: false,
        },
    });

    // Atomically mark attendance & prevent duplicate/concurrent check-ins
    const atomicRes = await markCheckInSessionAtomic({
        checkInId: checkIn._id,
        event,
        targetSession,
        method: checkInMethod,
    });

    const updatedCheckIn = atomicRes.checkIn || checkIn;

    if (atomicRes.alreadyCheckedIn) {
        return {
            success: false,
            code: "ALREADY_CHECKED_IN",
            message: "Already scanned for this session",
            participant: {
                participantId: updatedCheckIn.participantId,
                aceId: updatedCheckIn.aceId,
                memberType: updatedCheckIn.memberType,
                name: updatedCheckIn.name,
                email: updatedCheckIn.email,
                branch: evolvexReg.branch || acmMember.branch || "",
                section: evolvexReg.section || "",
                registrationNumber: evolvexReg.registrationNumber || "",
                acmSourceCollection: acmMember.sourceCollection,
            },
            session: {
                sessionId: targetSession.sessionId,
                name: targetSession.name,
                date: targetSession.date,
            },
            attendance: {
                attendedSessions: updatedCheckIn.attendedSessions,
                totalSessions: updatedCheckIn.totalSessions,
                percentage: updatedCheckIn.attendancePercentage,
                eligible: updatedCheckIn.eligible,
            },
        };
    }

    const stats = await getEventAttendanceStats(event._id, event);

    return {
        success: true,
        code: "CHECKED_IN",
        message: "ACM participant verified and checked in successfully.",
        method: checkInMethod,
        participant: {
            participantId: updatedCheckIn.participantId,
            aceId: updatedCheckIn.aceId,
            memberType: updatedCheckIn.memberType,
            name: updatedCheckIn.name,
            email: updatedCheckIn.email,
            branch: evolvexReg.branch || acmMember.branch || "",
            section: evolvexReg.section || "",
            registrationNumber: evolvexReg.registrationNumber || "",
            acmSourceCollection: acmMember.sourceCollection,
        },
        session: {
            sessionId: targetSession.sessionId,
            name: targetSession.name,
            date: targetSession.date,
            startTime: targetSession.startTime,
            endTime: targetSession.endTime,
        },
        attendance: {
            attendedSessions: updatedCheckIn.attendedSessions,
            totalSessions: updatedCheckIn.totalSessions,
            percentage: updatedCheckIn.attendancePercentage,
            eligible: updatedCheckIn.eligible,
        },
        stats,
    };
};


// ============================================================
// EVOLVEX NON-ACM MANUAL GMAIL SEARCH & VERIFICATION
// ============================================================

/*
 * Read-only lookup for a Non-ACM EvolveX participant by registered Gmail address.
 * Validates:
 *   - Event is EvolveX and check-in is enabled
 *   - Email exists in evovlex_real_registrations
 *   - isAcmMember === false
 *   - Registration and payment status are valid
 */
export const searchNonAcmEvolvexParticipant = async ({
    eventId,
    email,
    sessionId = null,
}) => {
    if (!eventId || !mongoose.Types.ObjectId.isValid(eventId)) {
        return {
            success: false,
            code: "INVALID_EVENT_ID",
            message: "A valid event is required.",
        };
    }

    const normalizedEmail = String(email || "").trim().toLowerCase();
    if (!normalizedEmail) {
        return {
            success: false,
            code: "EMAIL_REQUIRED",
            message: "Please enter the participant's registered Gmail address.",
        };
    }

    if (!EMAIL_PATTERN.test(normalizedEmail)) {
        return {
            success: false,
            code: "INVALID_EMAIL",
            message: "Please enter a valid email address.",
        };
    }

    const event = await Event.findById(eventId);
    if (!event) {
        return {
            success: false,
            code: "EVENT_NOT_FOUND",
            message: "Event not found.",
        };
    }

    if (!event.checkIn?.enabled) {
        return {
            success: false,
            code: "CHECKIN_DISABLED",
            message: "Check-in is not enabled for this event.",
        };
    }

    if (!isEvolvexEvent(event)) {
        return {
            success: false,
            code: "WRONG_EVENT",
            message: `Non-ACM Gmail verification is only available for EvolveX events (selected: "${event.eventName}").`,
        };
    }

    let evolvexReg = null;
    try {
        evolvexReg = await findEvolvexRegistrationByEmail(normalizedEmail);
    } catch (extErr) {
        console.error("[Non-ACM Gmail Verification] External DB error:", extErr.message);
        return {
            success: false,
            code: "EXTERNAL_DB_ERROR",
            message: "Unable to verify against EvolveX registration database right now. Please try again.",
        };
    }

    if (!evolvexReg) {
        return {
            success: false,
            code: "EVOLVEX_REGISTRATION_NOT_FOUND",
            message: `No EvolveX registration found for "${normalizedEmail}".`,
            evolvexRegistered: false,
            isNonAcm: false,
            paymentValid: false,
        };
    }

    const validation = validateEvolvexNonAcmRegistration(evolvexReg);
    if (!validation.valid) {
        return {
            success: false,
            code: validation.code,
            message: validation.message,
            evolvexRegistered: true,
            isNonAcm: evolvexReg.isAcmMember === false,
            paymentValid: validation.code !== "INVALID_PAYMENT_STATUS",
            participant: {
                name: evolvexReg.name || "",
                email: String(evolvexReg.email || "").trim().toLowerCase(),
                registrationNumber: evolvexReg.registrationNumber || "",
                branch: evolvexReg.branch || "",
                section: evolvexReg.section || "",
                paymentMode: evolvexReg.paymentMode || "",
                isAcmMember: Boolean(evolvexReg.isAcmMember),
                memberType: evolvexReg.isAcmMember ? "ace" : "non-ace",
            },
        };
    }

    const existingCheckIn = await CheckIn.findOne({
        eventId: event._id,
        $or: [
            { participantId: validation.email },
            { email: validation.email },
            ...(evolvexReg.qrToken ? [{ qrToken: evolvexReg.qrToken }] : []),
        ],
    });

    const activeSession = sessionId
        ? event.checkIn?.sessions?.find((s) => s.sessionId === sessionId) || null
        : getCurrentSession(event);

    const sessionActive = activeSession ? isSessionActiveNow(activeSession) : false;

    let alreadyCheckedIn = false;
    if (existingCheckIn && activeSession) {
        const sess = existingCheckIn.sessions.find(
            (s) => s.sessionId === activeSession.sessionId
        );
        alreadyCheckedIn = Boolean(sess?.checkedIn);
    }

    return {
        success: true,
        code: alreadyCheckedIn ? "ALREADY_CHECKED_IN" : "VERIFIED",
        message: alreadyCheckedIn
            ? "Already scanned for this session"
            : sessionActive
            ? "Non-ACM EvolveX registration and payment details verified successfully."
            : validateTargetSessionWindow(activeSession, event).message,
        evolvexRegistered: true,
        isNonAcm: true,
        paymentValid: true,
        sessionActive,
        alreadyCheckedIn,
        canCheckIn: !alreadyCheckedIn && sessionActive,
        participant: {
            participantId: validation.email,
            aceId: null,
            memberType: "non-ace",
            name: evolvexReg.name || "",
            email: validation.email,
            branch: evolvexReg.branch || "",
            section: evolvexReg.section || "",
            registrationNumber: evolvexReg.registrationNumber || "",
            phone: evolvexReg.whatsappNumber || "",
            paymentMode: validation.paymentMode,
            isAcmMember: false,
        },
        session: activeSession
            ? {
                sessionId: activeSession.sessionId,
                name: activeSession.name,
                date: activeSession.date,
                startTime: activeSession.startTime,
                endTime: activeSession.endTime,
            }
            : null,
        attendance: existingCheckIn
            ? {
                attendedSessions: existingCheckIn.attendedSessions,
                totalSessions: existingCheckIn.totalSessions,
                percentage: existingCheckIn.attendancePercentage,
                eligible: existingCheckIn.eligible,
            }
            : null,
    };
};

/*
 * Verify & mark attendance for a Non-ACM EvolveX participant via manual Gmail fallback.
 * Always re-verifies against evovlex_real_registrations server-side and stores attendance
 * strictly in the main ACE.checkins collection with duplicate & concurrency protection.
 */
export const processNonAcmEvolvexCheckIn = async ({
    eventId,
    email,
    sessionId = null,
    checkInMethod = "manual",
}) => {
    if (!eventId || !mongoose.Types.ObjectId.isValid(eventId)) {
        return {
            success: false,
            code: "INVALID_EVENT_ID",
            message: "A valid event ID is required.",
        };
    }

    const normalizedEmail = String(email || "").trim().toLowerCase();
    if (!normalizedEmail) {
        return {
            success: false,
            code: "EMAIL_REQUIRED",
            message: "Participant email is required.",
        };
    }

    if (!EMAIL_PATTERN.test(normalizedEmail)) {
        return {
            success: false,
            code: "INVALID_EMAIL",
            message: "Please enter a valid email address.",
        };
    }

    const event = await Event.findById(eventId);
    if (!event) {
        return {
            success: false,
            code: "EVENT_NOT_FOUND",
            message: "Event was not found.",
        };
    }

    if (!event.checkIn?.enabled) {
        return {
            success: false,
            code: "CHECKIN_DISABLED",
            message: "Check-in is not enabled for this event.",
        };
    }

    if (!isEvolvexEvent(event)) {
        return {
            success: false,
            code: "WRONG_EVENT",
            message: `Non-ACM Gmail verification is only available for EvolveX events (selected: "${event.eventName}").`,
        };
    }

    let evolvexReg = null;
    try {
        evolvexReg = await findEvolvexRegistrationByEmail(normalizedEmail);
    } catch (extErr) {
        console.error("[Non-ACM Gmail Check-In] External DB error:", extErr.message);
        return {
            success: false,
            code: "EXTERNAL_DB_ERROR",
            message: "Unable to connect to EvolveX registration database right now.",
        };
    }

    const validation = validateEvolvexNonAcmRegistration(evolvexReg);
    if (!validation.valid) {
        return {
            success: false,
            code: validation.code,
            message: validation.message,
        };
    }

    // Resolve session and strictly enforce its configured IST time window
    const targetSession = sessionId
        ? event.checkIn?.sessions?.find((s) => s.sessionId === sessionId)
        : getCurrentSession(event);

    if (!targetSession) {
        if (sessionId) {
            return {
                success: false,
                code: "SESSION_NOT_FOUND",
                message: "Session was not found for this event.",
            };
        }
        const inactiveReason = getInactiveSessionReason(event);
        return {
            success: false,
            code: inactiveReason.code,
            message: inactiveReason.message,
        };
    }

    const windowCheck = validateTargetSessionWindow(targetSession, event);
    if (!windowCheck.active) {
        return {
            success: false,
            code: windowCheck.code,
            message: windowCheck.message,
        };
    }

    const sessions = (event.checkIn?.sessions || []).map((session) => ({
        sessionId: session.sessionId,
        date: session.date,
        sessionName: session.name,
        checkedIn: false,
        checkedInAt: null,
        method: checkInMethod,
    }));

    const checkIn = await findOrCreateCheckInAtomic({
        event,
        queryOr: [
            { participantId: validation.email },
            { email: validation.email },
            ...(evolvexReg.qrToken ? [{ qrToken: evolvexReg.qrToken }] : []),
        ],
        createDoc: {
            eventId: event._id,
            participantId: validation.email,
            aceId: null,
            memberType: "non-ace",
            name: evolvexReg.name || validation.email.split("@")[0],
            email: validation.email,
            qrToken: evolvexReg.qrToken || generateQrToken(),
            sessions,
            totalSessions: sessions.length,
            attendedSessions: 0,
            attendancePercentage: 0,
            eligible: false,
        },
    });

    const atomicRes = await markCheckInSessionAtomic({
        checkInId: checkIn._id,
        event,
        targetSession,
        method: checkInMethod,
    });

    const updatedCheckIn = atomicRes.checkIn || checkIn;

    if (atomicRes.alreadyCheckedIn) {
        return {
            success: false,
            code: "ALREADY_CHECKED_IN",
            message: "Already scanned for this session",
            participant: {
                participantId: updatedCheckIn.participantId,
                aceId: updatedCheckIn.aceId,
                memberType: updatedCheckIn.memberType,
                name: updatedCheckIn.name,
                email: updatedCheckIn.email,
                branch: evolvexReg.branch || "",
                section: evolvexReg.section || "",
                registrationNumber: evolvexReg.registrationNumber || "",
                paymentMode: validation.paymentMode,
            },
            session: {
                sessionId: targetSession.sessionId,
                name: targetSession.name,
                date: targetSession.date,
            },
            attendance: {
                attendedSessions: updatedCheckIn.attendedSessions,
                totalSessions: updatedCheckIn.totalSessions,
                percentage: updatedCheckIn.attendancePercentage,
                eligible: updatedCheckIn.eligible,
            },
        };
    }

    const stats = await getEventAttendanceStats(event._id, event);

    return {
        success: true,
        code: "CHECKED_IN",
        message: "Non-ACM participant verified and checked in successfully.",
        method: checkInMethod,
        participant: {
            participantId: updatedCheckIn.participantId,
            aceId: updatedCheckIn.aceId,
            memberType: updatedCheckIn.memberType,
            name: updatedCheckIn.name,
            email: updatedCheckIn.email,
            branch: evolvexReg.branch || "",
            section: evolvexReg.section || "",
            registrationNumber: evolvexReg.registrationNumber || "",
            paymentMode: validation.paymentMode,
        },
        session: {
            sessionId: targetSession.sessionId,
            name: targetSession.name,
            date: targetSession.date,
            startTime: targetSession.startTime,
            endTime: targetSession.endTime,
        },
        attendance: {
            attendedSessions: updatedCheckIn.attendedSessions,
            totalSessions: updatedCheckIn.totalSessions,
            percentage: updatedCheckIn.attendancePercentage,
            eligible: updatedCheckIn.eligible,
        },
        stats,
    };
};
