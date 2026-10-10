from pydantic import BaseModel, Field, field_validator
from typing import Optional, Any, Dict, List

CONTACT_GROUPS = ("FAMILY", "FRIENDS", "COLLEAGUES", "OTHER")
MAX_PERSONAL_CONTACTS = 10
_FAMILY_RELATIONS = {"MOTHER", "FATHER", "BROTHER", "SISTER", "HUSBAND", "WIFE", "GUARDIAN", "FAMILY", "PARENT", "SPOUSE"}


def group_for_relationship(relationship: Optional[str]) -> str:
    rel = (relationship or "").strip().upper()
    if rel in _FAMILY_RELATIONS:
        return "FAMILY"
    if rel in ("FRIEND", "BEST_FRIEND", "ROOMMATE"):
        return "FRIENDS"
    if rel in ("COLLEAGUE", "COWORKER", "BOSS"):
        return "COLLEAGUES"
    return "OTHER"


def _clean_group(value: Optional[str]) -> Optional[str]:
    if value is None:
        return None
    group = str(value).strip().upper()
    if group not in CONTACT_GROUPS:
        raise ValueError(f"Group must be one of {', '.join(CONTACT_GROUPS)}")
    return group


class EmergencyContactCreate(BaseModel):
    user_id: Optional[str] = None
    name: str = Field(min_length=1, max_length=80)
    phone: str
    relationship: Optional[str] = "FRIEND"
    contact_group: Optional[str] = None
    priority: Optional[int] = Field(default=None, ge=1)
    is_active: Optional[bool] = True
    notification_enabled: Optional[bool] = True
    live_location_enabled: Optional[bool] = True
    sms_enabled: Optional[bool] = False

    @field_validator("contact_group", mode="before")
    @classmethod
    def _group(cls, v):
        return _clean_group(v)

    @field_validator("name")
    @classmethod
    def _name(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("Name is required")
        return v


class EmergencyContactUpdate(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=80)
    phone: Optional[str] = None
    relationship: Optional[str] = None
    contact_group: Optional[str] = None
    priority: Optional[int] = Field(default=None, ge=1)
    is_active: Optional[bool] = None
    notification_enabled: Optional[bool] = None
    live_location_enabled: Optional[bool] = None
    sms_enabled: Optional[bool] = None

    @field_validator("contact_group", mode="before")
    @classmethod
    def _group(cls, v):
        return _clean_group(v)


class EmergencyContactResponse(BaseModel):
    id: str
    user_id: str
    name: str
    phone: str
    relationship: Optional[str] = None
    contact_group: Optional[str] = None
    priority: int = 1
    is_active: bool = True
    notification_enabled: bool = True
    live_location_enabled: bool = True
    sms_enabled: bool = False
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


class ContactReorderRequest(BaseModel):
    ordered_ids: List[str] = Field(min_length=1, max_length=MAX_PERSONAL_CONTACTS)


class HelplineResponse(BaseModel):
    id: str
    number: str
    name: str
    description: str
    category: str


class SOSIncidentCreate(BaseModel):
    user_id: str
    trigger_type: str = "BUTTON_PRESS"
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    notes: Optional[str] = None
    # The app's own incident id, so the SOS pipeline and this call refer to ONE incident.
    client_incident_id: Optional[str] = Field(None, min_length=8, max_length=64)
    # For the time-of-day signal in the danger score (UTC when omitted).
    utc_offset_minutes: Optional[int] = Field(None, ge=-840, le=840)
    # Numbers the phone already texted (primary path); the backend will not text these again.
    device_sms_phones: List[str] = Field(default_factory=list, max_length=20)

class SOSIncidentResponse(BaseModel):
    id: str
    user_id: str
    status: str
    trigger_type: str
    danger_score: int = 0
    danger_factors: List[dict] = Field(default_factory=list)
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    started_at: Optional[str] = None
    circle_sms: Optional[dict] = None

# ── Incident Sync (frontend sosOrchestratorService) ──────────────────────────

class IncidentLocationData(BaseModel):
    lat: Optional[float] = None
    lon: Optional[float] = None
    timestamp: Optional[int] = None
    accurate: Optional[bool] = None

class IncidentSyncPayload(BaseModel):
    """Matches the payload shape sent by the frontend incidentSyncService."""
    clientIncidentId: str
    firebaseUid: str
    source: str                         # e.g. "BUTTON", "VOICE", "SHAKE"
    status: str                         # e.g. "active", "resolved"
    startedAt: int                      # epoch ms
    location: Optional[IncidentLocationData] = None
    step: str                           # e.g. "SOS_TRIGGERED", "LOCATION_ACQUIRED"
    stepData: Optional[Dict[str, Any]] = None
    occurredAt: int                     # epoch ms

class IncidentSyncResponse(BaseModel):
    success: bool
    data: Dict[str, Any]

class IncidentHistoryItem(BaseModel):
    id: str
    clientIncidentId: str
    source: str
    status: str
    startedAt: str
    firebaseUid: Optional[str] = None
