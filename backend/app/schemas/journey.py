"""Safe Journey API schemas (see docs/superpowers/specs/2026-10-09-safe-journey-design.md)."""
from datetime import datetime
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, Field

ID_PATTERN = r"^[A-Za-z0-9_-]{8,128}$"

JOURNEY_EVENT_TYPES = frozenset({
    # Existing monitored events
    "JOURNEY_OFF_ROUTE_DETECTED", "JOURNEY_MOVING_AWAY", "JOURNEY_STATIONARY",
    "JOURNEY_CHECKIN_PROMPTED", "JOURNEY_CHECKIN_OK", "JOURNEY_SNOOZED", "JOURNEY_GPS_LOST",
    "JOURNEY_BATTERY_LOW", "JOURNEY_ETA_OVERDUE", "JOURNEY_VOICE_DISTRESS", "JOURNEY_REROUTED",
    # Journey lifecycle & status
    "JOURNEY_STARTED", "journey_started",
    "JOURNEY_ENDED", "journey_ended",
    "JOURNEY_STATUS_CHANGED", "journey_status_changed",
    # Live location tracking events
    "LOCATION_UPDATE_RECEIVED", "location_update_received",
    "LOCATION_UPDATE_SAVED", "location_update_saved",
    "LOCATION_UPDATE_FAILED", "location_update_failed",
    # Voice recognition events
    "VOICE_RECOGNITION_STARTED", "voice_recognition_started", "JOURNEY_VOICE_RECOGNITION_STARTED",
    "VOICE_RECOGNITION_FAILED", "voice_recognition_failed", "JOURNEY_VOICE_RECOGNITION_FAILED",
    "VOICE_KEYWORD_DETECTED", "voice_keyword_detected", "JOURNEY_VOICE_KEYWORD_DETECTED",
    # SOS countdown & dispatch events
    "SOS_COUNTDOWN_STARTED", "sos_countdown_started", "JOURNEY_SOS_COUNTDOWN_STARTED",
    "SOS_COUNTDOWN_CANCELLED", "sos_countdown_cancelled", "JOURNEY_SOS_COUNTDOWN_CANCELLED",
    "SOS_TRIGGERED", "sos_triggered", "JOURNEY_SOS_TRIGGERED",
    "SOS_DELIVERY_SUCCEEDED", "sos_delivery_succeeded",
    "SOS_DELIVERY_FAILED", "sos_delivery_failed",
    "EMERGENCY_CONTACT_NOTIFIED", "emergency_contact_notified",
    "EMERGENCY_CONTACT_NOTIFICATION_FAILED", "emergency_contact_notification_failed",
    "BACKEND_REQUEST_FAILED", "backend_request_failed",
})
SEVERITIES = ("INFO", "LOW", "MEDIUM", "HIGH", "CRITICAL")
END_STATUSES = ("ARRIVED", "CANCELLED", "SOS")


class LatLng(BaseModel):
    lat: float = Field(..., ge=-90, le=90)
    lng: float = Field(..., ge=-180, le=180)


class Destination(LatLng):
    name: Optional[str] = Field(None, max_length=200)


class JourneyCreate(BaseModel):
    id: Optional[str] = Field(None, pattern=ID_PATTERN)
    destination: Destination
    origin: LatLng
    route: List[List[float]] = Field(default_factory=list, max_length=20000)
    planned_eta_at: datetime
    notify_contact_ids: List[str] = Field(default_factory=list, max_length=50)
    thresholds: Optional[Dict[str, Any]] = None


class JourneyPing(BaseModel):
    lat: float = Field(..., ge=-90, le=90)
    lng: float = Field(..., ge=-180, le=180)
    accuracy: Optional[float] = Field(None, ge=0, le=100000)
    speed: Optional[float] = Field(None, ge=0, le=500)
    battery: Optional[float] = Field(None, ge=0, le=100, description="Percent 0-100")
    ts: Optional[datetime] = None


class JourneyEventCreate(BaseModel):
    type: str
    severity: Optional[str] = "INFO"
    data: Optional[Dict[str, Any]] = None
    occurred_at: Optional[datetime] = None
    client_event_id: Optional[str] = Field(None, max_length=128)


class JourneyEscalate(BaseModel):
    stage: int = Field(..., ge=2, le=3)
    reason: str = Field(..., min_length=1, max_length=300)
    lat: Optional[float] = Field(None, ge=-90, le=90)
    lng: Optional[float] = Field(None, ge=-180, le=180)
    # Incident id the app uses for the photos it captures during this escalation.
    incident_id: Optional[str] = Field(None, min_length=1, max_length=128)


class JourneyEnd(BaseModel):
    status: str
    lat: Optional[float] = Field(None, ge=-90, le=90)
    lng: Optional[float] = Field(None, ge=-180, le=180)
    incident_id: Optional[str] = Field(None, max_length=128)
