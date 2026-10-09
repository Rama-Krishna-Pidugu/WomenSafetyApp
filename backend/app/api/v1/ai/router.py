from fastapi import APIRouter, Depends
from app.core.security import get_current_firebase_uid
from app.schemas.ai import ThreatAssessmentRequest, ThreatAssessmentResponse

router = APIRouter(prefix="/ai", tags=["AI Risk & Threat Detection Module"])

@router.post("/analyze", response_model=ThreatAssessmentResponse)
async def analyze_threat(payload: ThreatAssessmentRequest, _uid: str = Depends(get_current_firebase_uid)):
    return ThreatAssessmentResponse(
        danger_score=15,
        threat_level="LOW",
        action_recommended="MONITOR_JOURNEY",
        details={"model_version": "v1.2", "voice_score": 0, "crime_zone_score": 15}
    )
