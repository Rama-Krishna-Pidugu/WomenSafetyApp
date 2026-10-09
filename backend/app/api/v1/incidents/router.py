from typing import List

from fastapi import APIRouter, Depends, HTTPException, status

from app.api.v1.incidents.errors import to_http_error
from app.core.security import get_current_firebase_uid
from app.repositories.incident_repository import IncidentRepository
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
def get_incident_locations(incident_id: str, user_id: str = Depends(get_current_firebase_uid)):
    try:
        locs = IncidentRepository().get_incident_locations(incident_id=incident_id, user_id=user_id)
        return [IncidentLocationResponse(**item) for item in locs]
    except LookupError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Incident not found")
    except PermissionError:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Access denied")
    except Exception as err:
        raise to_http_error(err, "fetch locations")
