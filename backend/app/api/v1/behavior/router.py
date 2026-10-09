"""Behaviour analysis events (module 18): signals emitted by the phone-side Safe Journey engine."""
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status

from app.api.v1.incidents.errors import to_http_error
from app.core.security import get_current_firebase_uid
from app.repositories.behavior_repository import BehaviorRepository
from app.repositories.journey_repository import JourneyRepository
from app.schemas.behavior import BehaviorEventsIn
from app.schemas.journey import SEVERITIES
from app.services.journey_service import to_iso
from app.services.system_log import MODULE_BEHAVIOR, client_ip, log_event

router = APIRouter(prefix="/behavior", tags=["Behavior Analysis Module"])


@router.post("/events", status_code=status.HTTP_201_CREATED)
def store_events(payload: BehaviorEventsIn, request: Request, uid: str = Depends(get_current_firebase_uid)):
    rows = []
    for ev in payload.events:
        severity = (ev.severity or "INFO").upper()
        if severity not in SEVERITIES:
            raise HTTPException(status_code=422, detail=f"severity must be one of {list(SEVERITIES)}")
        rows.append({**ev.model_dump(exclude={"occurred_at"}), "severity": severity, "occurred_at": to_iso(ev.occurred_at)})
    try:
        # A journey_id must belong to the caller (never attach signals to someone else's journey).
        journeys = JourneyRepository()
        for jid in {r["journey_id"] for r in rows if r.get("journey_id")}:
            if not journeys.get_owned(uid, jid):
                raise HTTPException(status_code=404, detail="Journey not found")
        stored = BehaviorRepository().add_many(uid, rows)
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "store behavior events")
    log_event(MODULE_BEHAVIOR, "BEHAVIOR_EVENTS_STORED", user_id=uid, ip=client_ip(request),
              data={"count": stored, "signals": sorted({r["signal"] for r in rows})[:20]})
    return {"stored": stored}


@router.get("/events")
def list_events(
    journey_id: Optional[str] = Query(None, max_length=128),
    incident_id: Optional[str] = Query(None, max_length=128),
    limit: int = Query(100, ge=1, le=500),
    uid: str = Depends(get_current_firebase_uid),
):
    try:
        rows = BehaviorRepository().list(uid, journey_id, incident_id, limit)
    except Exception as err:
        raise to_http_error(err, "list behavior events")
    return {
        "events": [
            {
                "id": str(r["id"]),
                "signal": r["signal"],
                "score": r.get("score"),
                "severity": r.get("severity"),
                "data": r.get("data"),
                "journey_id": r.get("journey_id"),
                "incident_id": r.get("incident_id"),
                "occurred_at": r.get("occurred_at"),
                "client_event_id": r.get("client_event_id"),
            }
            for r in rows
        ]
    }
