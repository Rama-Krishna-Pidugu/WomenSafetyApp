"""Supabase relay for live location: the phone posts its latest fix, the track page / admin map poll it."""
import time
from collections import defaultdict, deque
from datetime import datetime, timezone
from typing import Deque, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Path, Request, Response, status
from pydantic import BaseModel, Field

from app.api.v1.incidents.errors import to_http_error
from app.core.security import get_current_firebase_uid
from app.repositories.incident_repository import get_client
from app.services.system_log import (
    MODULE_TRACKING,
    client_ip,
    log_event,
    should_sample_location_log,
)

router = APIRouter(prefix="/tracking", tags=["Live Tracking"])

TABLE = "live_positions"
SESSION_PATTERN = r"^[A-Za-z0-9_-]{16,128}$"
MAX_WRITES_PER_SECOND = 5
# The track page is unauthenticated (anyone with the session id), so a position must not stay
# retrievable forever: an ended session expires 6 h after its last update, and even a session
# still flagged active expires 24 h after its last update (phone dead / app killed).
INACTIVE_TTL_MS = 6 * 3600 * 1000
ACTIVE_TTL_MS = 24 * 3600 * 1000
_recent_writes: Dict[str, Deque[float]] = defaultdict(deque)


class LivePositionIn(BaseModel):
    session_id: str = Field(..., pattern=SESSION_PATTERN)
    lat: float = Field(..., ge=-90, le=90)
    lng: float = Field(..., ge=-180, le=180)
    accuracy: Optional[float] = None
    speed: Optional[float] = None
    heading: Optional[float] = None
    battery: Optional[int] = Field(None, ge=0, le=100)
    active: bool
    is_sos: Optional[bool] = None
    user_name: Optional[str] = Field(None, max_length=80)


def _check_rate(uid: str) -> None:
    now = time.monotonic()
    window = _recent_writes[uid]
    while window and now - window[0] > 1.0:
        window.popleft()
    if len(window) >= MAX_WRITES_PER_SECOND:
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail="Too many location updates")
    window.append(now)


def _epoch_ms(value) -> int:
    try:
        dt = value if isinstance(value, datetime) else datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return 0
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


@router.post("/live")
def publish_live(payload: LivePositionIn, request: Request, uid: str = Depends(get_current_firebase_uid)):
    _check_rate(uid)
    try:
        db = get_client()
        owner = db.table(TABLE).select("user_id").eq("session_id", payload.session_id).limit(1).execute().data
        if owner and owner[0].get("user_id") != uid:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Session belongs to another user")
        row = {
            "session_id": payload.session_id,
            "user_id": uid,
            "lat": payload.lat,
            "lng": payload.lng,
            "accuracy": payload.accuracy,
            "speed": payload.speed,
            "heading": payload.heading,
            "battery": payload.battery,
            "active": payload.active,
            "is_sos": bool(payload.is_sos),
            "user_name": payload.user_name,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }
        db.table(TABLE).upsert(row, on_conflict="session_id").execute()

        # Structured location logging (sampled or if is_sos)
        if payload.is_sos or should_sample_location_log(f"live-{payload.session_id}", 30.0):
            log_event(
                MODULE_TRACKING,
                "LOCATION_UPDATE_SAVED",
                user_id=uid,
                ip=client_ip(request),
                data={
                    "session_id": payload.session_id,
                    "lat": payload.lat,
                    "lng": payload.lng,
                    "accuracy": payload.accuracy,
                    "battery": payload.battery,
                    "is_sos": payload.is_sos,
                },
            )
    except HTTPException:
        raise
    except Exception as err:
        log_event(
            MODULE_TRACKING,
            "LOCATION_UPDATE_FAILED",
            user_id=uid,
            level="ERROR",
            ip=client_ip(request),
            data={"session_id": payload.session_id, "error": str(err)},
        )
        raise to_http_error(err, "publish live position")
    return {"ok": True}



@router.get("/live/{session_id}")
def read_live(response: Response, session_id: str = Path(..., pattern=SESSION_PATTERN)):
    response.headers["Cache-Control"] = "no-store"
    try:
        rows = get_client().table(TABLE).select("*").eq("session_id", session_id).limit(1).execute().data
    except Exception as err:
        raise to_http_error(err, "read live position")
    if not rows:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown session")
    r = rows[0]
    updated_ms = _epoch_ms(r.get("updated_at"))
    age_ms = int(time.time() * 1000) - updated_ms
    if age_ms > (ACTIVE_TTL_MS if r.get("active") else INACTIVE_TTL_MS):
        raise HTTPException(status_code=status.HTTP_410_GONE, detail="This tracking session has expired")
    return {
        "lat": r["lat"],
        "lng": r["lng"],
        "updatedAt": updated_ms,
        "active": bool(r.get("active")),
        "isSos": bool(r.get("is_sos")),
        "userName": r.get("user_name"),
        "batteryLevel": r.get("battery"),
        "accuracy": r.get("accuracy"),
        "speed": r.get("speed"),
        "heading": r.get("heading"),
    }
