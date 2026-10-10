"""Single source of truth for grouping incident timeline events (module 19) into categories, and for
deriving the summary / current response status shown to the user and (redacted) to the safety team.
"""
import re
from datetime import datetime
from typing import Any, Dict, Iterable, List, Optional

CATEGORIES = ("sos", "location", "call", "message", "recording", "response", "journey", "other")

_EXACT = {
    "INCIDENT_CREATED": "sos",
    "SOS_ESCALATED": "sos",
    "CHAT_DISTRESS_DETECTED": "sos",
    "HIGH_RISK_DETECTED": "sos",
    "CALL_INITIATED": "call",
    "EMERGENCY_CALL_INITIATED": "call",
    "EMERGENCY_SERVICE_CONTACTED": "call",
    "SMS_SENT": "message",
    "EMERGENCY_SMS_SENT": "message",
    "LIVE_LOCATION_SMS_SENT": "message",
    "CONTACTS_NOTIFIED": "message",
    "EMERGENCY_CONTACT_NOTIFIED": "message",
    "PUSH_NOTIFICATION_SENT": "message",
    "PHOTO_CAPTURED": "recording",
    "LOCATION_UPDATED": "location",
    "LOCATION_SIGNAL_WEAK": "location",
    "LOCATION_LOST": "location",
    "ROUTE_DEVIATION": "location",
    "EMERGENCY_CONTACT_ACKNOWLEDGED": "response",
}
_PREFIXES = (
    ("SOS_", "sos"),
    ("INCIDENT_", "response"),  # status transitions: INCIDENT_ACTIVE / ESCALATED / RESOLVED / CLOSED / CANCELLED
    ("TEAM_", "response"),
    ("JOURNEY_", "journey"),
    ("LIVE_SHARING_", "location"),
    ("LIVE_LOCATION_", "location"),
    ("GPS_", "location"),
    ("AUDIO_", "recording"),
    ("VIDEO_", "recording"),
    ("EVIDENCE_", "recording"),
    ("CALL_", "call"),
    ("SMS_", "message"),
    ("MESSAGE_", "message"),
)

# Status transitions that the response status chip is derived from (latest wins).
_RESPONSE_STATUS = {
    "INCIDENT_CREATED": "active",
    "SOS_ACTIVATED": "active",
    "INCIDENT_ACTIVE": "active",
    "INCIDENT_ESCALATED": "escalated",
    "SOS_ESCALATED": "escalated",
    "CONTACTS_NOTIFIED": "contacts_notified",
    "EMERGENCY_CONTACT_NOTIFIED": "contacts_notified",
    "EMERGENCY_CONTACT_ACKNOWLEDGED": "contact_acknowledged",
    "TEAM_ACKNOWLEDGED": "team_acknowledged",
    "TEAM_DISPATCHED": "team_dispatched",
    "TEAM_RESOLVED": "resolved",
    "INCIDENT_RESOLVED": "resolved",
    "INCIDENT_CLOSED": "resolved",
    "INCIDENT_CANCELLED": "cancelled",
    "SOS_CANCELLED": "cancelled",
}
_TERMINAL = {"resolved", "cancelled"}
_RANK = {"active": 1, "contacts_notified": 2, "contact_acknowledged": 3, "escalated": 3,
         "team_acknowledged": 4, "team_dispatched": 5}

RESPONSE_STATUS_LABELS = {
    "active": "SOS active",
    "contacts_notified": "Contacts notified",
    "contact_acknowledged": "A contact is responding",
    "escalated": "Escalated",
    "team_acknowledged": "Safety team has seen it",
    "team_dispatched": "Help dispatched",
    "resolved": "Resolved",
    "cancelled": "Cancelled",
    "unknown": "No response recorded",
}

TEAM_RESPONSES = {"TEAM_ACKNOWLEDGED", "TEAM_DISPATCHED", "TEAM_RESOLVED"}
LIVE_STATUSES = {"CREATED", "ACTIVE", "ESCALATED"}
RECORDING_KINDS = {"AUDIO": "audio", "VIDEO": "video", "PHOTO": "photo"}


def categorize(event_type: str, source: Optional[str] = None) -> str:
    et = (event_type or "").upper()
    if et in _EXACT:
        return _EXACT[et]
    for prefix, cat in _PREFIXES:
        if et.startswith(prefix):
            return cat
    if (source or "").upper() == "JOURNEY":
        return "journey"
    return "other"


def recording_kind(event_type: str) -> Optional[str]:
    et = (event_type or "").upper()
    for prefix, kind in RECORDING_KINDS.items():
        if et.startswith(prefix + "_"):
            return kind
    return None


def _ts(value: Any) -> Optional[datetime]:
    if isinstance(value, datetime):
        return value
    if not value:
        return None
    try:
        return datetime.fromisoformat(re.sub(r"Z$", "+00:00", str(value)))
    except ValueError:
        return None


def response_status(events: Iterable[Dict[str, Any]], incident_status: Optional[str] = None) -> str:
    """Latest meaningful state: terminal states win; otherwise the furthest progress reached."""
    status = "unknown"
    for e in sorted(events, key=lambda x: str(x.get("serverTimestamp") or x.get("createdAt") or "")):
        s = _RESPONSE_STATUS.get(str(e.get("eventType") or "").upper())
        if not s:
            continue
        if s in _TERMINAL:
            status = s
        elif status in _TERMINAL:
            status = s  # re-opened
        elif _RANK.get(s, 0) >= _RANK.get(status, 0):
            status = s
    inc = (incident_status or "").upper()
    if inc in ("RESOLVED", "CLOSED"):
        return "resolved"
    if inc == "CANCELLED":
        return "cancelled"
    if status == "unknown" and inc in LIVE_STATUSES:
        return "escalated" if inc == "ESCALATED" else "active"
    return status


def build_summary(
    incident: Dict[str, Any], events: List[Dict[str, Any]], gps_points: int, first_gps: Any = None, last_gps: Any = None
) -> Dict[str, Any]:
    """Counts + timing for one incident. `events` are _to_event_dict rows; contains no free text."""
    counts = {"sos": 0, "location": 0, "call": 0, "message": 0, "recording": 0, "response": 0, "journey": 0, "other": 0}
    rec = {"audio": 0, "video": 0, "photo": 0}
    categories: Dict[str, str] = {}
    stamps: List[datetime] = []
    sos_time = None
    for e in events:
        et = str(e.get("eventType") or "")
        cat = categorize(et, e.get("source"))
        categories[et] = cat
        counts[cat] += 1
        kind = recording_kind(et)
        # started/stopped/uploaded are lifecycle steps of one recording: count a recording once, on upload
        # (photos on capture); fall back to "stopped" when no upload event exists.
        if kind and (et.endswith("_UPLOADED") or et == "PHOTO_CAPTURED"):
            rec[kind] += 1
        t = _ts(e.get("serverTimestamp") or e.get("createdAt"))
        if t:
            stamps.append(t)
        if et in ("SOS_ACTIVATED", "SOS_TRIGGERED", "INCIDENT_CREATED") and t and (sos_time is None or t < sos_time):
            sos_time = t
    for kind in ("audio", "video"):
        if rec[kind] == 0:
            rec[kind] = sum(1 for e in events if str(e.get("eventType") or "").upper() == f"{kind.upper()}_RECORDING_STOPPED")
    started = _ts(incident.get("startedAt")) or (min(stamps) if stamps else None)
    ended = _ts(incident.get("endedAt"))
    last = ended or (max(stamps) if stamps else started)
    duration = int((last - started).total_seconds()) if started and last else 0
    return {
        "incident_id": incident["id"],
        "status": incident.get("status"),
        "response_status": response_status(events, incident.get("status")),
        "sos_time": (sos_time or started).isoformat() if (sos_time or started) else None,
        "first_event_at": min(stamps).isoformat() if stamps else None,
        "last_event_at": max(stamps).isoformat() if stamps else None,
        "duration_seconds": max(duration, 0),
        "counts": {
            "events": len(events),
            "gps_points": gps_points,
            "calls": counts["call"],
            "messages": counts["message"],
            "recordings": rec,
            "by_category": counts,
        },
        "gps": {
            "points": gps_points,
            "first_at": _iso(first_gps),
            "last_at": _iso(last_gps),
        },
        "categories": categories,
    }


def _iso(value: Any) -> Optional[str]:
    return value.isoformat() if isinstance(value, datetime) else (str(value) if value else None)
