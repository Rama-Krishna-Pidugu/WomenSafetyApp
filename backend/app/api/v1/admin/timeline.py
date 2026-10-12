"""Safety-team view of an incident timeline (module 19 x module 20), redacted by design.

The safety team sees THAT things happened and when, never the personal content: no message bodies,
phone numbers, names, recording keys/URLs, and no coordinates unless the incident is live (coarse
2-decimal otherwise). Every view is logged against the data subject so it shows in their own
activity log (GET /api/v1/me/activity).
"""
from typing import Any, Dict, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from app.api.v1.admin.router import require_admin
from app.api.v1.incidents.errors import to_http_error
from app.repositories.incident_repository import IncidentRepository
from app.schemas.incident import TimelineEventCreate
from app.core.security import client_ip
from app.services.system_log import MODULE_ADMIN, log_event
from app.services.timeline_categories import (
    LIVE_STATUSES,
    RESPONSE_STATUS_LABELS,
    build_summary,
    categorize,
)

router = APIRouter(prefix="/admin", tags=["Admin Module"])

MAX_TRAIL_POINTS = 200

# Titles are canonical (never the user's free text, which can hold names or places).
_TITLES = {
    "INCIDENT_CREATED": "Incident created",
    "SOS_TRIGGERED": "SOS triggered",
    "SOS_ACTIVATED": "SOS activated",
    "SOS_CANCELLED": "SOS cancelled",
    "SOS_ESCALATED": "SOS escalated",
    "CALL_INITIATED": "Emergency call placed",
    "EMERGENCY_CALL_INITIATED": "Emergency call placed",
    "SMS_SENT": "Message sent to contacts",
    "EMERGENCY_SMS_SENT": "Message sent to contacts",
    "CONTACTS_NOTIFIED": "Contacts notified",
    "EMERGENCY_CONTACT_ACKNOWLEDGED": "A contact acknowledged",
    "AUDIO_RECORDING_STARTED": "Audio recording started",
    "AUDIO_RECORDING_STOPPED": "Audio recording stopped",
    "AUDIO_UPLOADED": "Audio saved",
    "VIDEO_RECORDING_STARTED": "Video recording started",
    "VIDEO_RECORDING_STOPPED": "Video recording stopped",
    "VIDEO_UPLOADED": "Video saved",
    "PHOTO_CAPTURED": "Photo captured",
    "LIVE_SHARING_STARTED": "Live sharing started",
    "LIVE_SHARING_STOPPED": "Live sharing stopped",
    "LOCATION_UPDATED": "Location updated",
    "TEAM_ACKNOWLEDGED": "Safety team acknowledged",
    "TEAM_DISPATCHED": "Help dispatched",
    "TEAM_RESOLVED": "Resolved by safety team",
}


def _title(event_type: str) -> str:
    return _TITLES.get(event_type) or event_type.replace("_", " ").capitalize()


def _coarse(value: Any, live: bool) -> Any:
    if value is None or live:
        return value
    try:
        return round(float(value), 2)
    except (TypeError, ValueError):
        return None


def redact_event(e: Dict[str, Any]) -> Dict[str, Any]:
    et = str(e.get("eventType") or "")
    return {
        "id": e["id"],
        "event_type": et,
        "category": categorize(et, e.get("source")),
        "title": _title(et),
        "severity": e.get("severity") or "INFO",
        "at": e.get("serverTimestamp") or e.get("createdAt"),
    }


@router.get("/incidents/{incident_id}/timeline")
def admin_incident_timeline(incident_id: str, request: Request, admin_uid: str = Depends(require_admin)):
    repo = IncidentRepository()
    try:
        incident = repo.get_incident_any(incident_id)
        if not incident:
            raise HTTPException(status_code=404, detail="Incident not found")
        events = repo.get_timeline_any(incident_id)
        stats = repo.location_stats(incident_id)
        live = (incident.get("status") or "").upper() in LIVE_STATUSES
        trail = repo.get_incident_locations(incident_id, None, limit=MAX_TRAIL_POINTS, newest_first=True)
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "load incident timeline")

    summary = build_summary(incident, events, stats["count"], stats["first_at"], stats["last_at"])
    out_events = [redact_event(e) for e in events]
    recordings: Dict[str, int] = dict(summary["counts"]["recordings"])  # kind + count only
    result = {
        "incident_id": incident_id,
        "live": live,
        "status": incident.get("status"),
        "response_status": summary["response_status"],
        "response_label": RESPONSE_STATUS_LABELS.get(summary["response_status"], summary["response_status"]),
        "started_at": incident.get("startedAt"),
        "ended_at": incident.get("endedAt"),
        "duration_seconds": summary["duration_seconds"],
        "counts": {
            "events": len(out_events),
            "calls": summary["counts"]["calls"],
            "messages": summary["counts"]["messages"],
            "gps_points": stats["count"],
            "by_category": summary["counts"]["by_category"],
        },
        "recordings": recordings,
        "events": out_events,
        "gps": {
            "points": stats["count"],
            "first_at": stats["first_at"],
            "last_at": stats["last_at"],
            "precision": "exact" if live else "coarse",
            "trail": [
                {"lat": _coarse(p["latitude"], live), "lng": _coarse(p["longitude"], live), "at": p["timestamp"]}
                for p in reversed(trail)
            ],
        },
    }
    log_event(MODULE_ADMIN, "ADMIN_TIMELINE_VIEWED", user_id=incident["userId"], actor=admin_uid,
              ip=client_ip(request), data={"incident_id": incident_id, "count": len(out_events)})
    return result


class TeamResponse(BaseModel):
    status: Literal["ACKNOWLEDGED", "DISPATCHED", "RESOLVED"]


@router.post("/incidents/{incident_id}/response", status_code=201)
def admin_record_response(
    incident_id: str, body: TeamResponse, request: Request, admin_uid: str = Depends(require_admin)
):
    """The safety team records where they are with this incident; shows up as response status."""
    repo = IncidentRepository()
    try:
        incident = repo.get_incident_any(incident_id)
        if not incident:
            raise HTTPException(status_code=404, detail="Incident not found")
        event_type = f"TEAM_{body.status}"
        repo.add_timeline_event(
            incident_id, incident["userId"],
            TimelineEventCreate(
                clientEventId=f"team:{incident_id}:{body.status}",
                eventType=event_type, source="SAFETY_TEAM",
                severity="INFO", title=_title(event_type),
            ),
            ensure_incident=False,
        )
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "record response")
    log_event(MODULE_ADMIN, "ADMIN_INCIDENT_RESPONSE", user_id=incident["userId"], actor=admin_uid,
              ip=client_ip(request), data={"incident_id": incident_id, "status": body.status})
    return {"incident_id": incident_id, "event_type": event_type}
