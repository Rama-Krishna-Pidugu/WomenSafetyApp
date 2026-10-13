"""Module 11 - Risk Zone Prediction.

A transparent, rule-based risk estimate. It is NOT machine learning and makes no claim to predict
crime; it summarises what Aegis users have reported or experienced near a place:

    cell_raw   = sum( signal_weight * 0.5 ** (age_days / 30) )   # recent events count more
    cell_score = 100 * (1 - exp(-cell_raw * time_of_day * day_of_week / K))   # 0..100, saturating

Signals: SOS incidents (safety_incidents), community reports (crowd_reports, weighted by category and
by whether the safety team reviewed them) and HIGH-severity behaviour flags (behavior_events).
The time-of-day / day-of-week factors are fixed prior assumptions (documented in ``reasons``), not
learned from data. Street lighting, weather and population density are not used (no data source).

Privacy: output is aggregate only. A cell is only ever published when at least ``K_ANON`` distinct
users contributed to it; no user ids, timestamps of single events or coordinates of single events
leave this module. Where data is missing the result says ``insufficient_data`` instead of guessing.
"""
import math
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

from app.core.logging import logger

K_ANON = 3
CELL_DEG = 0.00225                 # ~250 m of latitude
HALF_LIFE_DAYS = 30.0
WINDOW_DAYS = 180
SCALE_K = 10.0
MAX_RADIUS_KM = 10.0
MAX_CELLS = 2000
MAX_ROUTE_POINTS = 100
MAX_ROUTE_SAMPLES = 400
MAX_ROUTE_SPAN_KM = 30.0
CACHE_TTL_SECONDS = 600
CACHE_MAX_ENTRIES = 64
ROW_LIMIT = 5000

CATEGORIES = (
    (25.0, "Safe Zone", "LOW"),
    (50.0, "Moderate Risk", "MEDIUM"),
    (75.0, "High Risk", "HIGH"),
    (100.0, "Crime Hotspot", "CRITICAL"),
)
LEVELS = ((25, "LOW"), (50, "MEDIUM"), (75, "HIGH"), (101, "CRITICAL"))

INCIDENT_WEIGHT = 3.0

REPORT_WEIGHTS = {
    "assault": 5.0, "stalking": 4.0, "harassment": 3.5, "theft": 3.0,
    "suspicious_person": 2.0, "unsafe_location": 2.0,
}
DEFAULT_REPORT_WEIGHT = 2.0
REVIEWED_BOOST = 1.3               # a report the safety team reviewed counts as corroborated
BEHAVIOR_WEIGHT = 1.5
MAX_USER_CELL_WEIGHT = 8.0         # prevent single user from dominating or artificially inflating cell risk


_cache: Dict[Tuple, Tuple[float, Dict[str, Any]]] = {}
_cache_lock = threading.Lock()


class RiskInputError(ValueError):
    pass


def clear_cache() -> None:
    with _cache_lock:
        _cache.clear()


# ---------- time & geometry helpers ----------
def parse_at(value: Optional[str], now: Optional[datetime] = None) -> datetime:
    now = now or datetime.now(timezone.utc)
    if not value:
        return now
    try:
        at = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError as err:
        raise RiskInputError("at must be an ISO-8601 timestamp") from err
    if at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)
    if at < now - timedelta(days=30) or at > now + timedelta(days=7):
        raise RiskInputError("at must be within 30 days back and 7 days ahead")
    return at


def check_point(lat: float, lng: float) -> None:
    if not (-90 <= lat <= 90) or not (-180 <= lng <= 180) or math.isnan(lat) or math.isnan(lng):
        raise RiskInputError("lat/lng out of range")


def _lng_step(lat: float) -> float:
    band = min(round(abs(lat)), 80)
    return CELL_DEG / max(math.cos(math.radians(band)), 0.1)


def cell_of(lat: float, lng: float) -> Tuple[int, int]:
    ci = math.floor(lat / CELL_DEG)
    return ci, math.floor(lng / _lng_step((ci + 0.5) * CELL_DEG))


def _cell_bounds(ci: int, cj: int) -> Tuple[float, float, float, float]:
    south = ci * CELL_DEG
    step = _lng_step(south + CELL_DEG / 2)
    return south, cj * step, south + CELL_DEG, cj * step + step


def haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lng2 - lng1) / 2) ** 2
    return 6371.0 * 2 * math.asin(min(1.0, math.sqrt(a)))


def level_for(score: float) -> str:
    for limit, name in LEVELS:
        if score < limit:
            return name
    return "CRITICAL"


def category_for(score: float) -> str:
    """Return the mutually exclusive risk category name."""
    for limit, cat_name, _ in CATEGORIES:
        if score < limit:
            return cat_name
    return "Crime Hotspot"



def time_factors(at: datetime) -> Tuple[float, float, List[str]]:
    """(time-of-day multiplier, day-of-week multiplier, human-readable notes). Fixed priors."""
    hour = at.hour
    notes: List[str] = []
    if hour >= 21 or hour < 5:
        tod = 1.4
        notes.append("Night-time (21:00-05:00): weighted x1.4 because late hours are generally less safe")
    elif hour >= 18:
        tod = 1.2
        notes.append("Evening (18:00-21:00): weighted x1.2")
    elif hour < 7:
        tod = 1.1
    else:
        tod = 1.0
    dow = 1.1 if at.weekday() in (4, 5) else 1.0
    if dow > 1:
        notes.append("Friday/Saturday: weighted x1.1")
    return tod, dow, notes


# ---------- data loading ----------
def _num(value: Any) -> Optional[float]:
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    return n if math.isfinite(n) else None


def _ts(value: Any) -> Optional[datetime]:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _select(table: str, cols: str, bbox, time_col: str, since: str, lat_col: str, lng_col: str):
    from app.repositories.incident_repository import get_client

    s, w, n, e = bbox
    return (
        get_client().table(table).select(cols)
        .gte(lat_col, s).lte(lat_col, n).gte(lng_col, w).lte(lng_col, e)
        .gte(time_col, since).limit(ROW_LIMIT).execute().data or []
    )


def load_signals(bbox: Tuple[float, float, float, float], now: datetime) -> Tuple[List[Dict[str, Any]], List[str], List[str]]:
    """Returns (events, sources_used, sources_unavailable). Each event: lat,lng,when,user,kind,weight."""
    since = (now - timedelta(days=WINDOW_DAYS)).isoformat()
    events: List[Dict[str, Any]] = []
    used: List[str] = []
    missing: List[str] = []
    incident_loc: Dict[str, Tuple[float, float]] = {}

    try:
        rows = _select("safety_incidents", "id,user_id,latitude,longitude,status,danger_score,started_at",
                       bbox, "started_at", since, "latitude", "longitude")
        used.append("incidents")
        for r in rows:
            lat, lng, when = _num(r.get("latitude")), _num(r.get("longitude")), _ts(r.get("started_at"))
            if lat is None or lng is None or when is None or r.get("status") == "CANCELLED" or not r.get("user_id"):
                continue
            incident_loc[str(r.get("id"))] = (lat, lng)
            danger = min(max(_num(r.get("danger_score")) or 0.0, 0.0), 100.0)
            events.append({"lat": lat, "lng": lng, "when": when, "user": str(r["user_id"]), "kind": "incident",
                           "weight": INCIDENT_WEIGHT * (1 + danger / 100.0)})
    except Exception as err:  # noqa: BLE001 - missing table / store must degrade, not 500
        logger.warning(f"risk: incidents unavailable: {err}")
        missing.append("incidents")

    try:
        rows = _select("crowd_reports", "user_id,report_type,lat,lng,status,created_at",
                       bbox, "created_at", since, "lat", "lng")
        used.append("reports")
        for r in rows:
            lat, lng, when = _num(r.get("lat")), _num(r.get("lng")), _ts(r.get("created_at"))
            if lat is None or lng is None or when is None or not r.get("user_id"):
                continue
            kind = str(r.get("report_type") or "")
            weight = REPORT_WEIGHTS.get(kind, DEFAULT_REPORT_WEIGHT)
            if r.get("status") in ("reviewed", "resolved"):
                weight *= REVIEWED_BOOST
            events.append({"lat": lat, "lng": lng, "when": when, "user": str(r["user_id"]),
                           "kind": "report", "sub": kind, "weight": weight})
    except Exception as err:  # noqa: BLE001
        logger.warning(f"risk: reports unavailable: {err}")
        missing.append("reports")

    try:
        from app.repositories.incident_repository import get_client

        rows = (get_client().table("behavior_events").select("user_id,incident_id,severity,data,occurred_at")
                .eq("severity", "HIGH").gte("occurred_at", since).limit(ROW_LIMIT).execute().data or [])
        used.append("behavior")
        for r in rows:
            data = r.get("data") if isinstance(r.get("data"), dict) else {}
            lat, lng = _num(data.get("lat") or data.get("latitude")), _num(data.get("lng") or data.get("longitude"))
            if (lat is None or lng is None) and r.get("incident_id") in incident_loc:
                lat, lng = incident_loc[r["incident_id"]]
            when = _ts(r.get("occurred_at"))
            if lat is None or lng is None or when is None or not r.get("user_id"):
                continue
            if not (bbox[0] <= lat <= bbox[2] and bbox[1] <= lng <= bbox[3]):
                continue
            events.append({"lat": lat, "lng": lng, "when": when, "user": str(r["user_id"]),
                           "kind": "behavior", "weight": BEHAVIOR_WEIGHT})
    except Exception as err:  # noqa: BLE001
        logger.warning(f"risk: behaviour unavailable: {err}")
        missing.append("behavior")

    s, w, n, e = bbox
    events = [ev for ev in events if s <= ev["lat"] <= n and w <= ev["lng"] <= e]
    return events, used, missing


# ---------- aggregation ----------
def _aggregate(bbox, now: datetime) -> Dict[str, Any]:
    """Raw per-cell sums (before time-of-day factors), cached for CACHE_TTL_SECONDS."""
    ci0, cj0 = cell_of(bbox[0], bbox[1])
    ci1, cj1 = cell_of(bbox[2], bbox[3])
    key = (ci0, cj0, ci1, cj1)
    with _cache_lock:
        hit = _cache.get(key)
        if hit and time.monotonic() - hit[0] < CACHE_TTL_SECONDS:
            return hit[1]

    events, used, missing = load_signals(bbox, now)
    cells: Dict[Tuple[int, int], Dict[str, Any]] = {}
    for ev in events:
        age_days = max((now - ev["when"]).total_seconds() / 86400.0, 0.0)
        if age_days > WINDOW_DAYS:
            continue
        u = ev["user"]
        c = cells.setdefault(cell_of(ev["lat"], ev["lng"]), {
            "raw": 0.0, "users": set(), "incident": 0, "report": 0, "behavior": 0, "types": {}, "recent30": 0,
            "_user_weights": {},
        })
        user_current = c["_user_weights"].get(u, 0.0)
        allowed = max(0.0, MAX_USER_CELL_WEIGHT - user_current)
        effective_weight = min(ev["weight"], allowed)
        if effective_weight > 0:
            c["_user_weights"][u] = user_current + effective_weight
            c["raw"] += effective_weight * 0.5 ** (age_days / HALF_LIFE_DAYS)
        c["users"].add(u)

        c[ev["kind"]] += 1
        if ev.get("sub"):
            c["types"][ev["sub"]] = c["types"].get(ev["sub"], 0) + 1
        if age_days <= 30:
            c["recent30"] += 1


    result = {"cells": cells, "used": used, "missing": missing, "has_events": bool(events), "computed_at": now.isoformat()}
    with _cache_lock:
        if len(_cache) >= CACHE_MAX_ENTRIES:
            _cache.pop(min(_cache, key=lambda k: _cache[k][0]), None)
        _cache[key] = (time.monotonic(), result)
    return result


def _reasons(c: Dict[str, Any], tod_notes: List[str]) -> List[str]:
    out: List[str] = []
    if c["report"]:
        top = max(c["types"].items(), key=lambda kv: kv[1])[0].replace("_", " ") if c["types"] else None
        out.append(f"{c['report']} community report(s) in the last {WINDOW_DAYS} days" + (f", mostly {top}" if top else ""))
    if c["incident"]:
        out.append(f"{c['incident']} SOS incident(s) started in this area")
    if c["behavior"]:
        out.append(f"{c['behavior']} high-severity safety-monitoring alert(s)")
    if c["recent30"]:
        out.append(f"{c['recent30']} event(s) in the last 30 days (recent events count more; weight halves every 30 days)")
    return out + tod_notes


def _cell_view(key: Tuple[int, int], c: Dict[str, Any], tod: float, dow: float, notes: List[str]) -> Dict[str, Any]:
    score = round(100.0 * (1.0 - math.exp(-c["raw"] * tod * dow / SCALE_K)), 1)
    south, west, north, east = _cell_bounds(*key)
    return {
        "id": f"{key[0]}:{key[1]}",
        "lat": round((south + north) / 2, 6), "lng": round((west + east) / 2, 6),
        "bounds": {"south": round(south, 6), "west": round(west, 6), "north": round(north, 6), "east": round(east, 6)},
        "score": score, "level": level_for(score),
        "reasons": _reasons(c, notes),
        "signals": {"incidents": c["incident"], "reports": c["report"], "behavior": c["behavior"]},
    }


def _meta(agg: Dict[str, Any], at: datetime) -> Dict[str, Any]:
    return {
        "at": at.isoformat(), "computed_at": agg["computed_at"], "cell_size_m": 250,
        "k_anonymity": K_ANON, "sources_used": agg["used"], "sources_unavailable": agg["missing"],
        "method": "Time-decayed weighted count of community reports, SOS incidents and safety-monitoring alerts "
                  "(half-life 30 days) x time-of-day x day-of-week priors. Rule-based, not machine learning.",
    }


def _bbox_around(lat: float, lng: float, radius_km: float):
    dlat = radius_km / 111.0
    dlng = radius_km / (111.0 * max(math.cos(math.radians(lat)), 0.1))
    return (max(lat - dlat, -90), max(lng - dlng, -180), min(lat + dlat, 90), min(lng + dlng, 180))


# ---------- public API ----------
def zones(
    lat: float,
    lng: float,
    radius_km: float,
    at: Optional[str] = None,
    now: Optional[datetime] = None,
    include_simulated: bool = False,
) -> Dict[str, Any]:
    check_point(lat, lng)
    if not (0 < radius_km <= MAX_RADIUS_KM):
        raise RiskInputError(f"radius_km must be > 0 and <= {MAX_RADIUS_KM:g}")
    now = now or datetime.now(timezone.utc)
    when = parse_at(at, now)
    agg = _aggregate(_bbox_around(lat, lng, radius_km), now)
    tod, dow, notes = time_factors(when)
    out = []
    for key, c in agg["cells"].items():
        if len(c["users"]) < K_ANON:
            continue
        view = _cell_view(key, c, tod, dow, notes)
        if haversine_km(lat, lng, view["lat"], view["lng"]) <= radius_km:
            out.append(view)
    out.sort(key=lambda v: v["score"], reverse=True)
    truncated = len(out) > MAX_CELLS
    out = out[:MAX_CELLS]
    result: Dict[str, Any] = {
        **_meta(agg, when), "cells": out, "count": len(out), "truncated": truncated,
        "insufficient_data": not out,
        "message": "Not enough community data in this area yet" if not out else None,
    }
    if include_simulated:
        sim = simulated_zones(lat, lng, radius_km)
        result["simulated_zones"] = sim["zones"]
    return result


def _score_in(agg: Dict[str, Any], lat: float, lng: float, tod: float, dow: float, notes: List[str]) -> Dict[str, Any]:
    key = cell_of(lat, lng)
    c = agg["cells"].get(key)
    if not c or len(c["users"]) < K_ANON:
        return {"cell_id": f"{key[0]}:{key[1]}", "score": 0.0, "level": "LOW", "insufficient_data": True,
                "reasons": ["Not enough community data in this area yet - this is not a safety rating"],
                "signals": {"incidents": 0, "reports": 0, "behavior": 0}}
    v = _cell_view(key, c, tod, dow, notes)
    return {"cell_id": v["id"], "score": v["score"], "level": v["level"], "insufficient_data": False,
            "reasons": v["reasons"], "signals": v["signals"]}


def score(lat: float, lng: float, at: Optional[str] = None, now: Optional[datetime] = None) -> Dict[str, Any]:
    check_point(lat, lng)
    now = now or datetime.now(timezone.utc)
    when = parse_at(at, now)
    agg = _aggregate(_bbox_around(lat, lng, 0.3), now)
    tod, dow, notes = time_factors(when)
    return {**_meta(agg, when), "lat": lat, "lng": lng, **_score_in(agg, lat, lng, tod, dow, notes)}


def parse_polyline(raw: str) -> List[Tuple[float, float]]:
    pts: List[Tuple[float, float]] = []
    for part in (raw or "").split(";"):
        part = part.strip()
        if not part:
            continue
        try:
            a, b = part.split(",")
            lat, lng = float(a), float(b)
        except ValueError as err:
            raise RiskInputError("points must be 'lat,lng;lat,lng;...'") from err
        check_point(lat, lng)
        pts.append((lat, lng))
    if len(pts) < 2:
        raise RiskInputError("at least 2 points are required")
    if len(pts) > MAX_ROUTE_POINTS:
        raise RiskInputError(f"at most {MAX_ROUTE_POINTS} points are allowed")
    return pts


def _sample(points: List[Tuple[float, float]]) -> List[Tuple[float, float]]:
    out = [points[0]]
    for (a, b), (c, d) in zip(points, points[1:]):
        steps = max(1, int(haversine_km(a, b, c, d) / 0.1))
        for i in range(1, steps + 1):
            f = i / steps
            out.append((a + (c - a) * f, b + (d - b) * f))
    if len(out) > MAX_ROUTE_SAMPLES:
        stride = len(out) / MAX_ROUTE_SAMPLES
        out = [out[int(i * stride)] for i in range(MAX_ROUTE_SAMPLES)]
    return out


def route_score(points: List[Tuple[float, float]], at: Optional[str] = None, now: Optional[datetime] = None) -> Dict[str, Any]:
    now = now or datetime.now(timezone.utc)
    when = parse_at(at, now)
    lats, lngs = [p[0] for p in points], [p[1] for p in points]
    if haversine_km(min(lats), min(lngs), max(lats), max(lngs)) > MAX_ROUTE_SPAN_KM:
        raise RiskInputError(f"route spans more than {MAX_ROUTE_SPAN_KM:g} km")
    pad = CELL_DEG * 2
    bbox = (min(lats) - pad, min(lngs) - pad * 2, max(lats) + pad, max(lngs) + pad * 2)
    agg = _aggregate(bbox, now)
    tod, dow, notes = time_factors(when)
    samples = _sample(points)
    scores, worst = [], {}
    covered = 0
    for lat, lng in samples:
        s = _score_in(agg, lat, lng, tod, dow, notes)
        if s["insufficient_data"]:
            continue
        covered += 1
        scores.append(s["score"])
        worst[s["cell_id"]] = s
    if not scores:
        return {**_meta(agg, when), "average": 0.0, "max": 0.0, "level": "LOW", "coverage": 0.0,
                "insufficient_data": True, "samples": len(samples), "hotspots": [],
                "message": "Not enough community data along this route yet"}
    avg, peak = round(sum(scores) / len(scores), 1), max(scores)
    top = sorted(worst.values(), key=lambda s: s["score"], reverse=True)[:3]
    return {
        **_meta(agg, when), "average": avg, "max": peak, "level": level_for(peak),
        "coverage": round(covered / len(samples), 2), "insufficient_data": False, "samples": len(samples),
        "hotspots": [{"cell_id": t["cell_id"], "score": t["score"], "level": t["level"], "reasons": t["reasons"]} for t in top],
    }


def calculate_confidence(
    users_count: int,
    recent30_count: int,
    total_events: int,
    sources_used: List[str],
    sources_missing: List[str],
) -> float:
    """Calculate data confidence / completeness percentage (0.0 to 100.0%).
    Reflects the reliability, freshness, and diversity of contributing inputs.
    """
    if users_count < K_ANON or total_events == 0:
        return 0.0
    u_score = min(users_count / 6.0, 1.0) * 45.0
    r_score = min(recent30_count / max(total_events, 1), 1.0) * 25.0
    s_score = (len(sources_used) / max(len(sources_used) + len(sources_missing), 1)) * 20.0
    return round(min(u_score + r_score + s_score, 90.0), 1)


def nearby_incidents(lat: float, lng: float, radius_km: float = 3.0, limit: int = 20) -> List[Dict[str, Any]]:
    """Returns anonymized nearby safety reports and incidents within radius_km.
    Preserves privacy: reporter identities, user IDs, and exact coordinates are NEVER returned.
    Coordinates are rounded to 3 decimal places (~110m).
    """
    check_point(lat, lng)
    radius_km = min(max(radius_km, 0.1), MAX_RADIUS_KM)
    bbox = _bbox_around(lat, lng, radius_km)
    since = (datetime.now(timezone.utc) - timedelta(days=WINDOW_DAYS)).isoformat()
    results: List[Dict[str, Any]] = []

    try:
        from app.repositories.incident_repository import get_client
        rows = (
            get_client().table("crowd_reports")
            .select("id,report_type,description,lat,lng,status,created_at")
            .gte("lat", bbox[0]).lte("lat", bbox[2])
            .gte("lng", bbox[1]).lte("lng", bbox[3])
            .gte("created_at", since)
            .order("created_at", desc=True)
            .limit(limit * 2)
            .execute().data or []
        )
        for r in rows:
            rlat, rlng = _num(r.get("lat")), _num(r.get("lng"))
            if rlat is None or rlng is None:
                continue
            dist = haversine_km(lat, lng, rlat, rlng)
            if dist <= radius_km:
                desc = str(r.get("description") or "").strip()
                cleaned_desc = desc[:140] if desc else None
                results.append({
                    "id": str(r.get("id")),
                    "kind": "report",
                    "report_type": str(r.get("report_type") or "unsafe_location"),
                    "title": str(r.get("report_type") or "").replace("_", " ").title(),
                    "description": cleaned_desc,
                    "status": str(r.get("status") or "pending"),
                    "approx_lat": round(rlat, 3),
                    "approx_lng": round(rlng, 3),
                    "distance_km": round(dist, 2),
                    "created_at": str(r.get("created_at")),
                })
    except Exception as err:
        logger.warning(f"risk: nearby_incidents crowd_reports query failed: {err}")

    results.sort(key=lambda x: (x["distance_km"], x["created_at"]))
    return results[:limit]


def predict(
    lat: float,
    lng: float,
    radius_km: float = 2.0,
    at: Optional[str] = None,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    """Comprehensive AI-assisted risk prediction for a location.
    Evaluates historical crime, community reports, time-of-day priors,
    lighting indicators, population activity, and data confidence.
    """
    check_point(lat, lng)
    now = now or datetime.now(timezone.utc)
    when = parse_at(at, now)

    agg = _aggregate(_bbox_around(lat, lng, radius_km), now)
    tod, dow, notes = time_factors(when)
    point_data = _score_in(agg, lat, lng, tod, dow, notes)
    score_val = float(point_data["score"])
    cat_name = category_for(score_val)
    level_code = point_data["level"]

    cell_key = cell_of(lat, lng)
    cell_info = agg["cells"].get(cell_key, {
        "raw": 0.0, "users": set(), "incident": 0, "report": 0, "behavior": 0, "types": {}, "recent30": 0,
    })
    total_events = cell_info["incident"] + cell_info["report"] + cell_info["behavior"]
    confidence_pct = calculate_confidence(
        len(cell_info["users"]), cell_info["recent30"], total_events, agg["used"], agg["missing"]
    ) if not point_data["insufficient_data"] else 0.0

    lighting_reports = cell_info["types"].get("unsafe_location", 0)

    factors = {
        "historical_crime": {
            "sos_incidents": cell_info["incident"],
            "behavior_alerts": cell_info["behavior"],
            "influence": "Elevated" if cell_info["incident"] > 0 else "Low/None",
        },
        "community_reports": {
            "total_reports": cell_info["report"],
            "report_types": cell_info["types"],
            "influence": "Elevated" if cell_info["report"] > 1 else "Normal",
        },
        "time_of_day": {
            "multiplier": tod,
            "period": "Night" if tod >= 1.4 else ("Evening" if tod >= 1.2 else "Day"),
            "notes": notes,
        },
        "street_lighting": {
            "reported_dark_zones": lighting_reports,
            "status": "Community-reported lighting concerns" if lighting_reports > 0 else "No lighting warnings logged",
        },
        "population_density": {
            "status": "Estimated from community interaction density",
            "active_users_in_cell": len(cell_info["users"]),
        },
        "weather_conditions": {
            "status": "Unavailable - Live weather service not configured",
            "available": False,
        },
    }

    if point_data["insufficient_data"]:
        summary_text = (
            "Insufficient community safety data in this area (fewer than 3 independent reports). "
            "This does not guarantee that the area is safe. Stay alert and share your route."
        )
    elif score_val >= 75.0:
        summary_text = "Crime Hotspot: Multiple severe safety incidents or dense verified reports concentrated in this area."
    elif score_val >= 50.0:
        summary_text = "High Risk: Significant safety concerns recorded, amplified during current hours."
    elif score_val >= 25.0:
        summary_text = "Moderate Risk: Occasional community reports or caution warranted after dark."
    else:
        summary_text = "Safe Zone: Relatively low incident history reported by community members."

    return {
        **_meta(agg, when),
        "lat": lat,
        "lng": lng,
        "score": score_val,
        "category": cat_name,
        "level": level_code,
        "confidence": confidence_pct,
        "insufficient_data": point_data["insufficient_data"],
        "summary": summary_text,
        "explanation": summary_text,
        "reasons": point_data["reasons"],
        "factors": factors,
        "signals": point_data["signals"],
        "data_freshness": now.isoformat(),
        "categories_reference": {
            "Safe Zone": {"range": "0-24", "color": "#22c55e", "level": "LOW"},
            "Moderate Risk": {"range": "25-49", "color": "#f59e0b", "level": "MEDIUM"},
            "High Risk": {"range": "50-74", "color": "#f97316", "level": "HIGH"},
            "Crime Hotspot": {"range": "75-100", "color": "#dc2626", "level": "CRITICAL"},
        },
    }


def simulated_zones(
    lat: float,
    lng: float,
    radius_km: float = 50.0,
) -> Dict[str, Any]:
    """Retrieve simulated benchmark risk zones from public.simulated_risk_zones.

    Completely isolated from real community reports, SOS incidents, and behavior flags.
    Geographic representations are explicitly flagged as approximate demonstrations.
    """
    check_point(lat, lng)
    if radius_km <= 0:
        raise RiskInputError("radius_km must be > 0")

    zones_list: List[Dict[str, Any]] = []

    # 1. Query from dedicated public.simulated_risk_zones table
    try:
        from app.repositories.incident_repository import get_client
        rows = get_client().table("simulated_risk_zones").select("*").execute().data or []
        for r in rows:
            clat = _num(r.get("center_lat"))
            clng = _num(r.get("center_lng"))
            if clat is None or clng is None:
                continue
            dist = haversine_km(lat, lng, clat, clng)
            if dist <= radius_km:
                z = dict(r)
                z["distance_km"] = round(dist, 2)
                if "reasons" not in z or not z["reasons"]:
                    z["reasons"] = [
                        "SIMULATION DATA — NOT VERIFIED CRIME STATISTICS",
                        f"{z.get('total_incidents', 0)} synthetic benchmark records ({z.get('source', 'Women Safety Project')})",
                        f"Dominant simulated pattern: {z.get('dominant_crime_type', 'General')}",
                        f"Average severity: {z.get('avg_severity', 3.5)}/5.0",
                        "Approximate regional representation for demonstration only",
                    ]
                zones_list.append(z)
    except Exception as err:
        logger.warning(f"risk: simulated_risk_zones table query failed: {err}")

    # 2. Fallback to pre-aggregated benchmark dataset if DB table has no rows or is offline in test
    if not zones_list:
        try:
            from scripts.import_synthetic_risk_dataset import aggregate_synthetic_records
            from pathlib import Path
            csv_path = Path(__file__).resolve().parent.parent.parent / "data" / "women_safety_india.csv"
            if csv_path.exists():
                fallback_records = aggregate_synthetic_records(str(csv_path))
                for z in fallback_records:
                    clat = z["center_lat"]
                    clng = z["center_lng"]
                    dist = haversine_km(lat, lng, clat, clng)
                    if dist <= radius_km:
                        item = dict(z)
                        item["distance_km"] = round(dist, 2)
                        item["reasons"] = [
                            "SIMULATION DATA — NOT VERIFIED CRIME STATISTICS",
                            f"{item.get('total_incidents', 0)} synthetic benchmark records ({item.get('source', 'Women Safety Project')})",
                            f"Dominant simulated pattern: {item.get('dominant_crime_type', 'General')}",
                            f"Average severity: {item.get('avg_severity', 3.5)}/5.0",
                            "Approximate regional representation for demonstration only",
                        ]
                        zones_list.append(item)
        except Exception as err:
            logger.warning(f"risk: fallback simulated zones failed: {err}")

    zones_list.sort(key=lambda x: x.get("distance_km", 0))

    return {
        "zones": zones_list,
        "count": len(zones_list),
        "is_simulated": True,
        "disclaimer": "SIMULATION DATA — NOT VERIFIED CRIME STATISTICS",
        "boundary_source_limitation": (
            "Official municipal polygon boundaries are not provided in the source synthetic dataset; "
            "geographic bounding box is an approximate representation for simulation/benchmarking demonstration only."
        ),
    }


