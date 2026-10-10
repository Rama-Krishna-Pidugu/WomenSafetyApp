"""Schemas for POST /ai/analyze (modules 5 + 18): transparent rule-based threat scoring."""
from typing import List, Literal, Optional

from pydantic import BaseModel, Field


class BehaviorSummary(BaseModel):
    """What the on-device behaviour engine (module 18) observed. Score is its own 0-100 output."""
    score: float = Field(0, ge=0, le=100)
    signals: List[str] = Field(default_factory=list, max_length=20)


class AnalyzeRequest(BaseModel):
    behavior: Optional[BehaviorSummary] = None
    latitude: Optional[float] = Field(None, ge=-90, le=90)
    longitude: Optional[float] = Field(None, ge=-180, le=180)
    local_hour: Optional[int] = Field(None, ge=0, le=23)  # device clock; falls back to server UTC hour
    journey_id: Optional[str] = Field(None, max_length=128)
    route_deviation_m: Optional[float] = Field(None, ge=0, le=1_000_000)  # used when no journey route is stored
    client_event_id: Optional[str] = Field(None, max_length=128)


class Reason(BaseModel):
    code: str
    label: str
    points: float


class Recommendation(BaseModel):
    action: Literal["none", "check_in", "prompt_sos_countdown"]
    message: str
    requires_user_confirmation: bool = True
    auto_sos: bool = False  # always False: the server never starts an SOS by itself


class AnalyzeResponse(BaseModel):
    score: int
    threat_level: Literal["LOW", "MEDIUM", "HIGH", "CRITICAL"]
    reasons: List[Reason]
    recommendation: Recommendation
    method: str = "rule-based analysis (no machine-learning model)"
    capped: bool = False
