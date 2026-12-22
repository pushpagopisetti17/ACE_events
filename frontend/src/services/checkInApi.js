import api from "./api";

const formDataConfig = { headers: { "Content-Type": undefined } };

/**
 * Configure Check-In settings for an event (Admin only).
 */
export const configureCheckIn = async (eventId, checkInData) => {
    const response = await api.put(`/events/${eventId}/checkin`, checkInData);
    return response.data;
};

/**
 * Initialize Check-In records for all participants (Admin only).
 * Accepts FormData (for CSV/Excel upload) or JSON (for Google Sheet source).
 */
export const initializeCheckIn = async (eventId, data) => {
    const isFormData = data instanceof FormData;
    const response = await api.post(
        `/checkin/${eventId}/initialize`,
        data,
        isFormData ? formDataConfig : undefined
    );
    return response.data;
};

/**
 * Get all Check-In records for an event (Admin only).
 */
export const getEventCheckIns = async (eventId) => {
    const response = await api.get(`/checkin/${eventId}`);
    return response.data;
};

/**
 * Get aggregate attendance counts for an event (Admin + Scanner).
 */
export const getEventCheckInStats = async (eventId) => {
    const response = await api.get(`/checkin/${eventId}/stats`);
    return response.data;
};

/**
 * Get a participant's QR code image blob (Admin only).
 * Uses universal participantId (ACE ID or Email).
 */
export const getParticipantQr = async (eventId, participantId) => {
    const response = await api.get(
        `/checkin/${eventId}/qr/${encodeURIComponent(participantId)}`,
        {
            responseType: "blob",
        }
    );
    return response.data;
};

/**
 * Process a QR scanner token (Admin + Scanner).
 * Optional eventId strictly scopes lookup and enables external EvolveX QR verification.
 */
export const scanCheckIn = async (qrToken, eventId = null) => {
    const payload = { qrToken };
    if (eventId) {
        payload.eventId = eventId;
    }
    const response = await api.post("/checkin/scan", payload);
    return response.data;
};

/**
 * Manual participant Check-In fallback (Admin + Scanner).
 * Universal identifier: participantId (ACE ID or Email).
 */
export const manualCheckIn = async ({ eventId, participantId, sessionId }) => {
    const response = await api.post("/checkin/manual", {
        eventId,
        participantId: String(participantId).trim(),
        sessionId,
    });
    return response.data;
};

/**
 * Search & verify an ACM participant against BOTH ACE_REG and EvolveX DB (Admin + Scanner).
 */
export const searchAcmMember = async ({ eventId, acmId, sessionId = null }) => {
    const params = {
        eventId,
        acmId: String(acmId).trim(),
    };
    if (sessionId) params.sessionId = sessionId;
    const response = await api.get("/checkin/acm-search", { params });
    return response.data;
};

/**
 * Verify & mark attendance for an ACM participant (Admin + Scanner).
 */
export const verifyAcmCheckIn = async ({ eventId, acmId, sessionId = null }) => {
    const payload = {
        eventId,
        acmId: String(acmId).trim(),
    };
    if (sessionId) payload.sessionId = sessionId;
    const response = await api.post("/checkin/verify-acm", payload);
    return response.data;
};

/**
 * Search & verify a Non-ACM EvolveX participant by registered Gmail address (Admin + Scanner).
 */
export const searchNonAcmMember = async ({ eventId, email, sessionId = null }) => {
    const params = {
        eventId,
        email: String(email).trim().toLowerCase(),
    };
    if (sessionId) params.sessionId = sessionId;
    const response = await api.get("/checkin/evolvex-non-acm-search", { params });
    return response.data;
};

/**
 * Verify & mark attendance for a Non-ACM EvolveX participant via manual Gmail fallback (Admin + Scanner).
 */
export const verifyNonAcmCheckIn = async ({ eventId, email, sessionId = null }) => {
    const payload = {
        eventId,
        email: String(email).trim().toLowerCase(),
    };
    if (sessionId) payload.sessionId = sessionId;
    const response = await api.post("/checkin/verify-evolvex-non-acm", payload);
    return response.data;
};
