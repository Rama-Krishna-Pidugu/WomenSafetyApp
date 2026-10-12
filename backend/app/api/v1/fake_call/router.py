"""Module 8: Fake Call Generator activity logs router (/api/v1/fake-call/*)."""
from typing import List, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, status

from app.api.v1.incidents.errors import to_http_error
from app.core.security import get_current_firebase_uid
from app.repositories.fake_call_repository import FakeCallRepository
from app.schemas.fake_call import (
    FakeCallBatchCreate,
    FakeCallEventCreate,
    FakeCallLogResponse,
    FakeCallLogsListResponse,
)

router = APIRouter(prefix="/fake-call", tags=["Fake Call Generator"])
repo = FakeCallRepository()


@router.post("/events", response_model=FakeCallLogResponse, status_code=status.HTTP_201_CREATED)
def record_event(
    event: FakeCallEventCreate,
    uid: str = Depends(get_current_firebase_uid),
):
    """Record a single simulated Fake Call event for the authenticated user.
    Server strictly derives and enforces user ownership via token verification.
    """
    try:
        data = event.model_dump() if hasattr(event, "model_dump") else event.dict()
        saved = repo.create_event(user_id=uid, event_data=data)
        return saved
    except Exception as err:
        raise to_http_error(err, "record fake call event")


@router.post("/events/batch", response_model=List[FakeCallLogResponse], status_code=status.HTTP_201_CREATED)
def record_events_batch(
    payload: FakeCallBatchCreate,
    uid: str = Depends(get_current_firebase_uid),
):
    """Record a batch of simulated Fake Call events for the authenticated user."""
    try:
        events_data = [
            ev.model_dump() if hasattr(ev, "model_dump") else ev.dict()
            for ev in payload.events
        ]
        saved_list = repo.create_batch(user_id=uid, events=events_data)
        return saved_list
    except Exception as err:
        raise to_http_error(err, "record fake call events batch")


@router.get("/logs", response_model=FakeCallLogsListResponse)
def list_logs(
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    session_id: Optional[str] = Query(None, max_length=128),
    uid: str = Depends(get_current_firebase_uid),
):
    """List Fake Call activity logs for the authenticated user.
    Cross-user log retrieval is prohibited.
    """
    try:
        rows = repo.list_for_user(user_id=uid, limit=limit, offset=offset, session_id=session_id)
        return {"logs": rows, "total": len(rows)}
    except Exception as err:
        raise to_http_error(err, "list fake call logs")


@router.get("/logs/{log_id}", response_model=FakeCallLogResponse)
def get_log(
    log_id: str,
    uid: str = Depends(get_current_firebase_uid),
):
    """Get a specific Fake Call activity log by ID.
    Users can only retrieve their own logs.
    """
    try:
        row = repo.get_by_id(user_id=uid, log_id=log_id)
        if not row:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Fake call log not found",
            )
        return row
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "retrieve fake call log")
