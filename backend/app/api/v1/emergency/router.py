from fastapi import APIRouter, Depends, Query, status, HTTPException
from typing import List, Dict, Any, Optional
import re
import uuid
from datetime import datetime, timezone
from sqlalchemy.orm import Session

from app.schemas.emergency import (
    EmergencyContactCreate,
    EmergencyContactUpdate,
    EmergencyContactResponse,
    SOSIncidentCreate,
    SOSIncidentResponse,
    IncidentSyncPayload,
)
from app.services.notification.notification_service import NotificationService
from app.repositories.emergency_contact_repository import EmergencyContactRepository
from app.repositories.user_repository import UserRepository
from app.core.security import get_current_firebase_uid
from app.db.session import get_db
from app.core.logging import logger
from app.api.v1.incidents.errors import to_http_error
from app.repositories.incident_repository import IncidentRepository
from app.schemas.incident import IncidentCreate, IncidentStatusUpdate, TimelineEventCreate

router = APIRouter(prefix="/emergency", tags=["Emergency Service & SOS"])

def _resolve_caller_user_id(current_uid: str) -> str:
    caller = UserRepository().get_by_firebase_uid(current_uid)
    if not caller:
        raise HTTPException(status_code=400, detail="Complete your profile before managing emergency contacts")
    return caller["id"]


@router.post("/contacts", response_model=EmergencyContactResponse, status_code=status.HTTP_201_CREATED)
async def add_emergency_contact(payload: EmergencyContactCreate, current_uid: str = Depends(get_current_firebase_uid)):
    user_id = _resolve_caller_user_id(current_uid)
    try:
        contact = EmergencyContactRepository().create(
            user_id=user_id,
            name=payload.name,
            phone=payload.phone,
            relationship=payload.relationship,
            priority=payload.priority,
            is_active=payload.is_active,
            notification_enabled=payload.notification_enabled,
            live_location_enabled=payload.live_location_enabled,
            sms_enabled=payload.sms_enabled,
        )
        logger.info(f"Emergency contact added successfully for user_id={user_id}")
        return contact
    except HTTPException:
        raise
    except Exception as err:
        logger.error(f"Error adding emergency contact: {err}")
        raise HTTPException(status_code=500, detail=f"Failed to add emergency contact: {str(err)}")


@router.get("/contacts/user/{user_id}", response_model=List[EmergencyContactResponse])
async def get_user_emergency_contacts(user_id: str, current_uid: str = Depends(get_current_firebase_uid)):
    if _resolve_caller_user_id(current_uid) != user_id:
        raise HTTPException(status_code=403, detail="Cannot access another user's emergency contacts")
    try:
        return EmergencyContactRepository().list_by_user(user_id)
    except Exception as err:
        logger.error(f"Error fetching emergency contacts for user {user_id}: {err}")
        raise HTTPException(status_code=500, detail=f"Failed to fetch emergency contacts: {str(err)}")


@router.patch("/contacts/{contact_id}", response_model=EmergencyContactResponse)
async def update_emergency_contact(
    contact_id: str,
    payload: EmergencyContactUpdate,
    current_uid: str = Depends(get_current_firebase_uid),
):
    user_id = _resolve_caller_user_id(current_uid)
    try:
        contact = EmergencyContactRepository().update(
            contact_id,
            user_id,
            name=payload.name,
            phone=payload.phone,
            relationship=payload.relationship,
            priority=payload.priority,
            is_active=payload.is_active,
            notification_enabled=payload.notification_enabled,
            live_location_enabled=payload.live_location_enabled,
            sms_enabled=payload.sms_enabled,
        )
        if not contact:
            raise HTTPException(status_code=404, detail="Contact not found")
        return contact
    except HTTPException:
        raise
    except Exception as err:
        logger.error(f"Error updating emergency contact {contact_id}: {err}")
        raise HTTPException(status_code=500, detail=f"Failed to update emergency contact: {str(err)}")


@router.delete("/contacts/{contact_id}")
async def delete_emergency_contact(contact_id: str, current_uid: str = Depends(get_current_firebase_uid)):
    user_id = _resolve_caller_user_id(current_uid)
    try:
        deleted = EmergencyContactRepository().delete(contact_id, user_id)
        if not deleted:
            raise HTTPException(status_code=404, detail="Contact not found")
        return {"deleted": True}
    except HTTPException:
        raise
    except Exception as err:
        logger.error(f"Error deleting emergency contact {contact_id}: {err}")
        raise HTTPException(status_code=500, detail=f"Failed to delete emergency contact: {str(err)}")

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
    persist_error: Optional[Exception] = None
    try:
        repo = IncidentRepository()
        incident = repo.create_incident(
            current_uid,
            IncidentCreate(
                clientIncidentId=str(uuid.uuid4()),
                triggerSource=payload.trigger_type,
                latitude=payload.latitude,
                longitude=payload.longitude,
                notes=payload.notes,
            ),
        )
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
                    },
                ),
                ensure_incident=False,
            )
    except Exception as err:
        persist_error = err

    notification_service = NotificationService(db)
    # Notifies the user's own other devices (existing behavior).
    notification_service.send_sos_alert_to_user(
        user_id=payload.user_id,
        title="SOS TRIGGERED",
        body=f"Emergency SOS triggered at Lat: {payload.latitude}, Lng: {payload.longitude}"
    )
    # Notifies the user's Safety Circle (trusted contacts).
    try:
        notification_service.dispatch_safety_event(
            user_id=payload.user_id,
            event_type="SOS_ACTIVATED",
            title="🚨 SOS Activated",
            body=f"Your trusted contact triggered an SOS at Lat: {payload.latitude}, Lng: {payload.longitude}",
            data={"latitude": payload.latitude, "longitude": payload.longitude},
            severity="CRITICAL",
        )
    except Exception as err:
        # A failed Safety Circle fan-out (e.g. Supabase unconfigured) must never fail the SOS itself.
        logger.error(f"Safety Circle dispatch failed for SOS of user {payload.user_id}: {err}")

    if persist_error is not None or incident is None:
        raise to_http_error(persist_error or RuntimeError("incident not created"), "record SOS incident")

    return SOSIncidentResponse(
        id=incident["id"],
        user_id=payload.user_id,
        status=incident["status"],
        trigger_type=incident["triggerSource"],
        danger_score=incident["dangerScore"],
        latitude=payload.latitude,
        longitude=payload.longitude,
        started_at=str(incident["startedAt"]) if incident.get("startedAt") else None,
    )


def _sync_status(raw: str) -> str:
    value = (raw or "").strip().upper()
    return {"RESOLVED": "RESOLVED", "CLOSED": "CLOSED", "CANCELLED": "CANCELLED",
            "CANCELED": "CANCELLED", "ESCALATED": "ESCALATED"}.get(value, "ACTIVE")


@router.post("/incidents/sync", status_code=status.HTTP_200_OK)
def sync_incident_event(
    payload: IncidentSyncPayload,
    current_uid: str = Depends(get_current_firebase_uid),
):
    if payload.firebaseUid != current_uid:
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
            incident = repo.create_incident(
                current_uid,
                IncidentCreate(
                    clientIncidentId=payload.clientIncidentId,
                    triggerSource=payload.source,
                    latitude=payload.location.lat if payload.location else None,
                    longitude=payload.location.lon if payload.location else None,
                ),
            )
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
        if new_status != "ACTIVE" and incident.get("status") != new_status:
            repo.update_incident_status(
                payload.clientIncidentId, current_uid, IncidentStatusUpdate(status=new_status)
            )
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
