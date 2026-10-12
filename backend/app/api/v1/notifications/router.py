from fastapi import APIRouter, Depends, Query, status, HTTPException
from typing import List, Dict, Any, Optional
from sqlalchemy.orm import Session
from pydantic import BaseModel, Field
import time

from app.services import sms_service
from app.services.system_log import MODULE_SOS, log_event

from app.schemas.notification import (
    NotificationSendRequest,
    MulticastNotificationRequest,
    NotificationLogResponse,
)
from app.services.notification.notification_service import NotificationService
from app.repositories.notification_repository import NotificationRepository
from app.repositories.user_repository import UserRepository
from app.db.session import get_db
from app.core.security import get_current_firebase_uid

router = APIRouter(prefix="/notifications", tags=["Notification Infrastructure"])

def _caller_or_403(uid: str) -> dict:
    """The caller's own users row (resolved from the verified token, never from the request body)."""
    try:
        caller = UserRepository().get_by_firebase_uid(uid)
    except RuntimeError:
        raise HTTPException(status_code=503, detail="Service temporarily unavailable")
    if not caller:
        raise HTTPException(status_code=403, detail="Complete your profile first")
    return caller


def _authorize_tokens(service: NotificationService, caller: dict, uid: str, tokens: List[str]) -> None:
    """A caller may push only to their own devices or devices of their own Safety Circle."""
    try:
        allowed = service.allowed_target_tokens(caller["id"], uid)
    except RuntimeError:
        raise HTTPException(status_code=503, detail="Service temporarily unavailable")
    if not tokens or any(t not in allowed for t in tokens):
        raise HTTPException(status_code=403, detail="You can only notify your own devices or your Safety Circle")


@router.post("/send", status_code=status.HTTP_201_CREATED)
async def send_single_notification(
    payload: NotificationSendRequest,
    db: Session = Depends(get_db),
    uid: str = Depends(get_current_firebase_uid),
):
    """
    Send a push to one FCM token. The token must belong to the caller or to a member of the
    caller's Safety Circle; the logged user_id is always the verified caller (body user_id ignored).
    """
    if not payload.fcm_token:
        raise HTTPException(status_code=400, detail="fcm_token is required for single notification delivery")

    caller = _caller_or_403(uid)
    service = NotificationService(db)
    _authorize_tokens(service, caller, uid, [payload.fcm_token])
    result = service.send_notification(
        token=payload.fcm_token,
        title=payload.title,
        body=payload.body,
        data=payload.data,
        notification_type=payload.notification_type or "SOS_ALERT",
        channel_id=payload.channel_id or "sos-alerts",
        ttl=payload.ttl,
        priority=payload.priority or "high",
        user_id=caller["id"],
    )
    return result

@router.post("/send-multicast", status_code=status.HTTP_201_CREATED)
async def send_multicast_notification(
    payload: MulticastNotificationRequest,
    db: Session = Depends(get_db),
    uid: str = Depends(get_current_firebase_uid),
):
    """
    Send push notifications to several FCM tokens - every token must belong to the caller or the
    caller's Safety Circle, otherwise the whole request is rejected with 403.
    """
    caller = _caller_or_403(uid)
    service = NotificationService(db)
    _authorize_tokens(service, caller, uid, list(payload.fcm_tokens))
    result = service.send_multicast(
        tokens=payload.fcm_tokens,
        title=payload.title,
        body=payload.body,
        data=payload.data,
        notification_type=payload.notification_type or "SOS_ALERT",
        priority=payload.priority or "high",
        ttl=payload.ttl,
        user_id=caller["id"],
    )
    return result

@router.get("/history", response_model=List[NotificationLogResponse])
async def get_notification_history(
    limit: int = Query(50, ge=1, le=100),
    db: Session = Depends(get_db),
    uid: str = Depends(get_current_firebase_uid),
):
    """
    The caller's own notification history (max 100 rows), newest first.
    """
    caller = _caller_or_403(uid)
    repo = NotificationRepository(db)
    try:
        return repo.get_history(caller["id"], limit=limit)
    except Exception:
        raise HTTPException(status_code=503, detail="Notification history temporarily unavailable")


# ── SOS SMS fallback ─────────────────────────────────────────────────────────
# The phone's own SmsManager path is primary. The app calls this ONLY when device SMS failed or
# SEND_SMS was denied. It can only text the caller's own emergency contacts (never an arbitrary
# number), so it cannot be used as an SMS relay.

class SmsFallbackRequest(BaseModel):
    message: str = Field(..., min_length=1, max_length=640)
    phones: List[str] = Field(..., min_length=1, max_length=20)
    incident_id: Optional[str] = Field(None, max_length=64)


def _digits_tail(phone: Optional[str]) -> str:
    return "".join(c for c in (phone or "") if c.isdigit())[-10:]


@router.get("/sms/status")
def sms_status(_uid: str = Depends(get_current_firebase_uid)):
    return sms_service.status()


@router.post("/sms/fallback")
def send_sos_sms_fallback(payload: SmsFallbackRequest, uid: str = Depends(get_current_firebase_uid)):
    from app.repositories.emergency_contact_repository import EmergencyContactRepository
    from app.repositories.incident_repository import IncidentRepository
    from app.repositories.user_repository import UserRepository
    from app.schemas.incident import TimelineEventCreate

    caller = UserRepository().get_by_firebase_uid(uid)
    if not caller:
        raise HTTPException(status_code=400, detail="Complete your profile first")
    allowed = {_digits_tail(c.get("phone")): c.get("phone")
               for c in EmergencyContactRepository().list_by_user(caller["id"]) if c.get("is_active", True)}
    targets = [allowed[_digits_tail(p)] for p in payload.phones if _digits_tail(p) in allowed]
    if not targets:
        raise HTTPException(status_code=403, detail="None of these numbers are your emergency contacts")

    results = sms_service.send_sms_many(targets, payload.message)
    delivered = sum(1 for r in results if r["delivered"])
    summary = {
        "enabled": sms_service.is_enabled(),
        "attempted": len(results),
        "delivered": delivered,
        "results": [
            {"to": f"***{_digits_tail(r['to'])[-3:]}", "delivered": r["delivered"], "reason": r["reason"]}
            for r in results
        ],
    }
    log_event(MODULE_SOS, "SMS_FALLBACK", user_id=uid, actor=uid,
              level="INFO" if delivered else "WARN",
              data={"attempted": len(results), "delivered": delivered, "provider": sms_service.provider() or None})
    if payload.incident_id:
        try:
            IncidentRepository().add_timeline_event(
                payload.incident_id, uid,
                TimelineEventCreate(
                    clientEventId=f"sms-fallback:{payload.incident_id}:{int(time.time() // 30)}",
                    eventType="SMS_SENT", source="SOS", severity="INFO" if delivered else "MEDIUM",
                    title="Backup SMS " + ("sent" if delivered else "not sent"),
                    description=f"{delivered} of {len(results)} backup SMS accepted by the provider.",
                    metadata={"via": "backend", "attempted": len(results), "delivered": delivered},
                ),
                ensure_incident=False,
            )
        except Exception:  # noqa: BLE001 - timeline is best-effort here
            pass
    return summary
