import { useState, useEffect, useRef, useCallback } from "react";
import { useParams } from "react-router-dom";
import { Html5Qrcode, Html5QrcodeScannerState } from "html5-qrcode";
import { toast } from "react-hot-toast";
import { FaQrcode, FaCamera, FaKeyboard, FaCheckCircle, FaExclamationTriangle, FaRedo, FaTimesCircle } from "react-icons/fa";
import Navbar from "../../components/layout/Navbar/Navbar";
import Button from "../../components/ui/Button/Button";
import Input from "../../components/ui/Input/Input";
import Loader from "../../components/ui/Loader/Loader";
import { scanCheckIn, manualCheckIn } from "../../services/checkInApi";
import { getEvents } from "../../services/eventApi";
import "./Scanner.css";


// Web Audio API Sound Synthesizer (Zero network or audio file dependencies)
const playScanSound = (type = "success") => {
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();

        if (type === "success") {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.connect(gain);
            gain.connect(ctx.destination);

            osc.type = "sine";
            osc.frequency.setValueAtTime(880, ctx.currentTime);
            osc.frequency.setValueAtTime(1320, ctx.currentTime + 0.08);

            gain.gain.setValueAtTime(0.3, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.2);

            osc.start(ctx.currentTime);
            osc.stop(ctx.currentTime + 0.2);

            if (navigator.vibrate) navigator.vibrate(120);
        } else if (type === "warning") {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.connect(gain);
            gain.connect(ctx.destination);

            osc.type = "triangle";
            osc.frequency.setValueAtTime(440, ctx.currentTime);
            osc.frequency.setValueAtTime(330, ctx.currentTime + 0.1);

            gain.gain.setValueAtTime(0.3, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.25);

            osc.start(ctx.currentTime);
            osc.stop(ctx.currentTime + 0.25);

            if (navigator.vibrate) navigator.vibrate([100, 60, 100]);
        } else {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.connect(gain);
            gain.connect(ctx.destination);

            osc.type = "sawtooth";
            osc.frequency.setValueAtTime(260, ctx.currentTime);
            osc.frequency.setValueAtTime(180, ctx.currentTime + 0.12);

            gain.gain.setValueAtTime(0.25, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.3);

            osc.start(ctx.currentTime);
            osc.stop(ctx.currentTime + 0.3);

            if (navigator.vibrate) navigator.vibrate([150]);
        }
    } catch (e) {}
};

const ERROR_MESSAGES = {
    SESSION_NOT_STARTED: "Check-in for this session has not started yet.",
    SESSION_ENDED: "Check-in for this session has ended.",
    EVENT_NOT_STARTED: "Event has not started yet.",
    INVALID_QR: "This QR code is invalid or not recognized.",
    CHECKIN_DISABLED: "Check-In is not enabled for this event.",
    NO_ACTIVE_SESSION: "There is currently no active check-in session.",
    SESSION_NOT_FOUND: "Session was not found for this event.",
    PARTICIPANT_NOT_FOUND: "Participant was not found for this event.",
    EVENT_NOT_FOUND: "Event was not found. Please select a valid event.",
    ALREADY_CHECKED_IN: "Already scanned for this session",
    INVALID_EVENT_ID: "Invalid Event ID provided.",
    ACM_ID_REQUIRED: "Please enter a valid ACM ID.",
    ACM_MEMBERSHIP_NOT_FOUND: "This ACM ID was not found in the ACM members database (ACE_REG).",
    EVOLVEX_REGISTRATION_NOT_FOUND: "This ACM ID is not registered for EvolveX.",
    ACM_AND_REGISTRATION_NOT_FOUND: "This ACM ID was not found in ACE_REG or EvolveX registrations.",
    EMAIL_REQUIRED: "Please enter the participant's registered Gmail address.",
    INVALID_EMAIL: "Please enter a valid email address.",
    WRONG_CATEGORY: "Participant category does not match this verification method.",
    WRONG_EVENT: "This participant or QR code does not belong to the selected event.",
    INVALID_REGISTRATION_STATUS: "This EvolveX registration is invalid or incomplete.",
    INVALID_PAYMENT_STATUS: "This EvolveX registration does not have a valid payment status.",
    EXTERNAL_DB_ERROR: "Unable to connect to external registration database. Please try again.",
};

const METHOD_LABELS = {
    qr: "QR Scan",
    acm_qr: "ACM Card QR",
    acm_id: "Manual ACM ID",
    manual: "Manual Verification",
};

const formatDateIST = (dateVal) => {
    if (!dateVal) return "";
    const d = new Date(dateVal);
    if (Number.isNaN(d.getTime())) return String(dateVal);
    return d.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" });
};

const getSessionStorageKey = (eventId) => `last_session_id_${eventId}`;

const timeToMinutesLocal = (time = "") => {
    const [h, m] = String(time).split(":").map(Number);
    if (Number.isNaN(h) || Number.isNaN(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
    return h * 60 + m;
};

const pickBestSessionId = (eventObj, preferredSessionId = "") => {
    const sessions = eventObj?.checkIn?.sessions || [];
    if (!sessions.length) return "";

    if (preferredSessionId && sessions.some((s) => s.sessionId === preferredSessionId)) {
        return preferredSessionId;
    }

    const savedSessionId = eventObj?._id
        ? localStorage.getItem(getSessionStorageKey(eventObj._id))
        : "";
    if (savedSessionId && sessions.some((s) => s.sessionId === savedSessionId)) {
        return savedSessionId;
    }

    // Prefer currently active session in Asia/Kolkata
    const now = new Date();
    const todayIST = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
    }).formatToParts(now);
    const curMin = Number(parts.find((p) => p.type === "hour")?.value) * 60 + Number(parts.find((p) => p.type === "minute")?.value);

    const activeMatches = sessions
        .filter((s) => {
            if (s.date !== todayIST) return false;
            const start = timeToMinutesLocal(s.startTime);
            const end = timeToMinutesLocal(s.endTime);
            return start !== null && end !== null && curMin >= start && curMin <= end;
        })
        .sort((a, b) => (timeToMinutesLocal(b.startTime) || 0) - (timeToMinutesLocal(a.startTime) || 0));

    if (activeMatches[0]) {
        return activeMatches[0].sessionId;
    }

    return sessions[0].sessionId || "";
};

function Scanner() {
    const { qrToken: routeQrToken } = useParams();

    const [mode, setMode] = useState("camera"); // 'camera' | 'manual'
    const [scanning, setScanning] = useState(false);
    const [startingScanner, setStartingScanner] = useState(false);
    const [processing, setProcessing] = useState(false);
    const [cameraError, setCameraError] = useState("");
    const [scanResult, setScanResult] = useState(null);
    const [lastScanType, setLastScanType] = useState(null); // 'success' | 'warning' | 'error'

    // Manual check-in states
    const [manualForm, setManualForm] = useState({
        eventId: localStorage.getItem("last_event_id") || "",
        participantId: "",
        sessionId: "",
    });

    // Optional event selection for admins
    const [eventsList, setEventsList] = useState([]);
    const [selectedEventObj, setSelectedEventObj] = useState(null);

    const html5QrCodeRef = useRef(null);
    const modeRef = useRef(mode);
    const activeEventIdRef = useRef(manualForm.eventId);
    const processingRef = useRef(false);
    const scanLockedRef = useRef(false);
    const startingRef = useRef(false);
    const scanningRef = useRef(false);
    const routeTokenHandledRef = useRef(null);
    const scannerRegionId = "qr-reader-region";

    useEffect(() => {
        modeRef.current = mode;
    }, [mode]);

    useEffect(() => {
        activeEventIdRef.current = manualForm.eventId;
    }, [manualForm.eventId]);

    let currentUser = null;
    try {
        currentUser = JSON.parse(localStorage.getItem("user") || "null");
    } catch {
        currentUser = null;
    }

    // Load available events dynamically from DB (preserving selected event & session across reloads/navigation)
    const loadEventsDynamic = useCallback(async () => {
        try {
            const data = await getEvents(1, 100, "all");
            const list = data?.events || [];
            setEventsList(list);

            if (list.length === 0) {
                setSelectedEventObj(null);
                return;
            }

            const preferredEventId = activeEventIdRef.current || localStorage.getItem("last_event_id") || "";
            const matched = list.find((ev) => ev._id === preferredEventId);
            const active = matched || list[0];
            setSelectedEventObj(active);

            const resolvedSessionId = pickBestSessionId(active);

            setManualForm((prev) => {
                const keepSession =
                    prev.eventId === active._id &&
                    prev.sessionId &&
                    (active.checkIn?.sessions || []).some((s) => s.sessionId === prev.sessionId);
                const nextSessionId = keepSession ? prev.sessionId : resolvedSessionId;
                if (active._id && nextSessionId) {
                    localStorage.setItem(getSessionStorageKey(active._id), nextSessionId);
                }
                return {
                    ...prev,
                    eventId: active._id,
                    sessionId: nextSessionId,
                };
            });
            activeEventIdRef.current = active._id;
            localStorage.setItem("last_event_id", active._id);
        } catch (err) {
            console.error("Failed to load events for scanner:", err);
        }
    }, []);

    useEffect(() => {
        loadEventsDynamic();
        const onFocus = () => loadEventsDynamic();
        window.addEventListener("focus", onFocus);
        return () => window.removeEventListener("focus", onFocus);
    }, [loadEventsDynamic]);

    const handleEventChange = (newEventId) => {
        const found = eventsList.find((ev) => ev._id === newEventId);
        setSelectedEventObj(found || null);
        const nextSessionId = pickBestSessionId(found);

        setManualForm((prev) => ({
            ...prev,
            eventId: newEventId,
            sessionId: nextSessionId,
        }));
        activeEventIdRef.current = newEventId;
        setScanResult(null);
        scanLockedRef.current = false;

        if (newEventId) {
            localStorage.setItem("last_event_id", newEventId);
            if (nextSessionId) {
                localStorage.setItem(getSessionStorageKey(newEventId), nextSessionId);
            }
        }
    };

    const getScannerState = () => {
        const instance = html5QrCodeRef.current;
        if (!instance) return Html5QrcodeScannerState.NOT_STARTED;
        try {
            return instance.getState();
        } catch {
            return instance.isScanning
                ? Html5QrcodeScannerState.SCANNING
                : Html5QrcodeScannerState.NOT_STARTED;
        }
    };

    const pauseScanner = useCallback(() => {
        const instance = html5QrCodeRef.current;
        if (!instance) return;
        try {
            const state = getScannerState();
            if (state === Html5QrcodeScannerState.SCANNING) {
                instance.pause(true);
            }
        } catch {
            // Ignore pause error if stream is stopping/transitioning
        }
    }, []);

    const handleScanToken = useCallback(async (rawToken) => {
        if (processingRef.current) return;
        const payload = String(rawToken || "").trim();
        if (!payload) {
            scanLockedRef.current = false;
            return;
        }

        try {
            processingRef.current = true;
            scanLockedRef.current = true;
            setProcessing(true);
            setScanResult(null);

            const activeEventId = activeEventIdRef.current || localStorage.getItem("last_event_id") || null;
            const res = await scanCheckIn(payload, activeEventId);

            if (res.success) {
                setScanResult({
                    type: "success",
                    title: "Check-In Successful",
                    message: res.message || "Participant checked in successfully.",
                    method: res.method || "qr",
                    participant: res.participant,
                    session: res.session,
                    attendance: res.attendance,
                });
                setLastScanType("success");
                playScanSound("success");
                toast.success("Check-In Successful!");
            }
        } catch (err) {
            const data = err.response?.data;
            const code = data?.code || "INVALID_QR";
            const userMsg = data?.message || ERROR_MESSAGES[code] || "Failed to process scan.";

            if (code === "ALREADY_CHECKED_IN") {
                setScanResult({
                    type: "warning",
                    title: "Already Checked In",
                    message: userMsg,
                    participant: data?.participant,
                    session: data?.session,
                    attendance: data?.attendance,
                });
                setLastScanType("warning");
                playScanSound("warning");
                toast.error(userMsg);
            } else {
                setScanResult({
                    type: "error",
                    title: "Check-In Failed",
                    message: userMsg,
                });
                setLastScanType("error");
                playScanSound("error");
                toast.error(userMsg);
            }
        } finally {
            processingRef.current = false;
            setProcessing(false);
        }
    }, []);

    // Handle token from URL if loaded as /checkin/scan/:qrToken (runs once per route token)
    useEffect(() => {
        if (routeQrToken && routeTokenHandledRef.current !== routeQrToken) {
            routeTokenHandledRef.current = routeQrToken;
            handleScanToken(routeQrToken);
        }
    }, [routeQrToken, handleScanToken]);

    // Camera Lifecycle — guarded by refs to prevent multiple camera instances & duplicate callbacks
    const startScanner = useCallback(async () => {
        if (startingRef.current) return;
        setCameraError("");
        setScanResult(null);
        scanLockedRef.current = false;

        try {
            const currentState = getScannerState();
            if (currentState === Html5QrcodeScannerState.SCANNING) {
                scanningRef.current = true;
                setScanning(true);
                return;
            }
            if (currentState === Html5QrcodeScannerState.PAUSED && html5QrCodeRef.current) {
                html5QrCodeRef.current.resume();
                scanningRef.current = true;
                setScanning(true);
                return;
            }

            startingRef.current = true;
            setStartingScanner(true);

            const element = document.getElementById(scannerRegionId);
            if (!element) {
                throw new Error(`HTML Element with id=${scannerRegionId} not found`);
            }

            if (!html5QrCodeRef.current) {
                html5QrCodeRef.current = new Html5Qrcode(scannerRegionId);
            }

            const config = {
                fps: 10,
                qrbox: { width: 260, height: 260 },
                videoConstraints: {
                    facingMode: "environment",
                    width: { ideal: 1280 },
                    height: { ideal: 720 },
                },
            };

            await html5QrCodeRef.current.start(
                { facingMode: "environment" },
                config,
                (decodedText) => {
                    if (scanLockedRef.current || processingRef.current || modeRef.current !== "camera") {
                        return;
                    }
                    // Lock synchronously before pausing & calling backend to eliminate duplicate callbacks
                    scanLockedRef.current = true;
                    pauseScanner();
                    handleScanToken(decodedText);
                },
                () => {
                    // Scanning in progress...
                }
            );

            scanningRef.current = true;
            setScanning(true);
        } catch (err) {
            console.error("Camera start error:", err);
            let message = "Camera access is unavailable. Use Manual Check-In instead.";

            if (err?.name === "NotAllowedError" || String(err).includes("Permission")) {
                message = "Camera permission was denied. Please grant permission or use Manual Check-In.";
            } else if (err?.name === "NotFoundError" || String(err).includes("NotFound")) {
                message = "No camera found on this device. Use Manual Check-In.";
            } else if (window.isSecureContext === false && window.location.hostname !== "localhost") {
                message = "Camera requires HTTPS in production. Use Manual Check-In.";
            }

            setCameraError(message);
            scanningRef.current = false;
            setScanning(false);
            toast.error(message);
        } finally {
            startingRef.current = false;
            setStartingScanner(false);
        }
    }, [handleScanToken, pauseScanner]);

    const stopScanner = useCallback(async () => {
        scanLockedRef.current = false;
        const instance = html5QrCodeRef.current;
        if (instance) {
            try {
                const state = getScannerState();
                if (state === Html5QrcodeScannerState.SCANNING || state === Html5QrcodeScannerState.PAUSED) {
                    await instance.stop();
                }
            } catch (err) {
                console.error("Camera stop error:", err);
            } finally {
                scanningRef.current = false;
                setScanning(false);
            }
        } else {
            scanningRef.current = false;
            setScanning(false);
        }
    }, []);

    const resumeScanner = useCallback(async () => {
        if (processingRef.current || startingRef.current) return;
        setScanResult(null);
        setCameraError("");
        scanLockedRef.current = false;

        // If user clicked Scan Next while on a non-camera tab, just reset result panel
        if (modeRef.current !== "camera") return;

        const instance = html5QrCodeRef.current;
        if (instance) {
            const state = getScannerState();
            if (state === Html5QrcodeScannerState.PAUSED) {
                try {
                    instance.resume();
                    scanningRef.current = true;
                    setScanning(true);
                    return;
                } catch {
                    // Fall through to full clean restart if resume throws
                }
            } else if (state === Html5QrcodeScannerState.SCANNING) {
                scanningRef.current = true;
                setScanning(true);
                return;
            }
        }

        // Restart cleanly if stopped or resume failed
        await stopScanner();
        await startScanner();
    }, [startScanner, stopScanner]);

    useEffect(() => {
        return () => {
            const instance = html5QrCodeRef.current;
            if (instance) {
                try {
                    const state = instance.getState();
                    if (state === Html5QrcodeScannerState.SCANNING || state === Html5QrcodeScannerState.PAUSED) {
                        instance.stop().catch(() => {});
                    }
                } catch {
                    if (instance.isScanning) {
                        instance.stop().catch(() => {});
                    }
                }
            }
        };
    }, []);

    // Manual Submit
    const handleManualSubmit = async (e) => {
        e.preventDefault();
        if (processing) return;

        const trimmedEventId = manualForm.eventId.trim();
        const trimmedParticipantId = manualForm.participantId.trim();
        const trimmedSessionId = manualForm.sessionId.trim();

        if (!trimmedEventId) {
            toast.error("Event is required. Please select or enter an Event.");
            return;
        }

        if (!trimmedParticipantId) {
            toast.error("Participant ID or Email is required.");
            return;
        }

        if (!trimmedSessionId) {
            toast.error("Session is required. Please select or enter a Session ID.");
            return;
        }

        try {
            setProcessing(true);
            setScanResult(null);

            localStorage.setItem("last_event_id", trimmedEventId);

            const res = await manualCheckIn({
                eventId: trimmedEventId,
                participantId: trimmedParticipantId,
                sessionId: trimmedSessionId,
            });

            if (res.success) {
                setScanResult({
                    type: "success",
                    title: "Manual Check-In Successful",
                    message: res.message || "Participant manually checked in successfully.",
                    method: res.method || "manual",
                    participant: res.participant,
                    session: res.session,
                    attendance: res.attendance,
                });
                setLastScanType("success");
                setManualForm((prev) => ({
                    ...prev,
                    participantId: "",
                }));
                playScanSound("success");
                toast.success(res.message || "Check-In Successful!");
            }
        } catch (err) {
            const data = err.response?.data;
            const code = data?.code || "ERROR";
            const userMsg = data?.message || (code && ERROR_MESSAGES[code]) || "Failed to process manual check-in.";

            if (code === "ALREADY_CHECKED_IN") {
                setScanResult({
                    type: "warning",
                    title: "Already Checked In",
                    message: userMsg,
                    participant: data?.participant,
                    session: data?.session,
                    attendance: data?.attendance,
                });
                setLastScanType("warning");
                toast.error(userMsg);
            } else {
                setScanResult({
                    type: "error",
                    title: "Manual Check-In Failed",
                    message: userMsg,
                });
                setLastScanType("error");
                toast.error(userMsg);
            }
        } finally {
            setProcessing(false);
        }
    };

    return (
        <>
            <Navbar />

            <div className="scanner-container">
                {/* Header Card */}
                <div className="scanner-header-card">
                    <div className="scanner-title-group">
                        <div className="scanner-icon-circle">
                            <FaQrcode />
                        </div>
                        <div>
                            <h1>ACM Attendance Scanner</h1>
                            <p>Scan participant QR codes or perform manual check-in for active sessions.</p>
                        </div>
                    </div>

                    <div className="mode-toggle">
                        <button
                            className={mode === "camera" ? "mode-btn active" : "mode-btn"}
                            onClick={() => {
                                setMode("camera");
                                setScanResult(null);
                            }}
                        >
                            <FaCamera /> Scan QR
                        </button>
                        <button
                            className={mode === "manual" ? "mode-btn active" : "mode-btn"}
                            onClick={() => {
                                stopScanner();
                                setMode("manual");
                                setScanResult(null);
                            }}
                        >
                            <FaKeyboard /> Manual Entry
                        </button>
                    </div>
                </div>

                {/* Main Content Area */}
                <div className="scanner-content-grid">
                    {/* Left/Scanner Box */}
                    <div className="scanner-panel">
                        <div className="camera-section" style={{ display: mode === "camera" ? "block" : "none" }}>
                            {eventsList.length > 0 && (
                                <div className="input-group" style={{ marginBottom: "12px" }}>
                                    <label style={{ fontSize: "0.85rem", fontWeight: "600", marginBottom: "4px", display: "block" }}>
                                        Active Event
                                    </label>
                                    <select
                                        value={manualForm.eventId}
                                        onChange={(e) => handleEventChange(e.target.value)}
                                        style={{ width: "100%", padding: "10px 12px", borderRadius: "8px", border: "1px solid #cbd5e1", background: "#ffffff", fontSize: "0.95rem" }}
                                    >
                                        {eventsList.map((ev) => (
                                            <option key={ev._id} value={ev._id}>
                                                {ev.eventName} ({formatDateIST(ev.eventDate)})
                                            </option>
                                        ))}
                                    </select>
                                </div>
                            )}
                            <div className="camera-viewport-wrap">
                                <div id={scannerRegionId} className="qr-viewport"></div>

                                {!scanning && !processing && (
                                    <div className="camera-overlay-placeholder">
                                        <FaCamera className="placeholder-icon" />
                                        <p>Camera is currently idle</p>
                                        <Button onClick={startScanner} disabled={startingScanner}>
                                            {startingScanner ? "Starting Camera..." : "Start Camera"}
                                        </Button>
                                    </div>
                                )}

                                {processing && (
                                    <div className="camera-overlay-processing">
                                        <Loader />
                                        <p>Processing check-in...</p>
                                    </div>
                                )}
                            </div>

                            {scanResult && mode === "camera" && (
                                <div className={`camera-quick-badge ${scanResult.type}`} style={{
                                    marginTop: "12px",
                                    padding: "12px 16px",
                                    borderRadius: "8px",
                                    display: "flex",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    fontWeight: "600",
                                    fontSize: "0.95rem",
                                    background: scanResult.type === "success" ? "#dcfce7" : scanResult.type === "warning" ? "#fef3c7" : "#fee2e2",
                                    color: scanResult.type === "success" ? "#166534" : scanResult.type === "warning" ? "#92400e" : "#991b1b",
                                    border: `1px solid ${scanResult.type === "success" ? "#bbf7d0" : scanResult.type === "warning" ? "#fde68a" : "#fecaca"}`
                                }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                        {scanResult.type === "success" ? <FaCheckCircle /> : scanResult.type === "warning" ? <FaExclamationTriangle /> : <FaTimesCircle />}
                                        <span>
                                            {scanResult.participant?.name ? `${scanResult.participant.name} (${scanResult.participant.participantId || "ID"}): ${scanResult.message}` : scanResult.message || scanResult.title}
                                        </span>
                                    </div>
                                    <Button variant="outline" size="sm" onClick={resumeScanner} style={{ padding: "4px 8px", fontSize: "0.8rem", marginLeft: "8px" }}>
                                        <FaRedo /> Next
                                    </Button>
                                </div>
                            )}

                            {cameraError && (
                                <div className="camera-error-banner">
                                    <FaExclamationTriangle />
                                    <span>{cameraError}</span>
                                </div>
                            )}

                            <div className="camera-controls">
                                {scanning ? (
                                    <Button variant="secondary" onClick={stopScanner}>
                                        Stop Camera
                                    </Button>
                                ) : (
                                    <Button onClick={startScanner} disabled={startingScanner}>
                                        {startingScanner ? "Starting Camera..." : "Start Camera"}
                                    </Button>
                                )}

                                <Button
                                    variant="secondary"
                                    onClick={() => {
                                        stopScanner();
                                        setMode("manual");
                                    }}
                                >
                                    Use Manual Entry
                                </Button>
                            </div>
                        </div>

                        <div className="manual-section" style={{ display: mode === "manual" ? "block" : "none" }}>
                            <form className="manual-form" onSubmit={handleManualSubmit}>
                                <h2>Manual Check-In</h2>
                                <p className="helper-text">
                                    Support both ACM members (Reg No) and non-ACM participants (Email).
                                </p>

                                {eventsList.length > 0 ? (
                                    <div className="input-group">
                                        <label>Select Event</label>
                                        <select
                                            value={manualForm.eventId}
                                            onChange={(e) => handleEventChange(e.target.value)}
                                        >
                                            {eventsList.map((ev) => (
                                                <option key={ev._id} value={ev._id}>
                                                    {ev.eventName} ({formatDateIST(ev.eventDate)})
                                                </option>
                                            ))}
                                        </select>
                                    </div>
                                ) : (
                                    <Input
                                        label="Event ID"
                                        placeholder="Paste Event ID (MongoDB ObjectId)"
                                        value={manualForm.eventId}
                                        onChange={(e) =>
                                            setManualForm((prev) => ({
                                                ...prev,
                                                eventId: e.target.value,
                                            }))
                                        }
                                        required
                                    />
                                )}

                                <Input
                                    label="Participant ID"
                                    placeholder="Enter Registration No or Email address"
                                    value={manualForm.participantId}
                                    onChange={(e) =>
                                        setManualForm({
                                            ...manualForm,
                                            participantId: e.target.value,
                                        })
                                    }
                                    required
                                />

                                {selectedEventObj?.checkIn?.sessions?.length > 0 ? (
                                    <div className="input-group">
                                        <label>Select Session</label>
                                        <select
                                            value={manualForm.sessionId}
                                            onChange={(e) => {
                                                const nextSessionId = e.target.value;
                                                setManualForm((prev) => ({
                                                    ...prev,
                                                    sessionId: nextSessionId,
                                                }));
                                                if (manualForm.eventId && nextSessionId) {
                                                    localStorage.setItem(getSessionStorageKey(manualForm.eventId), nextSessionId);
                                                }
                                            }}
                                        >
                                            {selectedEventObj.checkIn.sessions.map((s) => (
                                                <option key={s.sessionId} value={s.sessionId}>
                                                    {s.name} ({s.date} {s.startTime}-{s.endTime})
                                                </option>
                                            ))}
                                        </select>
                                    </div>
                                ) : (
                                    <Input
                                        label="Session ID"
                                        placeholder="Enter Session ID (e.g. session-1)"
                                        value={manualForm.sessionId}
                                        onChange={(e) =>
                                            setManualForm({
                                                ...manualForm,
                                                sessionId: e.target.value,
                                            })
                                        }
                                        required
                                    />
                                )}

                                <Button type="submit" disabled={processing}>
                                    {processing ? "Checking In..." : "Submit Manual Check-In"}
                                </Button>
                            </form>
                        </div>
                    </div>

                    {/* Right/Result Box */}
                    <div className="result-panel">
                        <h2>Attendance Status</h2>

                        {scanResult ? (
                            <div className={`scan-result-card ${scanResult.type}`}>
                                <div className="result-header">
                                    {scanResult.type === "success" && <FaCheckCircle className="status-icon success" />}
                                    {scanResult.type === "warning" && <FaExclamationTriangle className="status-icon warning" />}
                                    {scanResult.type === "error" && <FaTimesCircle className="status-icon error" />}

                                    <div>
                                        <h3>{scanResult.title}</h3>
                                        <p className="result-msg">{scanResult.message}</p>
                                    </div>
                                </div>

                                {scanResult.participant && (
                                    <div className="participant-info-block">
                                        <div className="info-item">
                                            <span>Participant Name</span>
                                            <strong>{scanResult.participant.name}</strong>
                                        </div>

                                        <div className="info-item">
                                            <span>Member Type</span>
                                            <span className={`member-tag ${scanResult.participant.memberType}`}>
                                                {scanResult.participant.memberType === "ace" ? "ACM Member" : "Non-Member"}
                                            </span>
                                        </div>

                                        <div className="info-item">
                                            <span>Reg No / ID</span>
                                            <strong>{scanResult.participant.participantId || scanResult.participant.registrationNumber || "N/A"}</strong>
                                        </div>

                                        <div className="info-item">
                                            <span>Email</span>
                                            <strong>{scanResult.participant.email}</strong>
                                        </div>

                                        {scanResult.participant.branch && (
                                            <div className="info-item">
                                                <span>Branch</span>
                                                <strong>
                                                    {scanResult.participant.branch}
                                                    {scanResult.participant.section ? ` (${scanResult.participant.section})` : ""}
                                                </strong>
                                            </div>
                                        )}

                                        {scanResult.participant.registrationNumber && (
                                            <div className="info-item">
                                                <span>College Reg No</span>
                                                <strong>{scanResult.participant.registrationNumber}</strong>
                                            </div>
                                        )}

                                        {scanResult.participant.paymentMode && (
                                            <div className="info-item">
                                                <span>Payment Mode</span>
                                                <strong>{scanResult.participant.paymentMode}</strong>
                                            </div>
                                        )}

                                        {scanResult.method && (
                                            <div className="info-item">
                                                <span>Verification Method</span>
                                                <strong>{METHOD_LABELS[scanResult.method] || scanResult.method}</strong>
                                            </div>
                                        )}
                                    </div>
                                )}

                                {scanResult.session && (
                                    <div className="session-info-block">
                                        <h4>Session Details</h4>
                                        <div className="info-item">
                                            <span>Session Name</span>
                                            <strong>{scanResult.session.name}</strong>
                                        </div>
                                        <div className="info-item">
                                            <span>Date & Time</span>
                                            <strong>
                                                {scanResult.session.date}{" "}
                                                {scanResult.session.startTime
                                                    ? `(${scanResult.session.startTime} - ${scanResult.session.endTime})`
                                                    : ""}
                                            </strong>
                                        </div>
                                    </div>
                                )}

                                {scanResult.attendance && (
                                    <div className="attendance-summary-block">
                                        <h4>Attendance Progress</h4>
                                        <div className="progress-grid">
                                            <div className="progress-box">
                                                <span>Attended</span>
                                                <strong>
                                                    {scanResult.attendance.attendedSessions} / {scanResult.attendance.totalSessions}
                                                </strong>
                                            </div>
                                            <div className="progress-box">
                                                <span>Percentage</span>
                                                <strong>{scanResult.attendance.percentage}%</strong>
                                            </div>
                                            <div className="progress-box">
                                                <span>Eligibility</span>
                                                <strong className={scanResult.attendance.eligible ? "eligible" : "not-eligible"}>
                                                    {scanResult.attendance.eligible ? "Eligible" : "Not Eligible"}
                                                </strong>
                                            </div>
                                        </div>
                                    </div>
                                )}

                                <div className="result-actions">
                                    <Button onClick={resumeScanner} disabled={processing || startingScanner}>
                                        <FaRedo /> Scan Next
                                    </Button>
                                </div>
                            </div>
                        ) : (
                            <div className="empty-result-state">
                                <FaQrcode className="empty-icon" />
                                <p>Ready to scan QR codes or submit manual attendance records.</p>
                                <span className="helper-hint">Position the QR code within the camera frame.</span>
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </>
    );
}

export default Scanner;
