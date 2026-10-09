from pydantic import BaseModel, Field
from typing import Any, Dict, List, Literal, Optional

class ThreatAssessmentRequest(BaseModel):
    user_id: str
    incident_id: Optional[str] = None
    audio_sample_url: Optional[str] = None
    voice_keyword: Optional[str] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None

class ThreatAssessmentResponse(BaseModel):
    danger_score: int
    threat_level: str
    action_recommended: str
    details: Dict[str, Any] = {}


class ChatContext(BaseModel):
    lat: Optional[float] = Field(None, ge=-90, le=90)
    lng: Optional[float] = Field(None, ge=-180, le=180)
    address: Optional[str] = Field(None, max_length=300)


class ChatTurn(BaseModel):
    role: Literal["user", "assistant"]
    text: str = Field(..., max_length=2000)


class ChatRequest(BaseModel):
    message: str = Field(..., min_length=1, max_length=2000)
    context: Optional[ChatContext] = None
    history: List[ChatTurn] = Field(default_factory=list, max_length=10)


class ChatResponse(BaseModel):
    reply: str
    model: str
    source: Literal["gemini", "fallback"]
