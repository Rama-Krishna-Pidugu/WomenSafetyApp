"""Danger score for a fresh SOS (0-100). Deliberately simple and explainable: a sum of capped signals.

  trigger type   BUTTON 60, POWER_BUTTON 55, SHAKE 50, VOICE 65, WEARABLE 60, JOURNEY 70,
                 AUTOMATIC_THREAT_DETECTION 65, anything else 50. (Journey escalations and voice
                 keywords are less likely to be accidental than a shake.)
  time of day    +15 between 22:00 and 05:00 local, +8 between 19:00 and 22:00 and 05:00-06:00.
                 Local time = UTC + the client's ``utc_offset_minutes`` (UTC when not supplied).
  journey state  +10 when the user has an ACTIVE Safe Journey (they were already travelling).
  nearby history +5 per OTHER users' incident within 1 km in the last 24 h, capped at +15
                 (only a count is used; no other user's data is read out).

The score is a triage hint for the user's own incident view and the safety team, not a prediction.
Each signal is returned so the timeline shows why the score is what it is.
"""
import math
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from app.core.logging import logger

TRIGGER_BASE = {
    "BUTTON": 60, "MANUAL_BUTTON": 60, "BUTTON_PRESS": 60, "POWER_BUTTON": 55, "SHAKE": 50, "VOICE": 65,
    "WEARABLE": 60, "JOURNEY": 70, "AUTOMATIC_THREAT_DETECTION": 65,
}
DEFAULT_BASE = 50
NEARBY_RADIUS_M = 1000.0
NEARBY_WINDOW_H = 24
NEARBY_PER_INCIDENT = 5
NEARBY_CAP = 15


def haversine_m(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lng2 - lng1) / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def time_of_day_points(now_utc: datetime, utc_offset_minutes: int = 0) -> int:
    hour = (now_utc + timedelta(minutes=utc_offset_minutes)).hour
    if hour >= 22 or hour < 5:
        return 15
    if 19 <= hour < 22 or hour == 5:
        return 8
    return 0


def compute_danger_score(
    db: Any,
    firebase_uid: str,
    trigger_type: str,
    latitude: Optional[float],
    longitude: Optional[float],
    utc_offset_minutes: int = 0,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    """Returns {"score": int, "factors": [{"signal", "points", "detail"}]}. Never raises."""
    now = now or datetime.now(timezone.utc)
    key = (trigger_type or "").upper()
    base = TRIGGER_BASE.get(key, DEFAULT_BASE)
    factors: List[Dict[str, Any]] = [{"signal": "trigger", "points": base, "detail": key or "UNKNOWN"}]

    tod = time_of_day_points(now, max(-840, min(840, int(utc_offset_minutes or 0))))
    if tod:
        factors.append({"signal": "time_of_day", "points": tod, "detail": "evening/night"})

    try:
        rows = (
            db.table("journeys").select("id").eq("user_id", firebase_uid).eq("status", "ACTIVE").limit(1).execute().data
        )
        if rows:
            factors.append({"signal": "journey_active", "points": 10, "detail": "Safe Journey in progress"})
    except Exception as err:  # noqa: BLE001
        logger.debug(f"sos_scoring: journey lookup skipped: {err}")

    if latitude is not None and longitude is not None:
        try:
            since = (now - timedelta(hours=NEARBY_WINDOW_H)).isoformat()
            rows = (
                db.table("safety_incidents")
                .select("user_id,latitude,longitude")
                .gte("created_at", since)
                .limit(500)
                .execute()
                .data
                or []
            )
            nearby = sum(
                1
                for r in rows
                if r.get("user_id") != firebase_uid
                and r.get("latitude") is not None
                and r.get("longitude") is not None
                and haversine_m(latitude, longitude, float(r["latitude"]), float(r["longitude"])) <= NEARBY_RADIUS_M
            )
            if nearby:
                factors.append({
                    "signal": "nearby_incidents",
                    "points": min(NEARBY_CAP, nearby * NEARBY_PER_INCIDENT),
                    "detail": f"{nearby} in last {NEARBY_WINDOW_H}h within 1 km",
                })
        except Exception as err:  # noqa: BLE001
            logger.debug(f"sos_scoring: nearby lookup skipped: {err}")

    score = max(0, min(100, sum(f["points"] for f in factors)))
    return {"score": score, "factors": factors}


def apply_score(db: Any, incident_id: str, score: int) -> None:
    try:
        db.table("safety_incidents").update({"danger_score": score}).eq("id", incident_id).execute()
    except Exception as err:  # noqa: BLE001
        logger.warning(f"sos_scoring: could not store danger score for {incident_id}: {err}")
