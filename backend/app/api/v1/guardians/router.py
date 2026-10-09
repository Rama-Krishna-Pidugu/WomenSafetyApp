from fastapi import APIRouter, Depends
from app.core.security import get_current_firebase_uid
from app.schemas.guardian import GuardianInviteRequest, GuardianResponse

router = APIRouter(prefix="/guardians", tags=["Guardians Module"])

@router.post("/invite", response_model=GuardianResponse)
async def invite_guardian(payload: GuardianInviteRequest, _uid: str = Depends(get_current_firebase_uid)):
    return GuardianResponse(
        id="g-1",
        status="PENDING_ACCEPTANCE",
        guardian_name=payload.guardian_name,
        guardian_phone=payload.guardian_phone
    )
