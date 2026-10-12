"""Aggregate-only admin dashboard data (module 20): incident analytics, response monitoring,
emergency-contact statistics, crime hotspots and application health.

Privacy: nothing here returns a name, phone number, user id or free text. Hotspot cells need at least
HOTSPOT_MIN_USERS distinct users and are 2-decimal (~1 km); the live-response list carries no location.
"""
import statistics
import time
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Set

from fastapi import APIRouter, Depends, Query

from app.api.v1.admin.auth import require_admin
from app.api.v1.admin.router import PAGE_SIZE, _count, _iso_ago, paged_rows
from app.api.v1.admin.timeline import _title
from app.api.v1.incidents.errors import to_http_error
from app.core.config import settings
from app.core.logging import logger
from app.repositories.incident_repository import get_client
from app.services.system_log import MODULE_LABELS, MODULE_WATCHDOG
from app.services.timeline_categories import LIVE_STATUSES, TEAM_RESPONSES, _ts, response_status

# No prefix: this router is included into the /admin router (a second prefix would double it to /admin/admin).
router = APIRouter(tags=["Admin Module"])

HOTSPOT_MIN_USERS = 3
ROW_CAP = 20000
FIRST_RESPONSE_EVENTS = {
    "CONTACTS_NOTIFIED", "EMERGENCY_CONTACT_NOTIFIED", "EMERGENCY_CONTACT_ACKNOWLEDGED",
    "TEAM_ACKNOWLEDGED", "TEAM_DISPATCHED",
}
ACK_EVENTS = {"EMERGENCY_CONTACT_ACKNOWLEDGED"} | TEAM_RESPONSES
DELIVERED = {"SENT", "DELIVERED", "SUCCESS", "OK"}
FAILED = {"FAILED", "ERROR", "UNDELIVERED"}
RESOLVED = {"RESOLVED", "CLOSED"}


def _rows(table: str, columns: str, build=None, limit: int = ROW_CAP, meta: Optional[Dict[str, Any]] = None) -> List[Dict[str, Any]]:
    """Optional-table safe select: a missing table or column yields no rows instead of a 500.

    PostgREST silently truncates any response at 1000 rows, so anything above that is fetched page by
    page with range(). ``meta["truncated"]`` is set when ``limit`` rows were reached and more may exist."""
    try:
        if limit > PAGE_SIZE:
            rows, truncated = paged_rows(table, columns, build, cap=limit)
            if meta is not None:
                meta["truncated"] = bool(meta.get("truncated")) or truncated
            return rows
        q = get_client().table(table).select(columns)
        if build:
            q = build(q)
        return q.limit(limit).execute().data or []
    except Exception as err:  # noqa: BLE001
        logger.warning(f"admin analytics read({table}) failed: {err}")
        return []


def _secs(a: Optional[datetime], b: Optional[datetime]) -> Optional[int]:
    return int((b - a).total_seconds()) if a and b else None


def _utc(d: Optional[datetime]) -> Optional[datetime]:
    return d if d is None or d.tzinfo else d.replace(tzinfo=timezone.utc)


# ---------- 1. incident analytics ----------
@router.get("/analytics/incidents")
def analytics_incidents(days: int = Query(14, ge=1, le=90), _admin: str = Depends(require_admin)):
    since = _iso_ago(days=days)
    meta: Dict[str, Any] = {}
    try:
        incidents = _rows("safety_incidents", "id,status,trigger_type,created_at,started_at",
                          lambda q: q.gte("created_at", since), meta=meta)
        events = _rows("incident_timeline_events", "id,incident_id,event_type,server_timestamp",
                       lambda q: q.gte("created_at", since).in_(
                           "event_type", sorted(FIRST_RESPONSE_EVENTS | {"SOS_TRIGGERED"})), meta=meta)
    except Exception as err:
        raise to_http_error(err, "load incident analytics")

    today = datetime.now(timezone.utc).date()
    by_day = Counter(str(r.get("created_at"))[:10] for r in incidents)
    daily = []
    for n in range(days - 1, -1, -1):
        d = (today - timedelta(days=n)).isoformat()
        daily.append({"day": d, "incident_count": by_day.get(d, 0)})
    by_type = Counter((r.get("trigger_type") or "UNKNOWN") for r in incidents)

    triggered: Dict[str, datetime] = {}
    first_resp: Dict[str, datetime] = {}
    for e in events:
        t = _utc(_ts(e.get("server_timestamp")))
        iid = e.get("incident_id")
        if not t or not iid:
            continue
        et = str(e.get("event_type") or "").upper()
        if et == "SOS_TRIGGERED":
            if iid not in triggered or t < triggered[iid]:
                triggered[iid] = t
        elif et in FIRST_RESPONSE_EVENTS and (iid not in first_resp or t < first_resp[iid]):
            first_resp[iid] = t
    started = {r["id"]: _utc(_ts(r.get("started_at") or r.get("created_at"))) for r in incidents if r.get("id")}
    waits = []
    for iid, resp in first_resp.items():
        s = triggered.get(iid) or started.get(iid)
        w = _secs(s, resp)
        if w is not None and w >= 0:
            waits.append(w)

    total = len(incidents)
    status_counts = Counter(str(r.get("status") or "").upper() for r in incidents)
    resolved = sum(status_counts[s] for s in RESOLVED)
    live = sum(status_counts[s] for s in LIVE_STATUSES)
    return {
        "days": days,
        "total": _count("safety_incidents", build=lambda q: q.gte("created_at", since)) or total,
        "truncated": bool(meta.get("truncated")),
        "daily": daily,
        "by_type": [{"type": t, "incident_count": c} for t, c in by_type.most_common()],
        "avg_time_to_first_response_seconds": round(sum(waits) / len(waits)) if waits else None,
        "median_time_to_first_response_seconds": round(statistics.median(waits)) if waits else None,
        "responded_incidents": len(waits),
        "status_counts": {"resolved": resolved, "cancelled": status_counts["CANCELLED"], "active": live},
        "resolution_rate": round(resolved / total, 3) if total else None,
    }


# ---------- 2. response monitoring ----------
@router.get("/monitoring/active")
def monitoring_active(limit: int = Query(50, ge=1, le=100), _admin: str = Depends(require_admin)):
    meta: Dict[str, Any] = {}
    try:
        incs = _rows("safety_incidents", "id,status,created_at,started_at",
                     lambda q: q.in_("status", sorted(LIVE_STATUSES)).order("created_at", desc=True), limit=limit)
        ids = [r["id"] for r in incs]
        events = _rows("incident_timeline_events", "incident_id,event_type,source,server_timestamp",
                       lambda q: q.in_("incident_id", ids), limit=ROW_CAP, meta=meta) if ids else []
    except Exception as err:
        raise to_http_error(err, "load active incidents")
    per: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for e in events:
        per[e["incident_id"]].append({"eventType": e.get("event_type"), "source": e.get("source"),
                                      "serverTimestamp": e.get("server_timestamp")})
    now = datetime.now(timezone.utc)
    out = []
    for r in incs:
        evs = sorted(per.get(r["id"], []), key=lambda x: str(x["serverTimestamp"] or ""))
        last = evs[-1] if evs else None
        out.append({
            "id": r["id"],
            "status": r.get("status"),
            "age_seconds": max(0, _secs(_utc(_ts(r.get("started_at") or r.get("created_at"))), now) or 0),
            "response_status": response_status(evs, r.get("status")),
            "last_event": _title(str(last["eventType"])) if last else None,
            "last_event_at": last["serverTimestamp"] if last else None,
            "acknowledged": any(str(e["eventType"]).upper() in ACK_EVENTS for e in evs),
        })
    return {"incidents": out, "as_of": now.isoformat(), "refresh_seconds": 15, "truncated": bool(meta.get("truncated"))}


# ---------- 3. emergency-contact statistics (aggregate only) ----------
@router.get("/analytics/contacts")
def analytics_contacts(days: int = Query(30, ge=1, le=90), _admin: str = Depends(require_admin)):
    meta: Dict[str, Any] = {}
    try:
        contacts = _rows("emergency_contacts", "id,user_id", limit=100000, meta=meta)
        total_users = _count("users")
        notes = _rows("notifications", "id,status,notification_type",
                      lambda q: q.gte("created_at", _iso_ago(days=days)), meta=meta)
    except Exception as err:
        raise to_http_error(err, "load contact statistics")
    per_user = Counter(r.get("user_id") for r in contacts if r.get("user_id"))
    with_contacts = len(per_user)
    total_users = max(total_users, with_contacts)
    dist = Counter(min(n, 5) for n in per_user.values())
    dist[0] = total_users - with_contacts
    distribution = [{"contacts": ("5+" if k == 5 else str(k)), "users": dist.get(k, 0)} for k in range(6)]

    def pct(n: int) -> Optional[float]:
        return round(100 * n / total_users, 1) if total_users else None

    delivered = sum(1 for n in notes if str(n.get("status") or "").upper() in DELIVERED)
    failed = sum(1 for n in notes if str(n.get("status") or "").upper() in FAILED)
    by_type: Dict[str, Dict[str, int]] = defaultdict(lambda: {"delivered": 0, "failed": 0})
    for n in notes:
        s, t = str(n.get("status") or "").upper(), str(n.get("notification_type") or "OTHER")
        if s in DELIVERED:
            by_type[t]["delivered"] += 1
        elif s in FAILED:
            by_type[t]["failed"] += 1
    return {
        "truncated": bool(meta.get("truncated")),
        "total_users": total_users,
        "users_with_contacts": with_contacts,
        "pct_users_1plus": pct(with_contacts),
        "pct_users_3plus": pct(sum(1 for n in per_user.values() if n >= 3)),
        "avg_contacts_per_user": round(len(contacts) / total_users, 2) if total_users else None,
        "distribution": distribution,
        "notifications": {
            "days": days,
            "total": _count("notifications", build=lambda q: q.gte("created_at", _iso_ago(days=days))) or len(notes),
            "delivered": delivered, "failed": failed,
            "success_rate": round(delivered / (delivered + failed), 3) if (delivered + failed) else None,
            "by_type": [{"type": t, "delivered": v["delivered"], "failed": v["failed"]} for t, v in sorted(by_type.items())],
        },
    }


# ---------- 4. crime hotspots ----------
def _cell(lat: Any, lng: Any) -> Optional[tuple]:
    try:
        la, lo = float(lat), float(lng)
    except (TypeError, ValueError):
        return None
    if not (-90 <= la <= 90 and -180 <= lo <= 180):
        return None
    return (round(la, 2), round(lo, 2))


@router.get("/analytics/hotspots")
def analytics_hotspots(days: int = Query(90, ge=1, le=180), _admin: str = Depends(require_admin)):
    since = _iso_ago(days=days)
    meta: Dict[str, Any] = {}
    sources = (
        _rows("safety_incidents", "id,user_id,latitude,longitude", lambda q: q.gte("created_at", since), meta=meta),
        # Rejected reports never count towards a hotspot.
        _rows("crowd_reports", "id,user_id,latitude,longitude,lat,lng",
              lambda q: q.gte("created_at", since).neq("status", "REJECTED"), meta=meta)
        or _rows("crowd_reports", "id,user_id,latitude,longitude",
                 lambda q: q.gte("created_at", since).neq("status", "REJECTED"), meta=meta),
    )
    counts: Counter = Counter()
    users: Dict[tuple, List[Set[str]]] = defaultdict(lambda: [set(), set()])
    for idx, rows in enumerate(sources):
        for r in rows:
            c = _cell(r.get("latitude", r.get("lat")), r.get("longitude", r.get("lng")))
            if c is None:
                continue
            counts[c] += 1
            if r.get("user_id"):
                users[c][idx].add(str(r["user_id"]))
    cells, suppressed = [], 0
    for c, n in counts.items():
        # The two sources use different id spaces, so take the larger set rather than summing.
        if max(len(users[c][0]), len(users[c][1])) < HOTSPOT_MIN_USERS:
            suppressed += 1
            continue
        cells.append({"lat": c[0], "lng": c[1], "count": n})
    cells.sort(key=lambda x: -x["count"])
    cells = cells[:500]
    return {
        "truncated": bool(meta.get("truncated")),
        "days": days, "cell_size": "0.01 degrees (~1 km)", "min_users_per_cell": HOTSPOT_MIN_USERS,
        "cells": cells, "suppressed_cells": suppressed,
        "max_count": cells[0]["count"] if cells else 0,
    }


# ---------- 5. application health ----------
@router.get("/analytics/health")
def analytics_health(_admin: str = Depends(require_admin)):
    now = datetime.now(timezone.utc)
    db_ok, latency = True, None
    try:
        started = time.perf_counter()
        get_client().table("system_logs").select("id").limit(1).execute()
        latency = round((time.perf_counter() - started) * 1000, 1)
    except Exception:  # noqa: BLE001
        db_ok = False
    log_meta: Dict[str, Any] = {}
    logs = _rows("system_logs", "id,module,level", lambda q: q.gte("created_at", _iso_ago(hours=24)), meta=log_meta)
    errors = sum(1 for r in logs if str(r.get("level") or "").upper() == "ERROR")
    per_module = Counter(int(r.get("module") or 0) for r in logs)
    last_run = _rows("system_logs", "created_at",
                     lambda q: q.eq("module", MODULE_WATCHDOG).eq("event", "WATCHDOG_RUN").order("created_at", desc=True),
                     limit=1)
    run_at = _utc(_ts(last_run[0]["created_at"])) if last_run else None
    age = _secs(run_at, now)
    return {
        "database": {"ok": db_ok, "latency_ms": latency},
        "evidence_storage_configured": bool(settings.S3_BUCKET),
        "gemini_configured": bool((settings.GEMINI_API_KEY or "").strip()),
        "watchdog": {"last_run_at": run_at.isoformat() if run_at else None, "age_seconds": age},
        "errors_24h": errors,
        "events_24h": _count("system_logs", build=lambda q: q.gte("created_at", _iso_ago(hours=24))) or len(logs),
        "logs_truncated": bool(log_meta.get("truncated")),
        "error_rate_24h": round(errors / len(logs), 4) if logs else 0,
        "modules_24h": [
            {"module": m, "label": MODULE_LABELS.get(m, f"Module {m}"), "events": c}
            for m, c in sorted(per_module.items(), key=lambda x: -x[1])
        ],
        "status": "ok" if db_ok else "degraded",
        "as_of": now.isoformat(),
    }
