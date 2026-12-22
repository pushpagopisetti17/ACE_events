import express from "express";

import {
    initializeCheckIn,
    getEventCheckIns,
    getEventCheckInStats,
    getParticipantQr,
    scanCheckIn,
    manualCheckIn,
    searchAcmMember,
    verifyAcmCheckIn,
    searchNonAcmMember,
    verifyNonAcmCheckIn,
} from "../controllers/checkInController.js";

import dataUpload from "../middleware/dataUploadMiddleware.js";

import {
    protect
} from "../middleware/authMiddleware.js";

import {
    adminOnly,
    scannerAccess
} from "../middleware/roleMiddleware.js";

const router = express.Router();


// ============================================
// ADMIN + SCANNER (Static routes MUST be declared BEFORE /:eventId
// so Express never routes "/acm-search" or "/evolvex-non-acm-search"
// into getEventCheckIns and trigger Cast to ObjectId errors.)
// ============================================

router.post(
    "/scan",
    protect,
    scannerAccess,
    scanCheckIn
);

router.post(
    "/manual",
    protect,
    scannerAccess,
    manualCheckIn
);

router.get(
    "/acm-search",
    protect,
    scannerAccess,
    searchAcmMember
);

router.post(
    "/verify-acm",
    protect,
    scannerAccess,
    verifyAcmCheckIn
);

router.get(
    "/evolvex-non-acm-search",
    protect,
    scannerAccess,
    searchNonAcmMember
);

router.post(
    "/verify-evolvex-non-acm",
    protect,
    scannerAccess,
    verifyNonAcmCheckIn
);

router.get(
    "/:eventId/stats",
    protect,
    scannerAccess,
    getEventCheckInStats
);


// ============================================
// ADMIN ONLY
// ============================================

router.post(
    "/:eventId/initialize",
    protect,
    adminOnly,
    dataUpload.single("file"),
    initializeCheckIn
);

router.get(
    "/:eventId/qr/:participantId",
    protect,
    adminOnly,
    getParticipantQr
);

router.get(
    "/:eventId",
    protect,
    adminOnly,
    getEventCheckIns
);


export default router;