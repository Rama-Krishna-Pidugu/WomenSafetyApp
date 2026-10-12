from fastapi import APIRouter, Depends, HTTPException
from app.core.logging import logger
from app.core.security import get_current_firebase_uid
from app.repositories.user_repository import UserRepository
from app.schemas.emergency import EmergencyContactCreate
from app.schemas.guardian import GuardianInviteRequest, GuardianResponse
from app.services.emergency_contacts import ContactError, EmergencyContactService

router = APIRouter(prefix="/guardians", tags=["Guardians Module"])
router.UserRepository = UserRepository


@router.post("/invite", response_model=GuardianResponse)
async def invite_guardian(payload: GuardianInviteRequest, uid: str = Depends(get_current_firebase_uid)):
    """A guardian is a regular emergency contact (same limits, validation and priority rules).
    There is no acceptance handshake yet, so the status is ADDED, not an invitation state."""
    repo = getattr(router, "UserRepository", UserRepository)
    caller = repo().get_by_firebase_uid(uid)
    if not caller:
        raise HTTPException(status_code=400, detail="Complete your profile before adding a guardian")
    if payload.user_id != caller["id"]:
        raise HTTPException(status_code=403, detail="Cannot add a guardian for another user")
    try:
        contact = EmergencyContactService().add(
            caller["id"], uid,
            EmergencyContactCreate(
                name=payload.guardian_name, phone=payload.guardian_phone,
                relationship=payload.relationship or "GUARDIAN", contact_group="FAMILY",
            ),
        )
    except ContactError as err:
        raise HTTPException(status_code=err.status_code, detail=err.message)
    except RuntimeError as err:
        logger.error(f"Guardians store unavailable: {err}")
        raise HTTPException(status_code=503, detail="Service temporarily unavailable")
    return GuardianResponse(
        id=contact["id"], status="ADDED", guardian_name=contact["name"], guardian_phone=contact["phone"]
    )
