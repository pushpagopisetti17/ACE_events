import "./EventCard.css";
import { useNavigate } from "react-router-dom";
import Button from "../../ui/Button/Button";
import { getLifecycleStatus } from "../../../utils/templates";


function EventCard({ event, onArchive, onDelete, isArchiving = false, isDeleting = false }) {
   
    const navigate = useNavigate();
    const lifecycle = event.lifecycleStatus || getLifecycleStatus(event.eventDate);

    return (

        <div className="event-card">

            <div>

                <h2>{event.eventName}</h2>

                <p>
                    📅 {new Date(event.eventDate).toLocaleDateString()}
                </p>

                <p>
                    📄 {event.registrationSource}
                </p>

                {(event.checkIn?.enabled || event.attendanceStats?.totalRegistered > 0) && (
                    <p style={{ fontSize: "0.88rem", color: "#374151", fontWeight: "500" }}>
                        👥 Registered: <strong>{event.attendanceStats?.totalRegistered ?? 0}</strong> · Attended:{" "}
                        <strong style={{ color: "#16a34a" }}>{event.attendanceStats?.totalAttended ?? 0}</strong> · Remaining:{" "}
                        <strong style={{ color: "#d97706" }}>{event.attendanceStats?.remaining ?? 0}</strong>
                    </p>
                )}

                <span className={`lifecycle ${lifecycle}`}>
                    {lifecycle}
                    {event.archived ? " · archived" : ""}
                </span>

            </div>

            <div className="event-card-actions">

                <Button
                    onClick={() => navigate(`/events/${event._id}`)}
                    disabled={isArchiving || isDeleting}
                >
                    Continue →
                </Button>

                <Button
                    variant="secondary"
                    onClick={() => onArchive?.(event)}
                    disabled={isArchiving || isDeleting}
                >
                    {isArchiving ? "Updating..." : event.archived ? "Restore" : "Archive"}
                </Button>

                <Button
                    variant="danger"
                    onClick={() => onDelete?.(event)}
                    disabled={isDeleting || isArchiving}
                >
                    {isDeleting ? "Deleting..." : "Delete"}
                </Button>

            </div>

        </div>

    );

}

export default EventCard;
