"""Rule-based threat assessment (modules 5 + 18). No ML model: every point is listed in the reasons.

Score = min(100, sum of the components below). Weights:
  behavior      0.5 x on-device behaviour score (0-100)                          max 50
  night         22:00-05:00 -> 12 ; 20:00-22:00 or 05:00-06:00 -> 6               max 12
  hotspot       crime_hotspots within 1.5 km: high/hotspot 15, moderate 8         } location
  crowd         crowd_reports within 1 km, last 30 d: 4 each                      } total
  incidents     SOS incidents (any user, counted only) within 1 km, 30 d: 3 each } capped at 25
  deviation     off the journey route: >500 m 20, >200 m 12, >100 m 6             max 20
  overdue       journey past planned ETA by >10 min                               8
  persistence   >=3 MEDIUM+ behaviour events stored in the last 15 min            8
Levels: LOW <25, MEDIUM <50, HIGH <75, CRITICAL >=75.
Guard: location/time context alone can never raise an alarm. Without a live signal (behaviour score >= 25,
deviation > 100 m, overdue or persistence) the level is capped at MEDIUM.
HIGH+ only *recommends* the cancellable SOS countdown; the server never starts an SOS.
Missing tables / queries that fail contribute no signal.
"""
import math
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

from app.core.logging import logger
from app.repositories.behavior_repository import BehaviorRepository
from app.repositories.incident_repository import get_client
from app.repositories.journey_repository import JourneyRepository
from app.schemas.threat import AnalyzeRequest
from app.services.system_log import MODULE_BEHAVIOR, log_event

BEHAVIOR_FACTOR = 0.5
LOCATION_CAP = 25
HOTSPOT_RADIUS_KM, REPORT_RADIUS_KM = 1.5, 1.0
LOOKBACK_DAYS = 30
LIVE_BEHAVIOR_MIN = 25
LEVELS = ((75, "CRITICAL"), (50, "HIGH"), (25, "MEDIUM"), (0, "LOW"))
HOTSPOT_POINTS = {"hotspot": 15, "high": 15, "moderate": 8, "low": 0}


def haversine_m(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lng2 - lng1) / 2) ** 2
    return 2 * 6371000.0 * math.asin(math.sqrt(a))


def distance_to_route_m(lat: float, lng: float, route: List[List[float]]) -> Optional[float]:
    """Shortest distance from a point to a [[lat,lng],...] polyline (local flat-earth projection)."""
    pts = [p for p in route if isinstance(p, (list, tuple)) and len(p) >= 2]
    if not pts:
        return None
    kx = 111320.0 * math.cos(math.radians(lat))
    ky = 110540.0

    def xy(p):
        return ((p[1] - lng) * kx, (p[0] - lat) * ky)

    if len(pts) == 1:
        x, y = xy(pts[0])
        return math.hypot(x, y)
    best = math.inf
    for a, b in zip(pts, pts[1:]):
        ax, ay = xy(a)
        bx, by = xy(b)
        dx, dy = bx - ax, by - ay
        seg = dx * dx + dy * dy
        t = 0.0 if seg == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / seg))
        best = min(best, math.hypot(ax + t * dx, ay + t * dy))
    return best


def level_for(score: float) -> str:
    for floor, name in LEVELS:
        if score >= floor:
            return name
    return "LOW"


def _coords(row: Dict[str, Any]) -> Optional[Tuple[float, float]]:
    lat = row.get("lat", row.get("latitude"))
    lng = row.get("lng", row.get("longitude"))
    try:
        return (float(lat), float(lng))
    except (TypeError, ValueError):
        return None


def _safe_rows(table: str, since_iso: Optional[str] = None, limit: int = 500) -> List[Dict[str, Any]]:
    try:
        q = get_client().table(table).select("*")
        if since_iso:
            q = q.gte("created_at", since_iso)
        return q.limit(limit).execute().data or []
    except Exception as err:  # noqa: BLE001 - missing table / transient error == no signal
        logger.debug(f"threat_service: {table} unavailable ({err})")
        return []


def _near(rows: List[Dict[str, Any]], lat: float, lng: float, radius_m: float) -> List[Dict[str, Any]]:
    out = []
    for r in rows:
        c = _coords(r)
        if c and haversine_m(lat, lng, c[0], c[1]) <= radius_m:
            out.append(r)
    return out


def location_signals(lat: float, lng: float, now: datetime) -> List[Dict[str, Any]]:
    since = (now - timedelta(days=LOOKBACK_DAYS)).isoformat()
    out: List[Dict[str, Any]] = []

    hot = 0
    for row in _near(_safe_rows("crime_hotspots"), lat, lng, HOTSPOT_RADIUS_KM * 1000):
        hot = max(hot, HOTSPOT_POINTS.get(str(row.get("risk_level", "")).lower(), 0))
    if hot:
        out.append({"code": "HOTSPOT", "label": "Inside a mapped high-risk area", "points": hot})

    reports = _near(_safe_rows("crowd_reports", since), lat, lng, REPORT_RADIUS_KM * 1000)
    if reports:
        out.append({"code": "CROWD_REPORTS",
                    "label": f"{len(reports)} community safety report(s) nearby in the last {LOOKBACK_DAYS} days",
                    "points": 4 * len(reports)})

    incidents = _near(_safe_rows("safety_incidents", since), lat, lng, REPORT_RADIUS_KM * 1000)
    if incidents:
        out.append({"code": "RECENT_INCIDENTS", "label": f"{len(incidents)} recent SOS alert(s) nearby",
                    "points": 3 * len(incidents)})

    total = sum(s["points"] for s in out)
    if total > LOCATION_CAP:  # scale proportionally so the reasons still add up to the cap
        f = LOCATION_CAP / total
        for s in out:
            s["points"] = round(s["points"] * f, 1)
    return out


def _parse_dt(v: Any) -> Optional[datetime]:
    try:
        d = datetime.fromisoformat(str(v).replace("Z", "+00:00"))
        return d if d.tzinfo else d.replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return None


def _recommendation(level: str) -> Dict[str, Any]:
    if level in ("HIGH", "CRITICAL"):
        return {"action": "prompt_sos_countdown", "requires_user_confirmation": True, "auto_sos": False,
                "message": "Several safety signals are raised. Are you safe? You can start the SOS countdown, or dismiss this."}
    if level == "MEDIUM":
        return {"action": "check_in", "requires_user_confirmation": True, "auto_sos": False,
                "message": "Some unusual signals were noticed. Stay aware and check in if anything feels wrong."}
    return {"action": "none", "requires_user_confirmation": True, "auto_sos": False,
            "message": "No unusual safety signals."}


def assess(uid: str, req: AnalyzeRequest, now: Optional[datetime] = None) -> Dict[str, Any]:
    now = now or datetime.now(timezone.utc)
    reasons: List[Dict[str, Any]] = []
    live = False

    if req.behavior and req.behavior.score > 0:
        pts = round(req.behavior.score * BEHAVIOR_FACTOR, 1)
        named = ", ".join(s.replace("_", " ").lower() for s in req.behavior.signals[:5])
        reasons.append({"code": "BEHAVIOR", "label": "On-device movement analysis" + (f": {named}" if named else ""),
                        "points": pts})
        live = live or req.behavior.score >= LIVE_BEHAVIOR_MIN

    hour = req.local_hour if req.local_hour is not None else now.hour
    if hour >= 22 or hour < 5:
        reasons.append({"code": "NIGHT", "label": "Late-night travel (22:00-05:00)", "points": 12})
    elif hour >= 20 or hour == 5:
        reasons.append({"code": "EVENING", "label": "Evening / early-morning hours", "points": 6})

    if req.latitude is not None and req.longitude is not None:
        reasons.extend(location_signals(req.latitude, req.longitude, now))

    deviation = req.route_deviation_m
    journey_id = None
    try:
        if req.journey_id:
            j = JourneyRepository().get_owned(uid, req.journey_id)
            if j and j.get("status") == "ACTIVE":
                journey_id = j["id"]
                if req.latitude is not None and req.longitude is not None and j.get("route"):
                    d = distance_to_route_m(req.latitude, req.longitude, j["route"])
                    if d is not None:
                        deviation = d
                eta = _parse_dt(j.get("planned_eta_at"))
                if eta and now - eta > timedelta(minutes=10):
                    reasons.append({"code": "OVERDUE", "label": "Past the planned arrival time", "points": 8})
                    live = True
    except Exception as err:  # noqa: BLE001
        logger.debug(f"threat_service: journey lookup failed ({err})")
    if deviation is not None and deviation > 100:
        pts = 20 if deviation > 500 else 12 if deviation > 200 else 6
        reasons.append({"code": "ROUTE_DEVIATION", "label": f"About {int(deviation)} m away from the planned route",
                        "points": pts})
        live = True

    try:
        recent = BehaviorRepository().recent_for_user(uid, (now - timedelta(minutes=15)).isoformat())
        strong = sum(1 for r in recent if str(r.get("severity", "")).upper() in ("MEDIUM", "HIGH", "CRITICAL"))
        if strong >= 3:
            reasons.append({"code": "PERSISTENT_SIGNALS", "label": "Repeated warning signals in the last 15 minutes",
                            "points": 8})
            live = True
    except Exception as err:  # noqa: BLE001
        logger.debug(f"threat_service: behavior history unavailable ({err})")

    score = min(100, round(sum(r["points"] for r in reasons)))
    level = level_for(score)
    capped = False
    if not live and level in ("HIGH", "CRITICAL"):
        level, score, capped = "MEDIUM", min(score, 49), True
    result = {"score": score, "threat_level": level, "reasons": reasons,
              "recommendation": _recommendation(level), "capped": capped}

    if level in ("HIGH", "CRITICAL"):
        _record(uid, req, result, journey_id)
    return result


def _record(uid: str, req: AnalyzeRequest, result: Dict[str, Any], journey_id: Optional[str]) -> None:
    codes = [r["code"] for r in result["reasons"]]
    try:
        BehaviorRepository().add_many(uid, [{
            "signal": "AI_THREAT_ASSESSMENT", "score": result["score"], "severity": result["threat_level"],
            "journey_id": journey_id, "client_event_id": req.client_event_id,
            "data": {"reasons": codes, "method": "rule-based"},
        }])
    except Exception as err:  # noqa: BLE001
        logger.warning(f"threat_service: behavior event write failed ({err})")
    log_event(MODULE_BEHAVIOR, "AI_THREAT_" + result["threat_level"], user_id=uid,
              level="WARNING", data={"score": result["score"], "reasons": codes, "journey_id": journey_id})
