"""Behaviour analysis (module 18) schemas."""
from datetime import datetime
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, Field

SIGNAL_PATTERN = r"^[A-Z][A-Z0-9_]{1,63}$"
KNOWN_SIGNALS = (
    "RUNNING", "SUDDEN_STOP", "ROUTE_DEVIATION", "MOVING_AWAY", "STATIONARY", "NIGHT_TRAVEL",
    "IMPACT", "GPS_LOST", "VOICE_DISTRESS", "HIGH_RISK_ZONE",
)


class BehaviorEventIn(BaseModel):
    signal: str = Field(..., pattern=SIGNAL_PATTERN)
    score: Optional[float] = Field(None, ge=0, le=1000)
    severity: Optional[str] = "INFO"
    data: Optional[Dict[str, Any]] = None
    journey_id: Optional[str] = Field(None, max_length=128)
    incident_id: Optional[str] = Field(None, max_length=128)
    occurred_at: Optional[datetime] = None
    client_event_id: Optional[str] = Field(None, max_length=128)


class BehaviorEventsIn(BaseModel):
    events: List[BehaviorEventIn] = Field(..., min_length=1, max_length=100)
