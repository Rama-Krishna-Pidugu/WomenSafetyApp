"""Administrative API (module 20). Admin = uid in env ADMIN_UIDS or an active admin_users row.

Response shapes match what frontend/src/data/admin.ts already expects (``{overview}``, ``{users}``,
``{health}``, ``{hotspots}``, analytics object). Every call writes a system_logs row (actor = uid).
"""
import time
from collections import Counter
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Set

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel

from app.api.v1.incidents.errors import to_http_error
from app.core.config import settings
from app.core.logging import logger
from app.core.security import get_current_firebase_uid
from app.repositories.incident_repository import get_client
from app.services.system_log import MODULE_ADMIN, client_ip, log_event

router = APIRouter(prefix="/admin", tags=["Admin Module"])

INCIDENT_STATUS_OUT = {
    "CREATED": "active", "ACTIVE": "active", "ESCALATED": "active",
    "RESOLVED": "resolved", "CLOSED": "resolved", "CANCELLED": "cancelled",
}
INCIDENT_STATUS_IN = {
    "active": ["CREATED", "ACTIVE", "ESCALATED"], "resolved": ["RESOLVED", "CLOSED"],
    "cancelled": ["CANCELLED"], "under_review": [],
}


def admin_uids() -> Set[str]:
    return {u.strip() for u in (settings.ADMIN_UIDS or "").split(",") if u.strip()}


def is_admin_uid(uid: str) -> bool:
    if uid in admin_uids():
        return True
    try:
        rows = (
            get_client().table("admin_users").select("id").eq("firebase_uid", uid).eq("is_active", True)
            .limit(1).execute().data
        )
        return bool(rows)
    except Exception:  # noqa: BLE001 - table/column missing or store down => not an admin
        return False


def require_admin(request: Request, uid: str = Depends(get_current_firebase_uid)) -> str:
    """Admin guard + audit log of every admin call."""
    ip = client_ip(request)
    route = f"{request.method} {request.url.path}"
    if not is_admin_uid(uid):
        log_event(MODULE_ADMIN, "ADMIN_DENIED", user_id=uid, actor=uid, level="WARN", ip=ip, data={"route": route})
        raise HTTPException(status_code=403, detail="Admin access required")
    log_event(MODULE_ADMIN, "ADMIN_REQUEST", actor=uid, ip=ip, data={"route": route})
    return uid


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


def _profile(row: Dict[str, Any], admins: Set[str]) -> Dict[str, Any]:
    return {
        "id": str(row["id"]),
        "full_name": row.get("full_name"),
        "phone": row.get("phone"),
        "blood_group": row.get("blood_group"),
        "is_admin": row.get("firebase_uid") in admins,
        "status": "suspended" if row.get("is_active") is False else "active",
        "created_at": row.get("created_at"),
        "last_active_at": row.get("updated_at"),
    }


def _incident(row: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "id": row["id"],
        "user_id": row.get("user_id"),
        "type": "sos",
        "status": INCIDENT_STATUS_OUT.get(row.get("status", ""), "active"),
        "severity": row.get("danger_score") or 0,
        "lat": row.get("latitude"),
        "lng": row.get("longitude"),
        "address": row.get("destination_name"),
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
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0, le=100000),
    _admin: str = Depends(require_admin),
):
    try:
        query = get_client().table("users").select("*")
        if q:
            needle = q.strip().replace("%", "").replace(",", " ")
            query = query.ilike("full_name", f"%{needle}%")
        rows = query.order("created_at", desc=True).range(offset, offset + limit - 1).execute().data or []
    except Exception as err:
        raise to_http_error(err, "list users")
    admins = admin_uids()
    return {"users": [_profile(r, admins) for r in rows]}


class UserPatch(BaseModel):
    status: Optional[str] = None
    is_admin: Optional[bool] = None


@router.patch("/users/{user_id}")
def patch_user(user_id: str, patch: UserPatch, request: Request, admin_uid: str = Depends(require_admin)):
    if patch.is_admin is not None:
        raise HTTPException(status_code=422, detail="is_admin is managed via ADMIN_UIDS / admin_users, not this API")
    if patch.status not in ("active", "suspended"):
        raise HTTPException(status_code=422, detail="status must be 'active' or 'suspended'")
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
    log_event(MODULE_ADMIN, "ADMIN_USER_STATUS_CHANGED", actor=admin_uid, ip=client_ip(request),
              data={"target_user_id": user_id, "status": patch.status})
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
