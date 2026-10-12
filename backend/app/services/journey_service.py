"""Safe Journey helpers: thresholds merge/clamp, route simplification, circle push, timeline mirror.

Everything that talks to the outside world (push, timeline) is BEST EFFORT: it is logged and never
raises into the request / watchdog.
"""
import math
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Sequence, Tuple

from app.core.config import get_journey_defaults
from app.core.logging import logger

# (min, max) per threshold key. Per-request overrides are clamped into these ranges.
JOURNEY_LIMITS: Dict[str, Tuple[int, int]] = {
    "corridor_m": (20, 2000),
    "off_route_hold_s": (5, 600),
    "regress_m": (20, 2000),
    "regress_window_s": (15, 900),
    "stationary_min": (1, 120),
    "stationary_far_m": (20, 5000),
    "eta_grace_min": (1, 240),
    "prompt_timeout_s": (10, 300),
    "sos_countdown_s": (3, 30),
    "min_accuracy_m": (5, 500),
    "ping_interval_s": (5, 300),
    "watchdog_no_contact_min": (1, 120),
    "watchdog_overdue_min": (1, 240),
    "arrival_radius_m": (10, 1000),
}

MAX_ROUTE_POINTS = 2000

# Journey event types that are also mirrored into the incident timeline.
TIMELINE_EVENT_TYPES = frozenset({
    "JOURNEY_STARTED", "JOURNEY_ENDED", "JOURNEY_ESCALATED", "JOURNEY_SOS_ESCALATED",
    "JOURNEY_OFF_ROUTE_DETECTED", "JOURNEY_MOVING_AWAY", "JOURNEY_STATIONARY", "JOURNEY_GPS_LOST",
    "JOURNEY_BATTERY_LOW", "JOURNEY_ETA_OVERDUE", "JOURNEY_VOICE_DISTRESS",
    "JOURNEY_WATCHDOG_NO_CONTACT", "JOURNEY_WATCHDOG_OVERDUE",
    "VOICE_KEYWORD_DETECTED", "JOURNEY_VOICE_KEYWORD_DETECTED",
    "SOS_COUNTDOWN_STARTED", "JOURNEY_SOS_COUNTDOWN_STARTED",
    "SOS_COUNTDOWN_CANCELLED", "JOURNEY_SOS_COUNTDOWN_CANCELLED",
    "SOS_TRIGGERED", "JOURNEY_SOS_TRIGGERED",
    "JOURNEY_STATUS_CHANGED",
})


# ---------------------------------------------------------------------------- thresholds
def merge_thresholds(overrides: Optional[Dict[str, Any]] = None) -> Dict[str, int]:
    """Server defaults (JOURNEY_DEFAULTS + env) merged with validated, clamped per-journey overrides.

    Raises ValueError for unknown keys or non-numeric values.
    """
    merged = dict(get_journey_defaults())
    for key, raw in (overrides or {}).items():
        if key not in JOURNEY_LIMITS:
            raise ValueError(f"Unknown threshold '{str(key)[:40]}'")
        if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not math.isfinite(raw):
            raise ValueError(f"Threshold '{key}' must be a number")
        lo, hi = JOURNEY_LIMITS[key]
        merged[key] = int(min(max(raw, lo), hi))
    return merged


# ---------------------------------------------------------------------------- geometry
def haversine_m(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def validate_route(route: Sequence[Sequence[float]]) -> List[List[float]]:
    out: List[List[float]] = []
    for pt in route:
        if len(pt) != 2:
            raise ValueError("Each route point must be [lat, lng]")
        lat, lng = float(pt[0]), float(pt[1])
        if not (-90 <= lat <= 90 and -180 <= lng <= 180) or not (math.isfinite(lat) and math.isfinite(lng)):
            raise ValueError("Route point out of range")
        out.append([round(lat, 6), round(lng, 6)])
    return out


def _perp_dist(p, a, b) -> float:
    (px, py), (ax, ay), (bx, by) = p, a, b
    dx, dy = bx - ax, by - ay
    if dx == 0 and dy == 0:
        return math.hypot(px - ax, py - ay)
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def _rdp(points: List[List[float]], eps: float) -> List[List[float]]:
    n = len(points)
    keep = [False] * n
    keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    while stack:
        s, e = stack.pop()
        if e <= s + 1:
            continue
        idx, dmax = -1, 0.0
        for i in range(s + 1, e):
            d = _perp_dist(points[i], points[s], points[e])
            if d > dmax:
                idx, dmax = i, d
        if idx != -1 and dmax > eps:
            keep[idx] = True
            stack.append((s, idx))
            stack.append((idx, e))
    return [p for p, k in zip(points, keep) if k]


def simplify_route(route: List[List[float]], max_points: int = MAX_ROUTE_POINTS) -> List[List[float]]:
    """Route unchanged when <= max_points, else Douglas-Peucker with a growing tolerance (degrees),
    finally uniform sampling as a hard guarantee. Endpoints are always preserved."""
    if len(route) <= max_points:
        return route
    eps = 1e-6
    while eps < 0.05:
        simplified = _rdp(route, eps)
        if len(simplified) <= max_points:
            return simplified
        eps *= 2
    step = (len(route) - 1) / (max_points - 1)
    return [route[min(len(route) - 1, round(i * step))] for i in range(max_points)]


# ---------------------------------------------------------------------------- time
def parse_iso(value: Any) -> Optional[datetime]:
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        dt = value
    else:
        try:
            dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        except ValueError:
            return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def to_iso(dt: Optional[datetime]) -> Optional[str]:
    if dt is None:
        return None
    dt = dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat()


# ---------------------------------------------------------------------------- push + timeline
def get_display_name(firebase_uid: str) -> str:
    try:
        from app.repositories.user_repository import UserRepository

        user = UserRepository().get_by_firebase_uid(firebase_uid)
        name = (user or {}).get("full_name") or ""
        return name.strip().split(" ")[0] or "Your contact"
    except Exception:  # noqa: BLE001
        return "Your contact"


def notify_circle(
    firebase_uid: str,
    event_type: str,
    title: str,
    body: str,
    data: Optional[Dict[str, Any]] = None,
    severity: str = "INFO",
) -> int:
    """Push to the user's Safety Circle via NotificationService.dispatch_safety_event.

    ``title``/``body`` may contain ``{name}``. Returns the number of devices notified; NEVER raises.
    """
    try:
        from app.repositories.user_repository import UserRepository
        from app.services.notification.notification_service import NotificationService

        user = UserRepository().get_by_firebase_uid(firebase_uid)
        if not user:
            logger.info(f"{event_type}: no profile for uid, circle not notified")
            return 0
        name = (user.get("full_name") or "").strip().split(" ")[0] or "Your contact"
        result = NotificationService().dispatch_safety_event(
            user_id=user["id"],
            event_type=event_type,
            title=title.replace("{name}", name),
            body=body.replace("{name}", name),
            data={k: str(v) for k, v in (data or {}).items() if v is not None},
            severity=severity,
        )
        return int(((result or {}).get("push") or {}).get("sent_count") or 0)
    except Exception as err:  # noqa: BLE001 - best effort by contract
        logger.error(f"Safety Circle push {event_type} failed: {err}")
        return 0


def mirror_to_timeline(
    firebase_uid: str,
    incident_id: Optional[str],
    event_type: str,
    *,
    title: str,
    severity: str = "INFO",
    description: Optional[str] = None,
    metadata: Optional[Dict[str, Any]] = None,
    client_event_id: Optional[str] = None,
) -> None:
    """Best-effort copy of a journey event into incident_timeline_events (module 19)."""
    if not incident_id:
        return
    try:
        from app.repositories.incident_repository import IncidentRepository
        from app.schemas.incident import TimelineEventCreate

        IncidentRepository().add_timeline_event(
            incident_id,
            firebase_uid,
            TimelineEventCreate(
                clientEventId=client_event_id,
                eventType=event_type,
                source="JOURNEY",
                severity=severity if severity in ("INFO", "LOW", "MEDIUM", "HIGH", "CRITICAL") else "INFO",
                title=title,
                description=description,
                metadata=metadata,
            ),
            ensure_incident=False,
        )
    except Exception as err:  # noqa: BLE001
        logger.error(f"Timeline mirror {event_type} for incident {incident_id} failed: {err}")


def record_event(
    repo,
    journey: Dict[str, Any],
    event_type: str,
    *,
    severity: str = "INFO",
    data: Optional[Dict[str, Any]] = None,
    occurred_at: Optional[str] = None,
    client_event_id: Optional[str] = None,
    title: Optional[str] = None,
) -> Dict[str, Any]:
    """Store a journey event and mirror key ones to the incident timeline when incident_id is set."""
    row = repo.add_event(
        journey["id"], journey["user_id"], event_type, severity, data, occurred_at, client_event_id
    )
    if event_type in TIMELINE_EVENT_TYPES:
        mirror_to_timeline(
            journey["user_id"],
            journey.get("incident_id"),
            event_type,
            title=title or event_type.replace("_", " ").title(),
            severity=severity,
            metadata={"journey_id": journey["id"], **(data or {})},
            client_event_id=f"journey:{journey['id']}:{client_event_id or row.get('id')}",
        )
    return row
