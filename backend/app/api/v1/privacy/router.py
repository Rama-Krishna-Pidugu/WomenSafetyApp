"""User-facing transparency: "what happened with my data" and control over admin access (/me/*).

Everything here is scoped to the caller's own uid. The user's activity log is the same
``system_logs`` table admins use for operations, filtered to rows about *this* user, so one
write serves both views. Admin identities and IP addresses are never shown to the user.
"""
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from app.api.v1.incidents.errors import to_http_error
from app.core.security import get_current_firebase_uid
from app.repositories.incident_repository import get_client
from app.services import admin_access
from app.services.system_log import MODULE_LABELS, MODULE_PRIVACY, client_ip, log_event

router = APIRouter(prefix="/me", tags=["Privacy & Activity"])

EVENT_TITLES = {
    "ADMIN_PHOTO_WINDOW_OPENED": "Safety team can view your photos for a short time (emergency)",
    "ADMIN_PHOTO_WINDOW_CLOSED": "Safety team photo access ended",
    "ADMIN_PHOTO_VIEWED": "Safety team viewed a photo from your emergency",
    "ADMIN_USER_STATUS_CHANGED": "Your account status was changed by the safety team",
    "EVIDENCE_DELETED_BY_USER": "You deleted a recording",
    "JOURNEY_ESCALATED": "Your safe journey was escalated",
    "FACE_ENROLLED": "You registered your face",
    "ADMIN_TIMELINE_VIEWED": "Safety team viewed the timeline of your emergency",
    "ADMIN_INCIDENT_RESPONSE": "Safety team updated the response to your emergency",
}
_SAFE_DATA_KEYS = ("incident_id", "journey_id", "kind", "stage", "route", "status", "minutes", "why")


def _actor_kind(row: Dict[str, Any], uid: str) -> str:
    actor = row.get("actor")
    if not actor or actor == uid:
        return "you"
    return "system" if actor == "system" else "safety_team"


def _title(row: Dict[str, Any]) -> str:
    event = row.get("event") or ""
    if event in EVENT_TITLES:
        return EVENT_TITLES[event]
    if event.startswith("API_"):
        method = event[4:]
        verb = {"POST": "Created or sent", "PUT": "Updated", "PATCH": "Updated", "DELETE": "Deleted", "GET": "Viewed"}.get(
            method, method.title()
        )
        route = (row.get("data") or {}).get("route", "")
        return f"{verb}: {route}" if route else verb
    return event.replace("_", " ").capitalize()


def _public_row(row: Dict[str, Any], uid: str) -> Dict[str, Any]:
    data = row.get("data") or {}
    return {
        "id": row.get("id"),
        "at": row.get("created_at"),
        "module": row.get("module"),
        "module_label": MODULE_LABELS.get(int(row.get("module") or 0), "Other"),
        "level": row.get("level"),
        "title": _title(row),
        "by": _actor_kind(row, uid),
        "details": {k: data[k] for k in _SAFE_DATA_KEYS if k in data},
    }


@router.get("/activity")
def my_activity(
    module: Optional[int] = Query(None, ge=0, le=999),
    limit: int = Query(50, ge=1, le=200),
    before: Optional[str] = Query(None, max_length=40),
    uid: str = Depends(get_current_firebase_uid),
):
    try:
        q = get_client().table("system_logs").select("*").eq("user_id", uid)
        if module is not None:
            q = q.eq("module", module)
        if before:
            q = q.lt("created_at", before)
        rows = q.order("created_at", desc=True).limit(limit).execute().data or []
    except Exception as err:
        raise to_http_error(err, "load activity")
    return {"activity": [_public_row(r, uid) for r in rows], "modules": MODULE_LABELS}


@router.get("/privacy")
def my_privacy(uid: str = Depends(get_current_firebase_uid)):
    try:
        grants: List[Dict[str, Any]] = admin_access.list_open_grants_for_user(uid)
    except Exception as err:
        raise to_http_error(err, "load privacy status")
    return {
        "admin_access": [
            {"incident_id": g["incident_id"], "scope": g["scope"], "expires_at": g["expires_at"], "reason": g["reason"]}
            for g in grants
        ],
        "promises": [
            "Your face is stored only as a mathematical template, never as a photo.",
            "The safety team cannot see your face data, video or audio.",
            "Photos are viewable by the safety team only when the monitor escalates your journey to SOS, "
            "only for 15 minutes, and every view appears in your activity log.",
            "You can delete any recording at any time.",
        ],
    }


@router.post("/privacy/revoke/{incident_id}")
def revoke_admin_access(incident_id: str, request: Request, uid: str = Depends(get_current_firebase_uid)):
    """End safety-team photo access for an incident right now."""
    if not any(g["incident_id"] == incident_id for g in admin_access.list_open_grants_for_user(uid)):
        raise HTTPException(status_code=404, detail="No active access for that incident")
    closed = admin_access.revoke_for_incident(incident_id, user_id=uid, by=uid, why="revoked by user")
    log_event(MODULE_PRIVACY, "ADMIN_ACCESS_REVOKED_BY_USER", user_id=uid, actor=uid, ip=client_ip(request),
              data={"incident_id": incident_id})
    return {"revoked": closed}
