"""Administrative API (module 20). Admin = uid in env ADMIN_UIDS or an active admin_users row,
proven by a short-lived admin-scoped token from POST /admin/auth/login (see auth.py).

Response shapes match what frontend/src/data/admin.ts already expects (``{overview}``, ``{users}``,
``{health}``, ``{hotspots}``, analytics object). Every call writes a system_logs row (actor = uid).
"""
import os
import time
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Set

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field

from app.api.v1.incidents.errors import to_http_error
from app.core.config import settings
from app.core.logging import logger
from app.api.v1.admin.auth import admin_uids, auth_router, is_admin_uid, require_admin  # noqa: F401
from app.repositories.incident_repository import get_client
from app.core.security import client_ip
from app.services.system_log import MODULE_ADMIN, log_event

router = APIRouter(prefix="/admin", tags=["Admin Module"])
router.include_router(auth_router)

INCIDENT_STATUS_OUT = {
    "CREATED": "active", "ACTIVE": "active", "ESCALATED": "active",
    "RESOLVED": "resolved", "CLOSED": "resolved", "CANCELLED": "cancelled",
}
INCIDENT_STATUS_IN = {
    "active": ["CREATED", "ACTIVE", "ESCALATED"], "resolved": ["RESOLVED", "CLOSED"],
    "cancelled": ["CANCELLED"], "under_review": [],
}


PHOTO_URL_MAX_SECONDS = 120


def _photo_url_ttl(grant: Dict[str, Any]) -> int:
    """Presigned photo URLs never outlive the emergency window (and never exceed 2 minutes)."""
    try:
        end = datetime.fromisoformat(str(grant["expires_at"]).replace("Z", "+00:00"))
        if end.tzinfo is None:
            end = end.replace(tzinfo=timezone.utc)
        left = int((end - datetime.now(timezone.utc)).total_seconds())
    except Exception:  # noqa: BLE001
        left = PHOTO_URL_MAX_SECONDS
    return max(1, min(left, PHOTO_URL_MAX_SECONDS))


def _iso_ago(**kw) -> str:
    return (datetime.now(timezone.utc) - timedelta(**kw)).isoformat()


def _count(table: str, *, build=None) -> int:
    try:
        q = get_client().table(table).select("id", count="exact")
        if build:
            q = build(q)
        res = q.limit(1).execute()
        return int(res.count if res.count is not None else len(res.data or []))
    except Exception as err:  # noqa: BLE001 - one missing table must not break the dashboard
        logger.warning(f"admin count({table}) failed: {err}")
        return 0


PAGE_SIZE = 1000  # PostgREST silently truncates a response at 1000 rows (default max-rows)


def paged_rows(table: str, columns: str, build=None, cap: int = 20000) -> tuple:
    """Select every matching row by paging with range() (a bare .limit(50000) is silently cut to
    1000 by PostgREST). Returns (rows, truncated); truncated=True only if `cap` rows were reached
    and more may exist. Ordered by id so pages are stable."""
    rows: List[Dict[str, Any]] = []
    start = 0
    while len(rows) < cap:
        q = get_client().table(table).select(columns)
        if build:
            q = build(q)
        page = q.order("id").range(start, start + PAGE_SIZE - 1).execute().data or []
        rows.extend(page)
        if len(page) < PAGE_SIZE:
            return rows[:cap], False
        start += PAGE_SIZE
    return rows[:cap], True


def _mask_phone(phone: Optional[str]) -> Optional[str]:
    digits = "".join(ch for ch in (phone or "") if ch.isdigit())
    return f"••••{digits[-2:]}" if len(digits) >= 2 else None


def _coarse(value: Any, active: bool) -> Any:
    """Exact coordinates only while an incident is live (needed to dispatch help); ~1 km otherwise."""
    if value is None or active:
        return value
    try:
        return round(float(value), 2)
    except (TypeError, ValueError):
        return None


def _profile(row: Dict[str, Any], admins: Set[str]) -> Dict[str, Any]:
    return {
        "id": str(row["id"]),
        "full_name": row.get("full_name"),
        # Data minimisation: the safety team does not need a user's number or medical details.
        "phone": _mask_phone(row.get("phone")),
        "blood_group": None,
        "is_admin": row.get("firebase_uid") in admins,
        "status": "suspended" if row.get("is_active") is False else "active",
        "created_at": row.get("created_at"),
        "last_active_at": row.get("updated_at"),
    }


def _incident(row: Dict[str, Any]) -> Dict[str, Any]:
    live = INCIDENT_STATUS_OUT.get(row.get("status", ""), "active") == "active"
    return {
        "id": row["id"],
        "user_id": row.get("user_id"),
        "type": "sos",
        "status": INCIDENT_STATUS_OUT.get(row.get("status", ""), "active"),
        "severity": row.get("danger_score") or 0,
        "lat": _coarse(row.get("latitude"), live),
        "lng": _coarse(row.get("longitude"), live),
        "address": row.get("destination_name") if live else None,
        "started_at": row.get("started_at"),
        "resolved_at": row.get("ended_at"),
        "response_time_seconds": None,
    }


@router.get("/overview")
def overview(_admin: str = Depends(require_admin)):
    try:
        client = get_client()
        week, day = _iso_ago(days=7), _iso_ago(hours=24)
        total_users = _count("users")
        total_incidents = _count("safety_incidents")
        active_incidents = _count("safety_incidents", build=lambda q: q.in_("status", ["CREATED", "ACTIVE", "ESCALATED"]))
        total_evidence = _count("incident_evidence", build=lambda q: q.eq("status", "uploaded"))
        storage_truncated = False
        try:
            sizes, storage_truncated = paged_rows("incident_evidence", "id,size_bytes",
                                                  lambda q: q.eq("status", "uploaded"), cap=100000)
            storage_bytes = sum(int(r.get("size_bytes") or 0) for r in sizes)
        except Exception as err:  # noqa: BLE001
            logger.warning(f"admin overview storage sum failed: {err}")
            storage_bytes = 0
        avg_resp, responded = avg_response_seconds(days=30)
        try:
            live_board, stale_board = build_sos_board(min_age_seconds=0)
        except Exception as err:  # noqa: BLE001 - fall back to the raw count
            logger.warning(f"admin overview board failed: {err}")
            live_board, stale_board = None, None
        data = {
            # shape consumed by frontend/src/data/admin.ts (AdminOverview)
            "total_users": total_users,
            "active_users_7d": _count("users", build=lambda q: q.gte("updated_at", week)),
            "suspended_users": _count("users", build=lambda q: q.eq("is_active", False)),
            "total_incidents": total_incidents,
            # Only incidents with recent activity count as active; stuck/abandoned ones are listed separately.
            "active_incidents": len(live_board) if live_board is not None else active_incidents,
            "active_incidents_all": active_incidents,
            "active_incidents_stale": len(stale_board) if stale_board is not None else None,
            # Seconds from incident start to the first human acknowledgement (contact ack / safety team),
            # averaged over the last 30 days. null = no incident in that window has been acknowledged yet
            # (NOT zero): there is nothing to average.
            "avg_response_seconds": avg_resp,
            "avg_response_incidents": responded,
            "total_evidence": total_evidence,
            "storage_bytes_used": storage_bytes,
            "storage_bytes_truncated": storage_truncated,
            # extra fields from the design contract
            "users": total_users,
            "active_journeys": _count("journeys", build=lambda q: q.eq("status", "ACTIVE")),
            "incidents_24h": _count("safety_incidents", build=lambda q: q.gte("created_at", day)),
            "evidence_count": total_evidence,
            "notifications_24h": _count("notifications", build=lambda q: q.gte("created_at", day)),
        }
    except Exception as err:
        raise to_http_error(err, "load admin overview")
    return {**data, "overview": data}


@router.get("/incidents")
def incidents(
    status: Optional[str] = Query(None, max_length=20),
    limit: int = Query(100, ge=1, le=500),
    _admin: str = Depends(require_admin),
):
    try:
        q = get_client().table("safety_incidents").select("*")
        if status:
            wanted = INCIDENT_STATUS_IN.get(status.lower(), [status.upper()])
            if not wanted:
                return {"incidents": []}
            q = q.in_("status", wanted)
        rows = q.order("created_at", desc=True).limit(limit).execute().data or []
    except Exception as err:
        raise to_http_error(err, "list incidents")
    return {"incidents": [_incident(r) for r in rows]}


SOS_ALERT_CONTACTS = 3
RESPONSE_EVENTS = ("EMERGENCY_CONTACT_ACKNOWLEDGED", "TEAM_ACKNOWLEDGED", "TEAM_DISPATCHED")
ACTIVE_STATUSES = INCIDENT_STATUS_IN["active"]


def sos_stale_minutes() -> int:
    """Incidents with no activity for this long are 'stale' (default 30 min, env SOS_STALE_MINUTES)."""
    try:
        return max(1, int(os.environ.get("SOS_STALE_MINUTES", "30")))
    except ValueError:
        return 30


def _parse_ts(value: Any) -> Optional[datetime]:
    try:
        ts = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return ts if ts.tzinfo else ts.replace(tzinfo=timezone.utc)


def _chunks(items: List[Any], n: int = 50):
    for i in range(0, len(items), n):
        yield items[i:i + n]


def _later(a: Optional[datetime], b: Optional[datetime]) -> Optional[datetime]:
    return max([x for x in (a, b) if x], default=None)


def avg_response_seconds(days: int = 30) -> tuple:
    """(average seconds from incident start to first acknowledgement, number of incidents averaged).
    (None, 0) when nothing has been acknowledged. Paged, so it is not capped at 1000 rows."""
    since = _iso_ago(days=days)
    try:
        incidents, _ = paged_rows("safety_incidents", "id,started_at,created_at", lambda q: q.gte("created_at", since))
        events, _ = paged_rows("incident_timeline_events", "id,incident_id,event_type,server_timestamp",
                               lambda q: q.gte("created_at", since).in_("event_type", list(RESPONSE_EVENTS)))
    except Exception as err:  # noqa: BLE001
        logger.warning(f"avg_response_seconds failed: {err}")
        return None, 0
    started = {r["id"]: _parse_ts(r.get("started_at") or r.get("created_at")) for r in incidents if r.get("id")}
    first: Dict[str, datetime] = {}
    for e in events:
        t, iid = _parse_ts(e.get("server_timestamp")), e.get("incident_id")
        if t and iid in started and (iid not in first or t < first[iid]):
            first[iid] = t
    waits = [(t - started[i]).total_seconds() for i, t in first.items() if started.get(i) and t >= started[i]]
    return (round(sum(waits) / len(waits)) if waits else None), len(waits)


def build_sos_board(min_age_seconds: int = 10) -> tuple:
    """(live, stale) lists of alert dicts for incidents still in an active status.

    An incident is LIVE only when its latest activity (the newest of the incident's updated_at, the latest
    live_positions.updated_at for its tracking session or the same user's positions since it started,
    and the latest timeline event) is within SOS_STALE_MINUTES. Everything else is STALE (typically a test
    or abandoned incident that was never closed); close it with POST /admin/incidents/{id}/close.
    """
    client = get_client()
    now = datetime.now(timezone.utc)
    cutoff = now - timedelta(minutes=sos_stale_minutes())
    rows, _ = paged_rows("safety_incidents", "*", lambda q: q.in_("status", ACTIVE_STATUSES), cap=2000)
    rows.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
    rows = rows[:400]

    incident_ids = [r["id"] for r in rows]
    uids = sorted({r["user_id"] for r in rows if r.get("user_id")})

    sessions_by_incident: Dict[str, set] = defaultdict(set)
    positions_by_user: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    recent_event: Dict[str, datetime] = {}
    users_by_uid: Dict[str, Dict[str, Any]] = {}
    contacts_by_user: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for chunk in _chunks(incident_ids):
        try:
            links = client.table("tracking_links").select("incident_id,session_id").in_("incident_id", chunk).execute().data or []
            for link in links:
                sessions_by_incident[link["incident_id"]].add(link["session_id"])
        except Exception as err:  # noqa: BLE001 - optional table
            logger.warning(f"admin board tracking_links lookup failed: {err}")
        try:
            evs, _ = paged_rows("incident_timeline_events", "id,incident_id,server_timestamp",
                                lambda q, c=chunk: q.in_("incident_id", c).gte("server_timestamp", cutoff.isoformat()),
                                cap=5000)
            for e in evs:
                t = _parse_ts(e.get("server_timestamp"))
                if t and (e["incident_id"] not in recent_event or t > recent_event[e["incident_id"]]):
                    recent_event[e["incident_id"]] = t
        except Exception as err:  # noqa: BLE001
            logger.warning(f"admin board timeline lookup failed: {err}")
    for chunk in _chunks(uids):
        try:
            for p in client.table("live_positions").select("*").in_("user_id", chunk).execute().data or []:
                positions_by_user[p["user_id"]].append(p)
        except Exception as err:  # noqa: BLE001
            logger.warning(f"admin board live_positions lookup failed: {err}")
        try:
            for u in client.table("users").select("*").in_("firebase_uid", chunk).execute().data or []:
                users_by_uid[u["firebase_uid"]] = u
        except Exception as err:  # noqa: BLE001
            logger.warning(f"admin board users lookup failed: {err}")
    user_ids = [u["id"] for u in users_by_uid.values() if u.get("id")]
    for chunk in _chunks(user_ids):
        try:
            found = client.table("emergency_contacts").select("*").in_("user_id", chunk).order("priority", desc=False).execute().data or []
            for c in found:
                if c.get("is_active") is not False:
                    contacts_by_user[c["user_id"]].append(c)
        except Exception as err:  # noqa: BLE001
            logger.warning(f"admin board contacts lookup failed: {err}")

    live: List[Dict[str, Any]] = []
    stale: List[Dict[str, Any]] = []
    for row in rows:
        started = _parse_ts(row.get("started_at") or row.get("created_at"))
        if started is None:
            continue
        age = (now - started).total_seconds()
        if min_age_seconds > 0 and age < min_age_seconds:
            continue
        iid = row["id"]
        linked = sessions_by_incident.get(iid, set())
        positions = [p for p in positions_by_user.get(row.get("user_id"), [])
                     if p.get("session_id") in linked or (_parse_ts(p.get("updated_at")) or started) >= started]
        positions.sort(key=lambda p: str(p.get("updated_at") or ""), reverse=True)
        best_pos = positions[0] if positions else None
        pos_at = _parse_ts(best_pos.get("updated_at")) if best_pos else None
        activity = _later(_later(_later(_parse_ts(row.get("updated_at")), started), pos_at), recent_event.get(iid))
        is_stale = activity is None or activity < cutoff

        if best_pos:
            lat, lng, source = best_pos.get("lat"), best_pos.get("lng"), "live"
        elif row.get("latitude") is not None and row.get("longitude") is not None:
            lat, lng, source = row.get("latitude"), row.get("longitude"), "incident"
        else:
            lat = lng = source = None
        user = users_by_uid.get(row.get("user_id"))
        contacts = contacts_by_user.get(user["id"], [])[:SOS_ALERT_CONTACTS] if user else []
        alert = {
            "incident_id": iid,
            "status": INCIDENT_STATUS_OUT.get(row.get("status", ""), "active"),
            "trigger": row.get("trigger_type"),
            "trigger_type": row.get("trigger_type"),
            "started_at": row.get("started_at") or row.get("created_at"),
            "active_seconds": int(age),
            "age_seconds": int(age),
            "last_activity_at": activity.isoformat() if activity else None,
            "stale": bool(is_stale),
            "lat": lat,
            "lng": lng,
            "location_source": source,
            "danger_score": row.get("danger_score") or 0,
            "user": {
                "id": str(user["id"]),
                "full_name": user.get("full_name"),
                "phone": user.get("phone"),
                "blood_group": user.get("blood_group"),
            } if user else None,
            "contacts": [
                {"name": c.get("name"), "phone": c.get("phone"), "relationship": c.get("relationship"),
                 "priority": c.get("priority"), "primary": i < 2}
                for i, c in enumerate(contacts)
            ],
        }
        (stale if is_stale else live).append(alert)
    live.sort(key=lambda a: a["last_activity_at"] or "", reverse=True)
    stale.sort(key=lambda a: a["last_activity_at"] or "", reverse=True)
    return live, stale


@router.get("/sos-alerts")
def sos_alerts(
    min_age_seconds: int = Query(10, ge=0, le=3600),
    include_stale: bool = Query(False),
    _admin: str = Depends(require_admin),
):
    """Live SOS board: incidents that are ACTIVE and show activity (incident update, live position or
    timeline event) within SOS_STALE_MINUTES (default 30), older than min_age_seconds (so an accidental
    trigger cancelled right away never reaches the admin), with the user's details and their top 3
    emergency contacts by priority (the first two are the primary contacts).

    "alerts" holds only live rows (stale=false). Active-but-quiet incidents are counted in "stale_count"
    and, with ?include_stale=true, listed in "stale_alerts" (stale=true) so the UI can collapse them;
    close one via POST /admin/incidents/{id}/close.

    Unlike the masked user list, the full phone numbers are returned: the safety team needs them to
    dispatch help. Every read is audit-logged by require_admin.
    """
    try:
        live, stale = build_sos_board(min_age_seconds=min_age_seconds)
    except Exception as err:
        raise to_http_error(err, "load SOS alerts")
    out = {
        "alerts": live, "count": len(live), "min_age_seconds": min_age_seconds,
        "stale_minutes": sos_stale_minutes(), "stale_count": len(stale),
    }
    if include_stale:
        out["stale_alerts"] = stale[:200]
    return out


class IncidentClose(BaseModel):
    reason: str = Field(..., min_length=3, max_length=300)


@router.post("/incidents/{incident_id}/close")
def close_incident(incident_id: str, body: IncidentClose, request: Request, admin_uid: str = Depends(require_admin)):
    """Close a stuck (still-active) incident. Audited; also writes a TEAM_RESOLVED timeline event."""
    now = datetime.now(timezone.utc).isoformat()
    try:
        client = get_client()
        rows = client.table("safety_incidents").select("*").eq("id", incident_id).limit(1).execute().data
        if not rows:
            raise HTTPException(status_code=404, detail="Incident not found")
        incident = rows[0]
        if incident.get("status") not in ACTIVE_STATUSES:
            raise HTTPException(status_code=409, detail=f"Incident is already {str(incident.get('status')).lower()}")
        updated = (
            client.table("safety_incidents")
            .update({"status": "CLOSED", "ended_at": now, "updated_at": now})
            .eq("id", incident_id).in_("status", ACTIVE_STATUSES).execute().data
        )
        if not updated:
            raise HTTPException(status_code=409, detail="Incident changed state; reload and retry")
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "close incident")
    try:
        from app.repositories.incident_repository import IncidentRepository
        from app.schemas.incident import TimelineEventCreate

        IncidentRepository().add_timeline_event(
            incident_id, incident["user_id"],
            TimelineEventCreate(clientEventId=f"team:{incident_id}:ADMIN_CLOSED", eventType="TEAM_RESOLVED",
                                source="SAFETY_TEAM", severity="INFO", title="Closed by safety team"),
            ensure_incident=False,
        )
    except Exception as err:  # noqa: BLE001 - the close itself already succeeded
        logger.warning(f"close_incident timeline event failed: {err}")
    log_event(MODULE_ADMIN, "ADMIN_INCIDENT_CLOSED", user_id=incident.get("user_id"), actor=admin_uid,
              ip=client_ip(request), data={"incident_id": incident_id, "reason": body.reason.strip(),
                                           "previous_status": incident.get("status")})
    return {"incident_id": incident_id, "status": "resolved", "closed_at": now}


@router.get("/incidents/{incident_id}/photos")
def incident_photos(
    incident_id: str,
    request: Request,
    admin_uid: str = Depends(require_admin),
):
    """PHOTOS ONLY, and only while the system-opened emergency window for this incident is open."""
    from app.repositories.evidence_repository import EvidenceRepository
    from app.services import admin_access
    from app.services.evidence.s3_service import StorageNotConfigured, get_evidence_storage

    try:
        grant = admin_access.find_open_grant(incident_id)
    except Exception as err:
        raise to_http_error(err, "check photo access")
    if not grant:
        log_event(MODULE_ADMIN, "ADMIN_PHOTO_DENIED", actor=admin_uid, level="WARN", ip=client_ip(request),
                  data={"incident_id": incident_id})
        raise HTTPException(status_code=403, detail="No active emergency photo window for this incident")
    try:
        storage = get_evidence_storage()
    except StorageNotConfigured:
        raise HTTPException(status_code=503, detail="Evidence storage not configured")
    try:
        rows = EvidenceRepository().list_photos_for_incident(incident_id, grant["user_id"])
    except Exception as err:
        raise to_http_error(err, "list incident photos")
    ttl = _photo_url_ttl(grant)
    photos = [
        {"id": str(r["id"]), "taken_at": r.get("created_at"), "url": storage.presign_get(r["object_key"], expires_in=ttl)}
        for r in rows
    ]
    # Recorded against the data subject so they see it in their own activity log.
    log_event(MODULE_ADMIN, "ADMIN_PHOTO_VIEWED", user_id=grant["user_id"], actor=admin_uid, ip=client_ip(request),
              data={"incident_id": incident_id, "count": len(photos)})
    return {"incident_id": incident_id, "expires_at": grant["expires_at"], "photos": photos}


@router.get("/incidents/analytics")
def incident_analytics(_admin: str = Depends(require_admin)):
    try:
        rows, truncated = paged_rows("safety_incidents", "id,created_at,trigger_type",
                                     lambda q: q.gte("created_at", _iso_ago(days=14)))
        avg_resp, _n = avg_response_seconds(days=14)
    except Exception as err:
        raise to_http_error(err, "load incident analytics")
    by_day = Counter(str(r.get("created_at"))[:10] for r in rows)
    by_type = Counter(r.get("trigger_type") or "UNKNOWN" for r in rows)
    return {
        "daily": [{"day": d, "incident_count": c} for d, c in sorted(by_day.items())],
        "by_type": [{"type": t, "incident_count": c} for t, c in by_type.most_common()],
        "avg_response_seconds": avg_resp,  # null = no acknowledged incident in the window
        "total": len(rows),
        "truncated": truncated,
    }


@router.get("/users")
def users(
    q: Optional[str] = Query(None, max_length=100),
    status: Optional[str] = Query(None, pattern="^(active|suspended)$"),
    limit: int = Query(25, ge=1, le=100),
    offset: int = Query(0, ge=0, le=100000),
    _admin: str = Depends(require_admin),
):
    try:
        query = get_client().table("users").select("*", count="exact")
        if q and q.strip():
            needle = q.strip().replace("%", "").replace(",", " ")
            query = query.ilike("full_name", f"%{needle}%")
        if status:
            query = query.eq("is_active", status == "active")
        res = query.order("created_at", desc=True).range(offset, offset + limit - 1).execute()
        rows = res.data or []
        total = int(res.count) if res.count is not None else offset + len(rows)
    except Exception as err:
        raise to_http_error(err, "list users")
    admins = admin_uids()
    return {"users": [_profile(r, admins) for r in rows], "total": total, "limit": limit, "offset": offset,
            "has_more": offset + len(rows) < total}


class UserPatch(BaseModel):
    status: Optional[str] = None
    is_admin: Optional[bool] = None
    reason: Optional[str] = Field(None, max_length=300)


@router.patch("/users/{user_id}")
def patch_user(user_id: str, patch: UserPatch, request: Request, admin_uid: str = Depends(require_admin)):
    if patch.is_admin is not None:
        raise HTTPException(status_code=422, detail="is_admin is managed via ADMIN_UIDS / admin_users, not this API")
    if patch.status not in ("active", "suspended"):
        raise HTTPException(status_code=422, detail="status must be 'active' or 'suspended'")
    reason = (patch.reason or "").strip()
    if patch.status == "suspended" and len(reason) < 3:
        raise HTTPException(status_code=422, detail="A reason is required to suspend an account")
    try:
        client = get_client()
        rows = client.table("users").select("*").eq("id", user_id).limit(1).execute().data
        if not rows:
            raise HTTPException(status_code=404, detail="User not found")
        if rows[0].get("firebase_uid") == admin_uid and patch.status == "suspended":
            raise HTTPException(status_code=400, detail="You cannot suspend yourself")
        updated = (
            client.table("users")
            .update({"is_active": patch.status == "active", "updated_at": datetime.now(timezone.utc).isoformat()})
            .eq("id", user_id).execute().data
        )
        row = (updated or [{**rows[0], "is_active": patch.status == "active"}])[0]
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "update user")
    log_event(MODULE_ADMIN, "ADMIN_USER_STATUS_CHANGED", user_id=rows[0].get("firebase_uid"), actor=admin_uid,
              ip=client_ip(request),
              data={"target_user_id": user_id, "status": patch.status, "reason": reason or None})
    return {"user": _profile(row, admin_uids())}


@router.get("/logs")
def logs(
    module: Optional[int] = Query(None, ge=0, le=999),
    level: Optional[str] = Query(None, max_length=10),
    event: Optional[str] = Query(None, max_length=128),
    limit: int = Query(100, ge=1, le=500),
    before: Optional[str] = Query(None, max_length=40),
    _admin: str = Depends(require_admin),
):
    try:
        q = get_client().table("system_logs").select("*")
        if module is not None:
            q = q.eq("module", module)
        if level:
            q = q.eq("level", level.upper())
        if event:
            q = q.eq("event", event)
        if before:
            q = q.lt("created_at", before)
        rows = q.order("created_at", desc=True).limit(limit).execute().data or []
    except Exception as err:
        raise to_http_error(err, "list logs")
    for r in rows:  # client IPs are only operationally relevant for sign-in / admin events
        if r.get("module") not in (1, MODULE_ADMIN):
            r.pop("ip", None)
    return {"logs": rows, "next_before": rows[-1]["created_at"] if len(rows) == limit else None}


@router.get("/hotspots")
def hotspots(_admin: str = Depends(require_admin)):
    try:
        rows = get_client().table("crime_hotspots").select("*").limit(1000).execute().data or []
    except Exception:  # noqa: BLE001 - table is optional
        rows = []
    return {"hotspots": rows}


@router.get("/health")
def health(_admin: str = Depends(require_admin)):
    now = datetime.now(timezone.utc).isoformat()
    metrics: List[Dict[str, Any]] = []

    def add(service: str, metric: str, value: float, unit: Optional[str] = None) -> None:
        metrics.append({"service": service, "metric": metric, "value": value, "unit": unit, "recorded_at": now})

    try:
        started = time.perf_counter()
        get_client().table("system_logs").select("id").limit(1).execute()
        add("database", "up", 1)
        add("database", "latency_ms", round((time.perf_counter() - started) * 1000, 1), "ms")
    except Exception:  # noqa: BLE001
        add("database", "up", 0)
    add("evidence-storage", "configured", 1 if settings.S3_BUCKET else 0)
    add("ai-chat", "configured", 1 if (settings.GEMINI_API_KEY or "").strip() else 0)
    add("public-base-url", "configured", 1 if (settings.PUBLIC_BASE_URL or "").strip() else 0)
    try:
        recent = get_client().table("app_health_metrics").select("*").order("recorded_at", desc=True).limit(50).execute().data or []
        for r in recent:
            metrics.append({"service": r.get("service"), "metric": r.get("metric"), "value": float(r.get("value") or 0),
                            "unit": r.get("unit"), "recorded_at": r.get("recorded_at")})
    except Exception:  # noqa: BLE001 - optional table
        pass
    ok = all(m["value"] for m in metrics if m["service"] == "database" and m["metric"] == "up")
    return {"health": metrics, "status": "ok" if ok else "degraded"}


from app.api.v1.admin.analytics import router as _analytics_router  # noqa: E402  (needs require_admin above)

router.include_router(_analytics_router)

from app.api.v1.admin.reports import router as _reports_router  # noqa: E402

router.include_router(_reports_router)
