"""Administrative API (module 20). Admin = uid in env ADMIN_UIDS or an active admin_users row,
proven by a short-lived admin-scoped token from POST /admin/auth/login (see auth.py).

Response shapes match what frontend/src/data/admin.ts already expects (``{overview}``, ``{users}``,
``{health}``, ``{hotspots}``, analytics object). Every call writes a system_logs row (actor = uid).
"""
import time
from collections import Counter
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Set

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field

from app.api.v1.incidents.errors import to_http_error
from app.core.config import settings
from app.core.logging import logger
from app.api.v1.admin.auth import admin_uids, auth_router, is_admin_uid, require_admin  # noqa: F401
from app.repositories.incident_repository import get_client
from app.services.system_log import MODULE_ADMIN, client_ip, log_event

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
        try:
            sizes = client.table("incident_evidence").select("size_bytes").eq("status", "uploaded").limit(50000).execute().data or []
            storage_bytes = sum(int(r.get("size_bytes") or 0) for r in sizes)
        except Exception:  # noqa: BLE001
            storage_bytes = 0
        data = {
            # shape consumed by frontend/src/data/admin.ts (AdminOverview)
            "total_users": total_users,
            "active_users_7d": _count("users", build=lambda q: q.gte("updated_at", week)),
            "suspended_users": _count("users", build=lambda q: q.eq("is_active", False)),
            "total_incidents": total_incidents,
            "active_incidents": active_incidents,
            "avg_response_seconds": 0,
            "total_evidence": total_evidence,
            "storage_bytes_used": storage_bytes,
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


SOS_ALERT_MAX_AGE_HOURS = 24
SOS_ALERT_CONTACTS = 3


def _parse_ts(value: Any) -> Optional[datetime]:
    try:
        ts = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return ts if ts.tzinfo else ts.replace(tzinfo=timezone.utc)


@router.get("/sos-alerts")
def sos_alerts(
    min_age_seconds: int = Query(10, ge=0, le=3600),
    _admin: str = Depends(require_admin),
):
    """Live SOS board: incidents still active after ``min_age_seconds`` (default 10 s, so an accidental
    trigger cancelled right away never reaches the admin) with the user's details and their top 3
    emergency contacts by priority (the first two are the primary contacts).

    Unlike the masked user list, the full phone numbers are returned: the safety team needs them to
    dispatch help. Every read is audit-logged by ``require_admin``.
    """
    now = datetime.now(timezone.utc)
    try:
        client = get_client()
        rows = (
            client.table("safety_incidents").select("*").in_("status", INCIDENT_STATUS_IN["active"])
            .order("created_at", desc=True).limit(200).execute().data or []
        )
    except Exception as err:
        raise to_http_error(err, "load SOS alerts")

    alerts: List[Dict[str, Any]] = []
    for row in rows:
        started = _parse_ts(row.get("started_at") or row.get("created_at"))
        if started is None:
            continue
        age = (now - started).total_seconds()
        if age < min_age_seconds or age > SOS_ALERT_MAX_AGE_HOURS * 3600:
            continue
        try:
            user_rows = client.table("users").select("*").eq("firebase_uid", row.get("user_id")).limit(1).execute().data
            user = user_rows[0] if user_rows else None
            contacts = []
            if user:
                contacts = [
                    c for c in (
                        client.table("emergency_contacts").select("*").eq("user_id", user["id"])
                        .order("priority", desc=False).execute().data or []
                    ) if c.get("is_active") is not False
                ][:SOS_ALERT_CONTACTS]
        except Exception as err:  # noqa: BLE001 - one broken lookup must not hide the other alerts
            logger.warning(f"admin sos-alerts lookup failed for incident {row.get('id')}: {err}")
            user, contacts = None, []
        alerts.append({
            "incident_id": row["id"],
            "status": INCIDENT_STATUS_OUT.get(row.get("status", ""), "active"),
            "trigger": row.get("trigger_type"),
            "started_at": row.get("started_at") or row.get("created_at"),
            "active_seconds": int(age),
            "lat": row.get("latitude"),
            "lng": row.get("longitude"),
            "danger_score": row.get("danger_score") or 0,
            "user": {
                "id": str(user["id"]) if user else None,
                "full_name": user.get("full_name") if user else None,
                "phone": user.get("phone") if user else None,
                "blood_group": user.get("blood_group") if user else None,
            } if user else None,
            "contacts": [
                {
                    "name": c.get("name"),
                    "phone": c.get("phone"),
                    "relationship": c.get("relationship"),
                    "priority": c.get("priority"),
                    "primary": i < 2,
                }
                for i, c in enumerate(contacts)
            ],
        })
    return {"alerts": alerts, "count": len(alerts), "min_age_seconds": min_age_seconds}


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
        rows = (
            get_client().table("safety_incidents").select("created_at,trigger_type")
            .gte("created_at", _iso_ago(days=14)).limit(20000).execute().data or []
        )
    except Exception as err:
        raise to_http_error(err, "load incident analytics")
    by_day = Counter(str(r.get("created_at"))[:10] for r in rows)
    by_type = Counter(r.get("trigger_type") or "UNKNOWN" for r in rows)
    return {
        "daily": [{"day": d, "incident_count": c} for d, c in sorted(by_day.items())],
        "by_type": [{"type": t, "incident_count": c} for t, c in by_type.most_common()],
        "avg_response_seconds": 0,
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
