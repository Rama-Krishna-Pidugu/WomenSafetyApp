"""Pydantic schemas for Fake Call Generator activity logs (Module 8)."""
from datetime import datetime
from typing import Any, Dict, List, Literal, Optional
from pydantic import BaseModel, Field

VALID_EVENT_TYPES = (
    "FAKE_CALL_SCHEDULED",
    "FAKE_CALL_COUNTDOWN_STARTED",
    "FAKE_CALL_CANCELLED",
    "FAKE_CALL_INCOMING_DISPLAYED",
    "FAKE_CALL_ANSWERED",
    "FAKE_CALL_ENDED",
    "FAKE_CALL_AUDIO_STARTED",
    "FAKE_CALL_AUDIO_FAILED",
)


class FakeCallEventCreate(BaseModel):
    id: Optional[str] = Field(None, description="Optional client-generated UUID for idempotency")
    session_id: str = Field(..., min_length=1, max_length=128, description="Unique call session ID")
    event_type: str = Field(..., min_length=1, max_length=64, description="Event type name")
    caller_name: str = Field(..., min_length=1, max_length=128, description="Simulated caller profile/name")
    delay_seconds: Optional[int] = Field(None, ge=0, le=86400, description="Scheduled delay in seconds")
    status: Literal["success", "failure"] = Field("success", description="Outcome of the event")
    error_details: Optional[str] = Field(None, max_length=2000, description="Diagnostic error details if failed")
    metadata: Optional[Dict[str, Any]] = Field(default_factory=dict, description="Safe diagnostic metadata")
    occurred_at: Optional[datetime] = Field(None, description="Client event timestamp")


class FakeCallBatchCreate(BaseModel):
    events: List[FakeCallEventCreate] = Field(..., min_length=1, max_length=100)


class FakeCallLogResponse(BaseModel):
    id: str
    user_id: str
    session_id: str
    event_type: str
    caller_name: str
    delay_seconds: Optional[int] = None
    status: str
    error_details: Optional[str] = None
    metadata: Dict[str, Any] = Field(default_factory=dict)
    occurred_at: datetime
    created_at: datetime


class FakeCallLogsListResponse(BaseModel):
    logs: List[FakeCallLogResponse]
    total: Optional[int] = None
