from fastapi import APIRouter, Depends, Query, Request, status, HTTPException
from typing import List, Dict, Any, Optional
import re
import uuid
from datetime import datetime, timezone
from sqlalchemy.orm import Session

from app.schemas.emergency import (
    EmergencyContactCreate,
    EmergencyContactUpdate,
    EmergencyContactResponse,
    ContactReorderRequest,
    HelplineResponse,
    SOSIncidentCreate,
    SOSIncidentResponse,
    IncidentSyncPayload,
)
from app.services.notification.notification_service import NotificationService
from app.services.emergency_contacts import ContactError, EmergencyContactService
from app.services.helplines import HELPLINES
from app.repositories.user_repository import UserRepository
from app.core.security import get_current_firebase_uid
from app.db.session import get_db
from app.core.logging import logger
from app.api.v1.incidents.errors import to_http_error
from app.repositories.incident_repository import FaceVerificationRequired, IncidentRepository, get_client
from app.schemas.incident import IncidentCreate, IncidentStatusUpdate, TimelineEventCreate
from app.services import sos_scoring
from app.services.system_log import MODULE_SOS, client_ip, log_event

router = APIRouter(prefix="/emergency", tags=["Emergency Service & SOS"])
router.UserRepository = UserRepository
router.NotificationService = NotificationService

def _resolve_caller_user_id(current_uid: str) -> str:
    repo_cls = getattr(router, "UserRepository", UserRepository)
    caller = repo_cls().get_by_firebase_uid(current_uid)
    if not caller:
        raise HTTPException(status_code=400, detail="Complete your profile before managing emergency contacts")
    return caller["id"]


def _fail(err: Exception, action: str) -> HTTPException:
    if isinstance(err, ContactError):
        return HTTPException(status_code=err.status_code, detail=err.message)
    if isinstance(err, RuntimeError):
        logger.error(f"Contacts store unavailable: {err}")
        return HTTPException(status_code=503, detail="Service temporarily unavailable")
    logger.error(f"Error trying to {action}: {err}")
    return HTTPException(status_code=500, detail=f"Failed to {action}")


@router.get("/helplines", response_model=List[HelplineResponse])
async def list_helplines():
    """Built-in national helpline directory; static, needs no account."""
    return HELPLINES


@router.post("/contacts", response_model=EmergencyContactResponse, status_code=status.HTTP_201_CREATED)
async def add_emergency_contact(payload: EmergencyContactCreate, current_uid: str = Depends(get_current_firebase_uid)):
    user_id = _resolve_caller_user_id(current_uid)
    try:
        return EmergencyContactService().add(user_id, current_uid, payload)
    except Exception as err:
        raise _fail(err, "add emergency contact")


@router.get("/contacts/user/{user_id}", response_model=List[EmergencyContactResponse])
async def get_user_emergency_contacts(
    user_id: str,
    group: Optional[str] = Query(None, description="FAMILY, FRIENDS, COLLEAGUES or OTHER"),
    current_uid: str = Depends(get_current_firebase_uid),
):
    if _resolve_caller_user_id(current_uid) != user_id:
        raise HTTPException(status_code=403, detail="Cannot access another user's emergency contacts")
    try:
        return EmergencyContactService().list(user_id, group)
    except Exception as err:
        raise _fail(err, "fetch emergency contacts")


@router.patch("/contacts/reorder", response_model=List[EmergencyContactResponse])
async def reorder_emergency_contacts(payload: ContactReorderRequest, current_uid: str = Depends(get_current_firebase_uid)):
    user_id = _resolve_caller_user_id(current_uid)
    try:
        return EmergencyContactService().reorder(user_id, current_uid, payload.ordered_ids)
    except Exception as err:
        raise _fail(err, "reorder emergency contacts")


@router.patch("/contacts/{contact_id}", response_model=EmergencyContactResponse)
async def update_emergency_contact(
    contact_id: str,
    payload: EmergencyContactUpdate,
    current_uid: str = Depends(get_current_firebase_uid),
):
    user_id = _resolve_caller_user_id(current_uid)
    try:
        return EmergencyContactService().update(user_id, current_uid, contact_id, payload)
    except Exception as err:
        raise _fail(err, "update emergency contact")


@router.delete("/contacts/{contact_id}")
async def delete_emergency_contact(contact_id: str, current_uid: str = Depends(get_current_firebase_uid)):
    user_id = _resolve_caller_user_id(current_uid)
    try:
        EmergencyContactService().delete(user_id, current_uid, contact_id)
        return {"deleted": True}
    except Exception as err:
        raise _fail(err, "delete emergency contact")


@router.post("/sos/trigger", response_model=SOSIncidentResponse, status_code=status.HTTP_201_CREATED)
def trigger_sos_incident(
    payload: SOSIncidentCreate,
    db: Session = Depends(get_db),
    current_uid: str = Depends(get_current_firebase_uid),
):
    if _resolve_caller_user_id(current_uid) != payload.user_id:
        raise HTTPException(status_code=403, detail="Cannot trigger an SOS for another user")

    # 1) Persist a real incident (owned by the Firebase UID from the token). A storage failure must
    #    not stop the alerts below from going out, so the error is raised after dispatch.
    incident = None
    danger = {"score": 0, "factors": []}
    persist_error: Optional[Exception] = None
    try:
        repo = IncidentRepository()
        existing = repo.get_incident_by_id(payload.client_incident_id, current_uid) if payload.client_incident_id else None
        danger = sos_scoring.compute_danger_score(
            get_client(), current_uid, payload.trigger_type, payload.latitude, payload.longitude,
            payload.utc_offset_minutes or 0,
        )
        incident = repo.create_incident(
            current_uid,
            IncidentCreate(
                clientIncidentId=payload.client_incident_id or str(uuid.uuid4()),
                triggerSource=payload.trigger_type,
                latitude=payload.latitude,
                longitude=payload.longitude,
                notes=payload.notes,
                dangerScore=danger["score"],
            ),
        )
        if existing is not None or incident.get("dangerScore") != danger["score"]:
            # The app's sync call may have created the row first (score 0): store the real score.
            sos_scoring.apply_score(get_client(), incident["id"], danger["score"])
            incident["dangerScore"] = danger["score"]
        for event_type, title in (("SOS_TRIGGERED", "SOS triggered"), ("SOS_ACTIVATED", "SOS activated")):
            repo.add_timeline_event(
                incident["id"],
                current_uid,
                TimelineEventCreate(
                    clientEventId=f"{incident['id']}:{event_type}",
                    eventType=event_type,
                    source="SOS",
                    severity="CRITICAL",
                    title=title,
                    metadata={
                        "triggerType": payload.trigger_type,
                        "latitude": payload.latitude,
                        "longitude": payload.longitude,
                        "dangerScore": danger["score"],
                        "dangerFactors": danger["factors"],
                    },
                ),
                ensure_incident=False,
            )
        log_event(MODULE_SOS, "SOS_TRIGGERED", user_id=current_uid, actor=current_uid, level="CRITICAL",
                  data={"trigger": payload.trigger_type, "danger_score": danger["score"], "incident_id": incident["id"]})
    except Exception as err:
        persist_error = err

    notif_cls = getattr(router, "NotificationService", NotificationService)
    notification_service = notif_cls(db)
    # Notifies the user's own other devices (existing behavior).
    notification_service.send_sos_alert_to_user(
        user_id=payload.user_id,
        title="SOS TRIGGERED",
        body=f"Emergency SOS triggered at Lat: {payload.latitude}, Lng: {payload.longitude}"
    )
    # Notifies the user's Safety Circle (trusted contacts).
    circle_sms = None
    try:
        dispatched = notification_service.dispatch_safety_event(
            user_id=payload.user_id,
            event_type="SOS_ACTIVATED",
            title="🚨 SOS Activated",
            body=f"Your trusted contact triggered an SOS at Lat: {payload.latitude}, Lng: {payload.longitude}",
            data={"latitude": payload.latitude, "longitude": payload.longitude},
            severity="CRITICAL",
            incident_id=incident["id"] if incident else None,
            sms_skip_phones=payload.device_sms_phones,
        )
        circle_sms = (dispatched or {}).get("sms") if isinstance(dispatched, dict) else None
        log_event(
            MODULE_SOS,
            "EMERGENCY_CONTACT_NOTIFIED",
            user_id=current_uid,
            level="INFO",
            data={"incident_id": incident["id"] if incident else None, "circle_sms": bool(circle_sms)},
        )
        log_event(
            MODULE_SOS,
            "SOS_DELIVERY_SUCCEEDED",
            user_id=current_uid,
            level="INFO",
            data={"incident_id": incident["id"] if incident else None},
        )
    except Exception as err:
        # A failed Safety Circle fan-out (e.g. Supabase unconfigured) must never fail the SOS itself.
        logger.error(f"Safety Circle dispatch failed for SOS of user {payload.user_id}: {err}")
        log_event(
            MODULE_SOS,
            "EMERGENCY_CONTACT_NOTIFICATION_FAILED",
            user_id=current_uid,
            level="ERROR",
            data={"incident_id": incident["id"] if incident else None, "error": str(err)},
        )
        log_event(
            MODULE_SOS,
            "SOS_DELIVERY_FAILED",
            user_id=current_uid,
            level="ERROR",
            data={"incident_id": incident["id"] if incident else None, "error": str(err)},
        )

    if persist_error is not None or incident is None:
        raise to_http_error(persist_error or RuntimeError("incident not created"), "record SOS incident")

    return SOSIncidentResponse(
        id=incident["id"],
        user_id=payload.user_id,
        status=incident["status"],
        trigger_type=incident["triggerSource"],
        danger_score=incident["dangerScore"],
        danger_factors=danger["factors"],
        circle_sms=circle_sms,
        latitude=payload.latitude,
        longitude=payload.longitude,
        started_at=str(incident["startedAt"]) if incident.get("startedAt") else None,
    )


def _sync_status(raw: str) -> str:
    value = (raw or "").strip().upper()
    return {"RESOLVED": "RESOLVED", "CLOSED": "CLOSED", "CANCELLED": "CANCELLED",
            "CANCELED": "CANCELLED", "ESCALATED": "ESCALATED"}.get(value, "ACTIVE")


_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{16,128}$")


def _push_sos_to_circle(
    request: Request, uid: str, incident_id: str, event_type: str, title: str, body: str,
    lat: Optional[float] = None, lon: Optional[float] = None,
) -> None:
    """FCM to the user's circle with the stable live-tracking link. Best effort: NEVER raises."""
    try:
        from app.api.v1.tracking_links.router import build_link_url
        from app.repositories.tracking_link_repository import DEFAULT_TTL_HOURS, TrackingLinkRepository
        from app.services import journey_service as js
        from app.services.base_url import resolve_base_url

        url = None
        if _SESSION_ID_RE.match(incident_id):
            row = TrackingLinkRepository().create_or_get(uid, incident_id, None, incident_id, DEFAULT_TTL_HOURS)
            url = build_link_url(resolve_base_url(request), row["code"])
        if url and event_type == "SOS_ACTIVATED":
            body = f"{body} Live: {url}"
        js.notify_circle(
            uid, event_type, title, body,
            data={"incident_id": incident_id, "tracking_url": url, "latitude": lat, "longitude": lon,
                  "type": event_type},
            severity="CRITICAL" if event_type == "SOS_ACTIVATED" else "INFO",
        )
    except Exception as err:  # noqa: BLE001
        logger.error(f"SOS circle push {event_type} for incident {incident_id} failed: {err}")


@router.post("/incidents/sync", status_code=status.HTTP_200_OK)
def sync_incident_event(
    payload: IncidentSyncPayload,
    request: Request,
    current_uid: str = Depends(get_current_firebase_uid),
):
    # "me" lets app-password sessions (which have no client-side Firebase uid) sync as themselves;
    # the incident is always owned by the authenticated caller, never by the payload.
    if payload.firebaseUid not in (current_uid, "me"):
        raise HTTPException(status_code=403, detail="Cannot sync incidents for another user")

    event_type = re.sub(r"[^A-Z0-9]+", "_", (payload.step or "").upper()).strip("_")
    if not re.match(r"^[A-Z][A-Z0-9_]{1,63}$", event_type):
        raise HTTPException(status_code=422, detail="Invalid step")
    occurred_at = datetime.fromtimestamp(payload.occurredAt / 1000, tz=timezone.utc)
    new_status = _sync_status(payload.status)
    logger.info(
        f"[incidents/sync] step={event_type} clientIncidentId={payload.clientIncidentId} status={new_status}"
    )

    repo = IncidentRepository()
    try:
        incident = repo.get_incident_by_id(payload.clientIncidentId, current_uid)
        if incident is None:
            lat = payload.location.lat if payload.location else None
            lon = payload.location.lon if payload.location else None
            score = sos_scoring.compute_danger_score(get_client(), current_uid, payload.source, lat, lon)["score"]
            incident = repo.create_incident(
                current_uid,
                IncidentCreate(
                    clientIncidentId=payload.clientIncidentId,
                    triggerSource=payload.source,
                    latitude=lat,
                    longitude=lon,
                    dangerScore=score,
                ),
            )
        elif payload.location and (incident.get("latitude") is None or incident.get("longitude") is None):
            repo.set_first_location(payload.clientIncidentId, current_uid, payload.location.lat, payload.location.lon)
        # Ending a live SOS needs a passed face check; refuse BEFORE logging an "ended" event.
        repo.require_face_verified_stop(current_uid, incident.get("startedAt"), incident.get("status"), new_status)
        repo.add_timeline_event(
            payload.clientIncidentId,
            current_uid,
            TimelineEventCreate(
                clientEventId=f"sync:{payload.clientIncidentId}:{event_type}:{payload.occurredAt}",
                eventType=event_type,
                source="SOS",
                severity="INFO",
                title=event_type,
                metadata={
                    **(payload.stepData or {}),
                    **({"location": payload.location.model_dump()} if payload.location else {}),
                },
                clientTimestamp=occurred_at,
            ),
            ensure_incident=False,
        )
        log_event(
            MODULE_SOS,
            event_type,
            user_id=current_uid,
            level="WARN" if any(k in event_type for k in ("SOS", "CRITICAL", "TRIGGER")) else "INFO",
            ip=client_ip(request),
            data={"client_incident_id": payload.clientIncidentId, "step": payload.step, **(payload.stepData or {})},
        )
        if new_status != "ACTIVE" and incident.get("status") != new_status:
            repo.update_incident_status(
                payload.clientIncidentId, current_uid, IncidentStatusUpdate(status=new_status)
            )
            log_event(
                MODULE_SOS,
                "INCIDENT_STATUS_CHANGED",
                user_id=current_uid,
                ip=client_ip(request),
                data={"client_incident_id": payload.clientIncidentId, "status": new_status},
            )
            if new_status in ("RESOLVED", "CLOSED", "CANCELLED"):
                ended_body = (
                    "{name} ended the SOS and has marked themselves safe."
                    if new_status == "RESOLVED"
                    else "{name} cancelled the SOS."
                )
                _push_sos_to_circle(
                    request, current_uid, payload.clientIncidentId, "SOS_CANCELLED",
                    "✅ SOS ended", ended_body,
                )
        elif new_status == "ACTIVE" and not repo._select_event_by_client_id(
            current_uid, f"circle-push:{payload.clientIncidentId}"
        ):
            # First sync for this incident (even if the row already existed): tell the circle once.
            repo.add_timeline_event(
                payload.clientIncidentId,
                current_uid,
                TimelineEventCreate(
                    clientEventId=f"circle-push:{payload.clientIncidentId}",
                    eventType="SOS_CIRCLE_NOTIFIED", source="SOS", severity="INFO",
                    title="Safety Circle notified",
                ),
                ensure_incident=False,
            )
            loc = payload.location
            _push_sos_to_circle(
                request, current_uid, payload.clientIncidentId, "SOS_ACTIVATED",
                "🚨 SOS Activated", "{name} needs help. Open the live location - it updates every few seconds.",
                loc.lat if loc else None, loc.lon if loc else None,
            )
    except FaceVerificationRequired as err:
        raise HTTPException(status_code=403, detail=str(err), headers={"X-Error-Code": "face_verification_required"})
    except PermissionError:
        raise HTTPException(status_code=403, detail="Access denied to this incident")
    except Exception as err:
        raise to_http_error(err, "sync incident event")

    return {"success": True, "data": {"incidentId": payload.clientIncidentId, "step": payload.step}}


@router.get("/incidents/history", status_code=status.HTTP_200_OK)
def get_incident_history(
    firebaseUid: str = Query(..., description="Firebase UID of the requesting user"),
    current_uid: str = Depends(get_current_firebase_uid),
):
    if firebaseUid != current_uid:
        raise HTTPException(status_code=403, detail="Cannot read incident history of another user")
    try:
        incidents = IncidentRepository().get_user_incidents(current_uid)
    except Exception as err:
        raise to_http_error(err, "fetch incident history")
    data = [
        {
            "id": i["id"],
            "clientIncidentId": i["clientIncidentId"],
            "source": i.get("triggerSource"),
            "status": i.get("status"),
            "startedAt": i["startedAt"].isoformat() if hasattr(i.get("startedAt"), "isoformat") else i.get("startedAt"),
            "firebaseUid": i["userId"],
        }
        for i in incidents
    ]
    return {"success": True, "data": data}
