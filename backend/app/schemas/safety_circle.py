from typing import Optional, Dict, Any
from pydantic import BaseModel, field_validator

from app.schemas.emergency import (
    EmergencyContactCreate,
    EmergencyContactUpdate,
    EmergencyContactResponse,
)

# The Safety Circle IS emergency_contacts (see app/repositories/emergency_contact_repository.py) —
# these are the same shape under a name that matches the new /safety-circle API surface, not a
# duplicate table. No `email` field: this app sends FCM push + a stubbed SMS channel only.


class TrustedContactCreate(EmergencyContactCreate):
    pass


class TrustedContactUpdate(EmergencyContactUpdate):
    pass


class TrustedContactResponse(EmergencyContactResponse):
    pass


class NotificationPreferenceUpdate(BaseModel):
    enabled: bool


class NotificationPreferenceResponse(BaseModel):
    id: str
    user_id: str
    contact_id: str
    event_type: str
    enabled: bool
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


# Allow-list of Safety Circle event types: the frontend SafetyEventType union
# (frontend/src/types/safetyCircle.ts) plus the extra types used by the backend
# (emergency router) and the notification-preference UI.
ALLOWED_SAFETY_EVENT_TYPES = frozenset({
    "SAFETY_MODE_STARTED", "SAFETY_MODE_STOPPED",
    "JOURNEY_STARTED", "JOURNEY_COMPLETED",
    "JOURNEY_ESCALATED", "JOURNEY_NO_CONTACT", "JOURNEY_OVERDUE",
    "LIVE_LOCATION_STARTED", "LIVE_LOCATION_STOPPED",
    "LIVE_SHARING_STARTED", "LIVE_SHARING_STOPPED",
    "ROUTE_DEVIATION", "HIGH_RISK_DETECTED", "THREAT_DETECTED",
    "SOS_ACTIVATED", "SOS_CANCELLED", "SOS_ESCALATED",
    "INCIDENT_CREATED", "INCIDENT_RESOLVED",
    "EVIDENCE_CAPTURED", "EVIDENCE_UPLOADED",
    "ARRIVED_SAFE", "CHECK_IN", "GEOFENCE_BREACH",
})


def validate_safety_event_type(value: str) -> str:
    if value not in ALLOWED_SAFETY_EVENT_TYPES:
        raise ValueError(f"Unknown event_type '{value[:40]}'")
    return value


class SafetyEventCreate(BaseModel):
    client_event_id: Optional[str] = None
    event_type: str

    @field_validator("event_type")
    @classmethod
    def _check_event_type(cls, v: str) -> str:
        return validate_safety_event_type(v)

    incident_id: Optional[str] = None
    severity: Optional[str] = "INFO"
    metadata: Optional[Dict[str, Any]] = None


class SafetyEventResponse(BaseModel):
    id: str
    client_event_id: Optional[str] = None
    user_id: str
    incident_id: Optional[str] = None
    event_type: str
    severity: str = "INFO"
    status: str = "PENDING"
    metadata: Optional[Dict[str, Any]] = None
    created_at: Optional[str] = None
    processed_at: Optional[str] = None


class LiveLocationSessionResponse(BaseModel):
    id: str
    user_id: str
    incident_id: Optional[str] = None
    started_at: Optional[str] = None
    expires_at: Optional[str] = None
    status: str = "ACTIVE"
    share_token: str
    created_at: Optional[str] = None
