from typing import List

from fastapi import APIRouter, Depends, HTTPException, Query, status

from app.api.v1.incidents.errors import to_http_error
from app.core.security import get_current_firebase_uid
from app.repositories.incident_repository import FaceVerificationRequired, IncidentRepository
from app.services.timeline_categories import build_summary
from app.schemas.incident import (
    IncidentCreate,
    IncidentLocationCreate,
    IncidentLocationResponse,
    IncidentResponse,
    IncidentStatusUpdate,
    TimelineEventCreate,
    TimelineEventResponse,
)

router = APIRouter(prefix="/incidents", tags=["Module 19 — Incident Timeline & Complete History"])

_FORBIDDEN = "Access denied to this incident"


# NOTE: handlers are plain `def` so FastAPI runs the (blocking) Supabase client in a threadpool.

@router.post("", response_model=IncidentResponse, status_code=status.HTTP_201_CREATED)
def create_incident(payload: IncidentCreate, user_id: str = Depends(get_current_firebase_uid)):
    """Create (idempotently) a safety incident for the authenticated user."""
    try:
        return IncidentResponse(**IncidentRepository().create_incident(user_id=user_id, data=payload))
    except PermissionError:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=_FORBIDDEN)
    except Exception as err:
        raise to_http_error(err, "create incident")


@router.get("", response_model=List[IncidentResponse])
def list_user_incidents(user_id: str = Depends(get_current_firebase_uid)):
    """All incidents belonging strictly to the authenticated user."""
    try:
        return [IncidentResponse(**r) for r in IncidentRepository().get_user_incidents(user_id=user_id)]
    except Exception as err:
        raise to_http_error(err, "list incidents")


@router.get("/{incident_id}", response_model=IncidentResponse)
def get_incident(incident_id: str, user_id: str = Depends(get_current_firebase_uid)):
    try:
        record = IncidentRepository().get_incident_by_id(incident_id=incident_id, user_id=user_id)
    except PermissionError:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=_FORBIDDEN)
    except Exception as err:
        raise to_http_error(err, "fetch incident")
    if not record:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Incident not found")
    return IncidentResponse(**record)


@router.patch("/{incident_id}/status", response_model=IncidentResponse)
def update_incident_status(
    incident_id: str,
    payload: IncidentStatusUpdate,
    user_id: str = Depends(get_current_firebase_uid),
):
    """Update incident lifecycle status (e.g. ACTIVE -> RESOLVED / CLOSED)."""
    try:
        record = IncidentRepository().update_incident_status(
            incident_id=incident_id, user_id=user_id, data=payload
        )
    except FaceVerificationRequired as err:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(err), headers={"X-Error-Code": "face_verification_required"})
    except PermissionError:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Access denied to update this incident")
    except ValueError as err:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(err))
    except Exception as err:
        raise to_http_error(err, "update incident")
    if not record:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Incident not found")
    return IncidentResponse(**record)


@router.post("/{incident_id}/timeline", response_model=TimelineEventResponse, status_code=status.HTTP_201_CREATED)
def add_timeline_event(
    incident_id: str,
    payload: TimelineEventCreate,
    user_id: str = Depends(get_current_firebase_uid),
):
    """Append a chronological event. Idempotent per (user, clientEventId)."""
    try:
        event = IncidentRepository().add_timeline_event(incident_id=incident_id, user_id=user_id, data=payload)
        return TimelineEventResponse(**event)
    except PermissionError:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=_FORBIDDEN)
    except Exception as err:
        raise to_http_error(err, "log event")


@router.get("/{incident_id}/timeline", response_model=List[TimelineEventResponse])
def get_incident_timeline(incident_id: str, user_id: str = Depends(get_current_firebase_uid)):
    try:
        events = IncidentRepository().get_incident_timeline(incident_id=incident_id, user_id=user_id)
        return [TimelineEventResponse(**e) for e in events]
    except LookupError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Incident not found")
    except PermissionError:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Access denied to this incident timeline")
    except Exception as err:
        raise to_http_error(err, "fetch timeline")


@router.post("/{incident_id}/locations", response_model=IncidentLocationResponse, status_code=status.HTTP_201_CREATED)
def add_incident_location(
    incident_id: str,
    payload: IncidentLocationCreate,
    user_id: str = Depends(get_current_firebase_uid),
):
    """Ingest a GPS breadcrumb for an incident."""
    try:
        loc = IncidentRepository().add_location_track(incident_id=incident_id, user_id=user_id, data=payload)
        return IncidentLocationResponse(**loc)
    except LookupError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Incident not found")
    except PermissionError:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Access denied")
    except Exception as err:
        raise to_http_error(err, "store location")


@router.get("/{incident_id}/locations", response_model=List[IncidentLocationResponse])
def get_incident_locations(
    incident_id: str,
    limit: int = Query(500, ge=1, le=2000),
    offset: int = Query(0, ge=0, le=1_000_000),
    newest_first: bool = Query(False),
    user_id: str = Depends(get_current_firebase_uid),
):
    """Paginated GPS history (oldest first unless newest_first)."""
    try:
        locs = IncidentRepository().get_incident_locations(
            incident_id=incident_id, user_id=user_id, limit=limit, offset=offset, newest_first=newest_first
        )
        return [IncidentLocationResponse(**item) for item in locs]
    except LookupError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Incident not found")
    except PermissionError:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Access denied")
    except Exception as err:
        raise to_http_error(err, "fetch locations")


@router.get("/{incident_id}/summary")
def get_incident_summary(incident_id: str, user_id: str = Depends(get_current_firebase_uid)):
    """Counts per category, first/last timestamps, duration and current response status."""
    repo = IncidentRepository()
    try:
        incident = repo.get_incident_by_id(incident_id=incident_id, user_id=user_id)
        if not incident:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Incident not found")
        events = repo.get_incident_timeline(incident_id=incident_id, user_id=user_id)
        stats = repo.location_stats(incident_id)
    except HTTPException:
        raise
    except PermissionError:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=_FORBIDDEN)
    except LookupError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Incident not found")
    except Exception as err:
        raise to_http_error(err, "build summary")
    return build_summary(incident, events, stats["count"], stats["first_at"], stats["last_at"])


@router.post("/{incident_id}/acknowledge", status_code=status.HTTP_201_CREATED)
def acknowledge_incident(incident_id: str, user_id: str = Depends(get_current_firebase_uid)):
    """A trusted contact (a registered app user whose number is in the owner's circle) says
    "I'm on it". Recorded on the owner's timeline as the emergency response status."""
    from app.repositories.emergency_contact_repository import EmergencyContactRepository
    from app.repositories.user_repository import UserRepository

    repo = IncidentRepository()
    try:
        incident = repo.get_incident_any(incident_id)
        if not incident:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Incident not found")
        users = UserRepository()
        caller = users.get_by_firebase_uid(user_id)
        owner = users.get_by_firebase_uid(incident["userId"])
        tail = lambda p: "".join(c for c in (p or "") if c.isdigit())[-10:]  # noqa: E731
        match = None
        if caller and owner and tail(caller.get("phone")):
            match = next((c for c in EmergencyContactRepository().get_active_contacts(owner["id"])
                          if tail(c.get("phone")) == tail(caller.get("phone"))), None)
        if user_id != incident["userId"] and not match:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=_FORBIDDEN)
        name = (match or {}).get("name") or "A trusted contact"
        event = repo.add_timeline_event(
            incident_id, incident["userId"],
            TimelineEventCreate(
                clientEventId=f"ack:{incident_id}:{user_id}",
                eventType="EMERGENCY_CONTACT_ACKNOWLEDGED", source="SAFETY_CIRCLE", severity="INFO",
                title=f"{name} is responding", metadata={"contact_name": name},
            ),
            ensure_incident=False,
        )
        return TimelineEventResponse(**event)
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "acknowledge incident")
