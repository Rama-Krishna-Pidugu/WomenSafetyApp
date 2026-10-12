"""Authenticated side of the stable short links: create a link, ask for the current base URL.

The public redirect ``GET /t/{code}`` lives in app/api/tracking.py (no auth).
"""
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, Request, status
from pydantic import BaseModel, Field

from app.api.v1.incidents.errors import to_http_error
from app.core.security import get_current_firebase_uid
from app.repositories.tracking_link_repository import DEFAULT_TTL_HOURS, MAX_TTL_HOURS, TrackingLinkRepository
from app.services.base_url import resolve_base_url
from app.core.security import client_ip
from app.services.system_log import MODULE_TRACKING, log_event

router = APIRouter(prefix="/tracking", tags=["Tracking Links"])


class TrackingLinkCreate(BaseModel):
    session_id: str = Field(..., pattern=r"^[A-Za-z0-9_-]{16,128}$")
    journey_id: Optional[str] = Field(None, max_length=128)
    incident_id: Optional[str] = Field(None, max_length=128)
    ttl_hours: int = Field(DEFAULT_TTL_HOURS, ge=1, le=MAX_TTL_HOURS)


class TrackingLinkResponse(BaseModel):
    code: str
    url: str
    expires_at: str


def build_link_url(base: str, code: str) -> str:
    return f"{base}/t/{code}"


@router.post("/links", response_model=TrackingLinkResponse, status_code=status.HTTP_201_CREATED)
def create_link(payload: TrackingLinkCreate, request: Request, uid: str = Depends(get_current_firebase_uid)):
    try:
        row = TrackingLinkRepository().create_or_get(
            uid, payload.session_id, payload.journey_id, payload.incident_id, payload.ttl_hours
        )
    except Exception as err:
        raise to_http_error(err, "create tracking link")
    log_event(MODULE_TRACKING, "TRACKING_LINK_CREATED", user_id=uid, ip=client_ip(request),
              data={"journey_id": payload.journey_id, "incident_id": payload.incident_id})
    return TrackingLinkResponse(
        code=row["code"],
        url=build_link_url(resolve_base_url(request), row["code"]),
        expires_at=str(row["expires_at"]),
    )


@router.get("/base-url")
def get_base_url(request: Request, _uid: str = Depends(get_current_firebase_uid)):
    return {"base_url": resolve_base_url(request)}
