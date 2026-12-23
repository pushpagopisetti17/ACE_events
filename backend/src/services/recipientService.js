import {
    parseCsvBuffer,
    rowsToObjects,
    isValidEmail,
    findColumnIndex,
    UNIFIED_HEADER_ALIASES,
    validateRequiredColumns,
    validateCheckInColumns,
} from "./csvService.js";

import { parseExcelBuffer } from "./excelService.js";

import { getParticipants } from "./googleSheetService.js";

import sheets from "../config/googleSheets.js";

import { extractGoogleId } from "../utils/eventHelpers.js";

import { getAllEvolvexRegistrations } from "../config/externalDbs.js";


// --------------------------------------------------
// Normalize field names
// --------------------------------------------------

const normalizeKey = (key = "") =>
    String(key)
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .toLowerCase()
        .replace(/[^a-z0-9]/g, " ")
        .replace(/\s+/g, " ")
        .trim();


// --------------------------------------------------
// Find a field using aliases
// --------------------------------------------------

const findField = (record, aliases) => {
    const entries = Object.entries(record);

    // Pass 1: Check for exact match first across all aliases
    for (const alias of aliases) {
        const normalizedAlias = normalizeKey(alias);

        const match = entries.find(([key]) => {
            const normalized = normalizeKey(key);
            return normalized === normalizedAlias;
        });

        if (match && match[1] !== undefined && match[1] !== null) {
            return String(match[1]).trim();
        }
    }

    // Pass 2: Fall back to prefix matching (e.g. "email (college id)")
    for (const alias of aliases) {
        const normalizedAlias = normalizeKey(alias);

        const match = entries.find(([key]) => {
            const normalized = normalizeKey(key);
            return normalized.startsWith(`${normalizedAlias} `);
        });

        if (match && match[1] !== undefined && match[1] !== null) {
            return String(match[1]).trim();
        }
    }

    return "";
};


// --------------------------------------------------
// Normalize people from any source
// --------------------------------------------------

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

export const normalizePeople = (records = []) => {

    const byEmailIndex = new Map();
    const byAceIdIndex = new Map();

    const people = [];

    for (const record of records) {

        const aceId = findField(
            record,
            UNIFIED_HEADER_ALIASES.aceId
        );

        const name = findField(
            record,
            UNIFIED_HEADER_ALIASES.name
        );

        const email = findField(
            record,
            UNIFIED_HEADER_ALIASES.email
        ).trim().toLowerCase();

        const branch = findField(
            record,
            UNIFIED_HEADER_ALIASES.branch
        );

        const emailStatus = findField(
            record,
            UNIFIED_HEADER_ALIASES.emailStatus
        );

        const normalizedAceId = normalizeAceIdValue(aceId);

        // ------------------------------------------
        // Ignore rows without a valid email
        // ------------------------------------------

        if (!email || !isValidEmail(email)) {
            continue;
        }

        // ------------------------------------------
        // Deduplicate & merge:
        //   1. ACM ID is the primary identity for ACM members.
        //   2. If same ACM ID reappears (even with different email),
        //      reuse the existing ACM entry (fill missing metadata only).
        //   3. If same email appeared earlier without an ACM ID and now
        //      provides one, upgrade that entry in place to "ace" so the
        //      same ACM member is never duplicated or left as "non-ace".
        // ------------------------------------------

        if (normalizedAceId && byAceIdIndex.has(normalizedAceId)) {
            const existing = people[byAceIdIndex.get(normalizedAceId)];
            if (name && (!existing.name || existing.name === existing.email.split("@")[0])) {
                existing.name = name;
            }
            if (branch && !existing.branch) {
                existing.branch = branch;
            }
            continue;
        }

        if (byEmailIndex.has(email)) {
            const idx = byEmailIndex.get(email);
            const existing = people[idx];
            if (normalizedAceId && existing.memberType !== "ace") {
                existing.participantId = normalizedAceId;
                existing.aceId = normalizedAceId;
                existing.memberType = "ace";
                byAceIdIndex.set(normalizedAceId, idx);
            }
            if (name && (!existing.name || existing.name === existing.email.split("@")[0])) {
                existing.name = name;
            }
            if (branch && !existing.branch) {
                existing.branch = branch;
            }
            continue;
        }

        const memberType = normalizedAceId ? "ace" : "non-ace";
        const participantId = normalizedAceId ? normalizedAceId : email;

        const idx = people.length;
        people.push({
            participantId,

            aceId: normalizedAceId || null,

            memberType,

            name: name || email.split("@")[0],

            email,

            branch,

            emailStatus,

            rowNumber: record.rowNumber,
        });

        byEmailIndex.set(email, idx);
        if (normalizedAceId) {
            byAceIdIndex.set(normalizedAceId, idx);
        }
    }

    return people;
};


// --------------------------------------------------
// Resolve Google Sheet
// --------------------------------------------------

export const resolveGoogleSheet = async (
    event,
    sourceConfig = {}
) => {

    const sheetUrl =
        sourceConfig.googleSheetUrl ||
        event.googleSheet?.url ||
        "";


    const sheetId =
        sourceConfig.sheetId ||
        extractGoogleId(sheetUrl) ||
        event.googleSheet?.sheetId ||
        "";


    if (!sheetId) {
        throw new Error(
            "A linked Google Sheet URL is required. Google Form responses are read from the linked response sheet."
        );
    }


    let sheetName =
        sourceConfig.sheetName ||
        event.googleSheet?.sheetName ||
        "";


    // If sheet name is not provided,
    // use the first sheet in the spreadsheet.

    if (!sheetName) {

        const spreadsheet =
            await sheets.spreadsheets.get({
                spreadsheetId: sheetId,
            });

        sheetName =
            spreadsheet.data.sheets[0]
                .properties.title;
    }


    return {
        sheetId,
        sheetName,
        sheetUrl,
    };
};


// --------------------------------------------------
// Get recipients
// --------------------------------------------------

export const getRecipients = async ({
    source,
    event,
    sourceConfig = {},
    file,
    forCheckIn = false,
}) => {

    const resolvedSource =
        source || "googleForm";

    // Handle checkIn participants source (deduplicated by ACM ID / registration ID / email)
    if (resolvedSource === "checkIn" || resolvedSource === "checkInParticipants" || resolvedSource === "checkin") {
        const CheckIn = (await import("../models/CheckIn.js")).default;
        const checkIns = await CheckIn.find({ eventId: event._id }).sort({ name: 1, createdAt: 1 });
        if (!checkIns.length) {
            throw new Error("Check-In participants are not initialized for this event.");
        }

        // Union-find grouping so any legacy duplicate (e.g. an ACM member stored once
        // as "ace" with ACM ID and once as "non-ace" with email) resolves to ONE unique entry,
        // always retaining the authoritative "ace" record when present.
        const n = checkIns.length;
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
            const doc = checkIns[i];
            const normAceId = normalizeAceIdValue(doc.aceId);
            const normPid = String(doc.participantId || "").trim();
            const normEmail = String(doc.email || "").trim().toLowerCase();

            if (normAceId) {
                link(`ace:${normAceId}`, i);
            } else if (doc.memberType === "ace" && normPid && !normPid.includes("@")) {
                link(`ace:${normPid.replace(/\s+/g, "").toUpperCase()}`, i);
            } else if (normPid && !normPid.includes("@")) {
                link(`reg:${normPid.replace(/\s+/g, "").toUpperCase()}`, i);
            }

            if (normEmail) {
                link(`email:${normEmail}`, i);
            }
        }

        const groups = new Map();
        for (let i = 0; i < n; i++) {
            const root = find(i);
            if (!groups.has(root)) groups.set(root, []);
            groups.get(root).push(checkIns[i]);
        }

        const uniqueDocs = [...groups.values()].map((group) => {
            // Prefer authoritative "ace" record with normalized aceId; otherwise pick earliest record
            const preferred =
                group.find((d) => d.memberType === "ace" && normalizeAceIdValue(d.aceId)) ||
                group.find((d) => d.memberType === "ace") ||
                group[0];
            return preferred;
        });

        uniqueDocs.sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));

        return uniqueDocs.map((doc, index) => ({
            participantId: doc.participantId || normalizeAceIdValue(doc.aceId) || doc.email,
            aceId: normalizeAceIdValue(doc.aceId) || null,
            memberType: doc.memberType,
            name: doc.name,
            email: doc.email,
            branch: "",
            emailStatus: "Pending",
            rowNumber: index + 2,
        }));
    }

    // Handle EvolveX Registration Database source (read-only, includes spot/offline registrations)
    if (resolvedSource === "evolvexDb" || resolvedSource === "evolvex" || resolvedSource === "database") {
        if (!process.env.EVENT_REGISTRATIONS_MONGO_URI) {
            throw new Error("EvolveX registration database is not configured.");
        }

        const rawRegs = await getAllEvolvexRegistrations();
        if (!rawRegs.length) {
            return [];
        }

        const INVALID_STATUS_RE = /^(invalid|cancelled|canceled|rejected|failed|pending|unpaid|refunded|expired|revoked|blocked|incomplete)$/i;
        const UTR_RE = /^\d{12}$/;

        const byAceId = new Map();
        const byRegNo = new Map();
        const byEmail = new Map();
        const participants = [];

        for (const reg of rawRegs) {
            const email = String(reg.email || "").trim().toLowerCase();
            if (!email || !isValidEmail(email)) continue;
            if (reg.declarationConfirmed === false) continue;

            const regStatus = String(reg.registrationStatus ?? reg.status ?? "").trim();
            const payStatus = String(reg.paymentStatus ?? "").trim();
            if ((regStatus && INVALID_STATUS_RE.test(regStatus)) || (payStatus && INVALID_STATUS_RE.test(payStatus))) {
                continue;
            }

            const isAcm = reg.isAcmMember === true;
            const normAceId = normalizeAceIdValue(reg.acmId);
            const regNo = String(reg.registrationNumber || "").trim().toUpperCase();

            if (isAcm) {
                if (!normAceId) continue;
                if (byAceId.has(normAceId) || byEmail.has(email)) continue;

                const idx = participants.length;
                participants.push({
                    participantId: normAceId,
                    aceId: normAceId,
                    memberType: "ace",
                    name: String(reg.name || "").trim() || email.split("@")[0],
                    email,
                    branch: String(reg.branch || "").trim(),
                    registrationNumber: regNo,
                    emailStatus: reg.emailStatus || "Pending",
                });
                byAceId.set(normAceId, idx);
                byEmail.set(email, idx);
            } else {
                if (reg.isAcmMember !== false) continue;
                const paymentMode = String(reg.paymentMode || "").trim();
                if (!["Online", "Offline"].includes(paymentMode)) continue;
                if (paymentMode === "Online") {
                    const utr = String(reg.utrId || "").trim();
                    if (utr && !UTR_RE.test(utr)) continue;
                }

                if ((regNo && byRegNo.has(regNo)) || byEmail.has(email)) continue;

                const idx = participants.length;
                participants.push({
                    participantId: email,
                    aceId: null,
                    memberType: "non-ace",
                    name: String(reg.name || "").trim() || email.split("@")[0],
                    email,
                    branch: String(reg.branch || "").trim(),
                    registrationNumber: regNo,
                    qrToken: reg.qrToken ? String(reg.qrToken).trim() : null,
                    emailStatus: reg.emailStatus || "Pending",
                });
                if (regNo) byRegNo.set(regNo, idx);
                byEmail.set(email, idx);
            }
        }

        return participants;
    }

    // Check-In participant files are validated with the lighter
    // Name+Email (ACE ID optional) rules instead of the strict
    // EBMS 5-column set used by marketing/automation. This flag is
    // opt-in and defaults to false, so every existing caller
    // (marketingService, automationController/automationService)
    // keeps its current EBMS-validated behavior unchanged.
    const validateColumns = forCheckIn
        ? validateCheckInColumns
        : validateRequiredColumns;


    // ==================================================
    // CSV
    // ==================================================

    if (resolvedSource === "csv") {

        if (!file?.buffer) {
            throw new Error(
                "CSV file is required."
            );
        }


        const rows =
            parseCsvBuffer(file.buffer);


        if (!rows.length) {
            throw new Error(
                "CSV file is empty."
            );
        }


        // ----------------------------------------------
        // Validate CSV structure (EBMS or Check-In rules)
        // ----------------------------------------------

        validateColumns(
            rows[0]
        );


        // ----------------------------------------------
        // Convert rows to objects
        // ----------------------------------------------

        const records =
            rowsToObjects(rows);


        // ----------------------------------------------
        // Normalize participants
        // ----------------------------------------------

        return normalizePeople(records);
    }


    // ==================================================
    // Excel
    // ==================================================

    if (resolvedSource === "excel") {

        if (!file?.buffer) {
            throw new Error(
                "Excel file is required."
            );
        }


        const rows =
            parseExcelBuffer(file.buffer);


        // ----------------------------------------------
        // Validate Excel structure (EBMS or Check-In rules)
        // ----------------------------------------------

        validateColumns(
            rows[0]
        );


        const records =
            rowsToObjects(rows);


        return normalizePeople(records);
    }


    // ==================================================
    // Google Sheet / Google Form
    // ==================================================

    const {
        sheetId,
        sheetName,
    } = await resolveGoogleSheet(
        event,
        {
            ...sourceConfig,

            googleSheetUrl:
                sourceConfig.googleSheetUrl ||
                event.preEvent?.sourceConfig
                    ?.googleSheetUrl ||
                event.googleSheet?.url,
        }
    );


    const participants =
        await getParticipants(
            sheetId,
            sheetName
        );


    return normalizePeople(
        participants
    );
};