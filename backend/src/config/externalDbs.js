import mongoose from "mongoose";

let acmMembersConnPromise = null;
let eventRegistrationsConnPromise = null;

/**
 * Lazy secondary connection to the ACM members database (ACE_REG).
 * Strictly isolated from the primary MONGO_URI connection.
 * Read-only usage enforced by application code.
 */
export const getAcmMembersConnection = async () => {
    const uri = process.env.ACM_MEMBERS_DB_URI;
    if (!uri) {
        throw new Error("ACM_MEMBERS_DB_URI is not configured in environment.");
    }

    if (!acmMembersConnPromise) {
        acmMembersConnPromise = mongoose
            .createConnection(uri, {
                serverSelectionTimeoutMS: 10000,
            })
            .asPromise()
            .then((conn) => {
                console.log(`[ExternalDB] Connected to ACM Members DB (${conn.db.databaseName})`);
                return conn;
            })
            .catch((err) => {
                acmMembersConnPromise = null;
                console.error("[ExternalDB] ACM Members DB connection failed:", err.message);
                throw err;
            });
    }

    return acmMembersConnPromise;
};

/**
 * Lazy secondary connection to the external EvolveX registrations database.
 * Strictly isolated from the primary MONGO_URI connection.
 * Read-only usage enforced by application code.
 */
export const getEventRegistrationsConnection = async () => {
    const uri = process.env.EVENT_REGISTRATIONS_MONGO_URI;
    if (!uri) {
        throw new Error("EVENT_REGISTRATIONS_MONGO_URI is not configured in environment.");
    }

    if (!eventRegistrationsConnPromise) {
        eventRegistrationsConnPromise = mongoose
            .createConnection(uri, {
                serverSelectionTimeoutMS: 10000,
            })
            .asPromise()
            .then((conn) => {
                console.log(`[ExternalDB] Connected to Event Registrations DB (${conn.db.databaseName})`);
                return conn;
            })
            .catch((err) => {
                eventRegistrationsConnPromise = null;
                console.error("[ExternalDB] Event Registrations DB connection failed:", err.message);
                throw err;
            });
    }

    return eventRegistrationsConnPromise;
};

/**
 * Convenience helper to escape special regex characters for exact case-insensitive ID lookups.
 */
export const escapeRegex = (str = "") =>
    String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Read-only lookup for an ACM/ACE member ID across all three ACE_REG collections:
 *   1. registrations  (field: aceId)
 *   2. batch_2025     (fields: aceId, originalAceId)
 *   3. students       (field: acm_id)
 */
export const findAcmMemberInAceReg = async (rawAcmId) => {
    const normalizedId = String(rawAcmId || "").trim().replace(/\s+/g, "").toUpperCase();
    if (!normalizedId) return null;

    const conn = await getAcmMembersConnection();
    const db = conn.db;
    const exactRegex = new RegExp(`^${escapeRegex(normalizedId)}$`, "i");

    // 1. Check registrations (aceId or acmId)
    const regDoc = await db.collection("registrations").findOne({
        $or: [{ aceId: exactRegex }, { acmId: exactRegex }],
    });
    if (regDoc) {
        return {
            sourceCollection: "registrations",
            acmId: String(regDoc.aceId || regDoc.acmId || normalizedId).trim().replace(/\s+/g, "").toUpperCase(),
            name: regDoc.name || "",
            email: regDoc.email ? String(regDoc.email).trim().toLowerCase() : null,
            phone: regDoc.phone || "",
            branch: regDoc.branch || "",
            year: regDoc.year || "",
            registrationType: regDoc.registrationType || "",
            payment: regDoc.payment || "",
        };
    }

    // 2. Check batch_2025 (aceId, originalAceId, or acmId)
    const batchDoc = await db.collection("batch_2025").findOne({
        $or: [{ aceId: exactRegex }, { originalAceId: exactRegex }, { acmId: exactRegex }],
    });
    if (batchDoc) {
        return {
            sourceCollection: "batch_2025",
            acmId: String(batchDoc.aceId || batchDoc.originalAceId || batchDoc.acmId || normalizedId).trim().replace(/\s+/g, "").toUpperCase(),
            name: batchDoc.name || "",
            email: batchDoc.email ? String(batchDoc.email).trim().toLowerCase() : null,
            phone: batchDoc.phone || "",
            branch: batchDoc.branch || "",
            year: batchDoc.year || "",
            registrationType: batchDoc.registrationType || "",
            batch: batchDoc.batch || "",
            validUntil: batchDoc.validUntil || null,
        };
    }

    // 3. Check students (acm_id or acmId)
    const studentDoc = await db.collection("students").findOne({
        $or: [{ acm_id: exactRegex }, { acmId: exactRegex }],
    });
    if (studentDoc) {
        return {
            sourceCollection: "students",
            acmId: String(studentDoc.acm_id || studentDoc.acmId || normalizedId).trim().replace(/\s+/g, "").toUpperCase(),
            name: studentDoc.name || "",
            email: studentDoc.email ? String(studentDoc.email).trim().toLowerCase() : null,
            phone: studentDoc.phone || "",
            branch: studentDoc.branch || "",
            year: studentDoc.year || "",
        };
    }

    return null;
};

/**
 * Read-only lookup in ACE_REG.students by verification token
 * (used only when an ACM domain QR URL encodes the student card token).
 */
export const findAcmMemberByStudentToken = async (rawToken) => {
    const cleanToken = String(rawToken || "").trim();
    if (!cleanToken) return null;

    const conn = await getAcmMembersConnection();
    const db = conn.db;
    const studentDoc = await db.collection("students").findOne({ token: cleanToken });
    if (!studentDoc || !studentDoc.acm_id) return null;

    return {
        sourceCollection: "students",
        acmId: String(studentDoc.acm_id).trim().toUpperCase(),
        name: studentDoc.name || "",
        email: null,
        phone: studentDoc.phone || "",
        branch: studentDoc.branch || "",
        year: studentDoc.year || "",
    };
};

/**
 * Collection name in the external EvolveX registrations DB.
 * Note: intentionally matches the live collection spelling `evovlex_real_registrations`.
 */
export const EVOLVEX_COLLECTION_NAME = "evovlex_real_registrations";

/**
 * Read-only lookup for an EvolveX registration by ACM ID.
 */
export const findEvolvexRegistrationByAcmId = async (rawAcmId) => {
    const normalizedId = String(rawAcmId || "").trim().replace(/\s+/g, "").toUpperCase();
    if (!normalizedId) return null;

    const conn = await getEventRegistrationsConnection();
    const db = conn.db;
    const exactRegex = new RegExp(`^${escapeRegex(normalizedId)}$`, "i");

    return db.collection(EVOLVEX_COLLECTION_NAME).findOne({
        acmId: exactRegex,
    });
};

/**
 * Read-only lookup for an EvolveX registration by QR token.
 */
export const findEvolvexRegistrationByQrToken = async (rawToken) => {
    const cleanToken = String(rawToken || "").trim();
    if (!cleanToken) return null;

    const conn = await getEventRegistrationsConnection();
    const db = conn.db;
    const exactRegex = new RegExp(`^${escapeRegex(cleanToken)}$`, "i");

    return db.collection(EVOLVEX_COLLECTION_NAME).findOne({
        $or: [
            { qrToken: cleanToken },
            { qrToken: exactRegex },
        ],
    });
};

/**
 * Read-only lookup for an EvolveX registration by registered email address
 * (used for Non-ACM manual Gmail fallback).
 */
export const findEvolvexRegistrationByEmail = async (rawEmail) => {
    const normalizedEmail = String(rawEmail || "").trim().toLowerCase();
    if (!normalizedEmail) return null;

    const conn = await getEventRegistrationsConnection();
    const db = conn.db;
    const exactRegex = new RegExp(`^${escapeRegex(normalizedEmail)}$`, "i");

    return db.collection(EVOLVEX_COLLECTION_NAME).findOne({
        $or: [
            { email: normalizedEmail },
            { email: exactRegex },
        ],
    });
};

/**
 * Read-only batched lookup returning Map<normalizedEmail, normalizedAcmId>
 * for all ACM members in evovlex_real_registrations. Used during EvolveX
 * Excel initialization so even sheets missing an ACM ID column still resolve
 * ACM members to their authoritative ACM ID and never duplicate them as non-ace.
 */
export const getEvolvexAcmIdByEmailMap = async () => {
    const conn = await getEventRegistrationsConnection();
    const db = conn.db;
    const docs = await db
        .collection(EVOLVEX_COLLECTION_NAME)
        .find(
            { isAcmMember: true },
            { projection: { email: 1, acmId: 1, isAcmMember: 1 } }
        )
        .toArray();

    const map = new Map();
    for (const d of docs) {
        const email = String(d.email || "").trim().toLowerCase();
        const acmId = String(d.acmId || "").trim().replace(/\s+/g, "").toUpperCase();
        if (email && acmId) {
            map.set(email, acmId);
        }
    }
    return map;
};

/**
 * Read-only fetch of all registrations from evovlex_real_registrations
 * (used when initializing/syncing EvolveX participants directly from the database).
 */
export const getAllEvolvexRegistrations = async () => {
    const conn = await getEventRegistrationsConnection();
    const db = conn.db;
    return db
        .collection(EVOLVEX_COLLECTION_NAME)
        .find({})
        .sort({ registeredAt: 1, createdAt: 1 })
        .toArray();
};
