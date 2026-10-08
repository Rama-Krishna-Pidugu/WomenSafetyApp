import json
import math
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, Optional

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import HTMLResponse

from app.core.config import BASE_DIR, settings
from app.db.session import SessionLocal
from app.models.tracking_session import TrackingPoint, TrackingSession
from app.schemas.gps import (
    FamilyLiveTrackingData,
    GeofenceCheckRequest,
    GeofenceCheckResponse,
    TrackingPointsResponse,
    TrackingSessionCreateRequest,
    TrackingSessionResponse,
)

router = APIRouter(prefix="/gps", tags=["GPS Module"])

# Serialises writes so concurrent phone/web pings cannot corrupt a session row.
_write_lock = threading.Lock()

MAX_TRAIL_POINTS = 300
TRAIL_SAMPLE_EVERY = 1  # store every point up to MAX_TRAIL_POINTS
AVG_SPEED_KMPH = 15.0
DEFAULT_WEB_TEMPLATE = Path(BASE_DIR).parent / "web" / "track.html"

FIREBASE_CONFIG = {
    "projectId": settings.FIREBASE_PROJECT_ID or "women-safety-3d446",
    "databaseURL": "https://women-safety-3d446-default-rtdb.firebaseio.com",
    "authDomain": "women-safety-3d446.firebaseapp.com",
    "storageBucket": "women-safety-3d446.appspot.com",
}


def _utc_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def calculate_haversine_meters(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    earth_radius_m = 6371000.0
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    d_phi = math.radians(lat2 - lat1)
    d_lambda = math.radians(lng2 - lng1)
    a = math.sin(d_phi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(d_lambda / 2) ** 2
    return 2 * earth_radius_m * math.asin(math.sqrt(a))


def public_base_url(request: Optional[Request] = None) -> str:
    """Absolute origin that a browser anywhere on the internet can reach."""
    if settings.TRACKING_PUBLIC_URL:
        return settings.TRACKING_PUBLIC_URL.rstrip("/")

    if request is not None:
        forwarded_proto = request.headers.get("x-forwarded-proto")
        forwarded_host = request.headers.get("x-forwarded-host") or request.headers.get("host")
        if forwarded_proto and forwarded_host:
            return f"{forwarded_proto}://{forwarded_host}".rstrip("/")
        return str(request.base_url).rstrip("/")

    return "http://localhost:8000"


def _load_track_template() -> str:
    try:
        return DEFAULT_WEB_TEMPLATE.read_text(encoding="utf-8")
    except OSError:
        return "<!DOCTYPE html><html><body><h1>Tracking page not found</h1></body></html>"


def _render_track_page(session_id: Optional[str], request: Optional[Request] = None) -> HTMLResponse:
    base = public_base_url(request)
    config = {
        "sessionId": session_id,
        "apiBase": f"{base}{settings.API_V1_STR}",
        "publicBase": base,
        "firebase": FIREBASE_CONFIG,
        "pollIntervalMs": 3000,
    }
    html = _load_track_template()
    injection = (
        "<script>window.__TRACKING_CONFIG__ = "
        + json.dumps(config)
        + ";</script>\n</head>"
    )
    if "</head>" in html:
        html = html.replace("</head>", injection, 1)
    return HTMLResponse(content=html)


async def track_web_page(session_id: Optional[str] = None, request: Optional[Request] = None) -> HTMLResponse:
    """Renders the real live-tracking web page (web/track.html) with runtime config."""
    return _render_track_page(session_id, request)


def _recompute_derived(session: TrackingSession) -> None:
    if (
        session.current_lat is None
        or session.current_lng is None
        or session.destination_lat is None
        or session.destination_lng is None
    ):
        return

    distance_m = calculate_haversine_meters(
        session.current_lat, session.current_lng, session.destination_lat, session.destination_lng
    )
    session.distance_remaining_km = round(distance_m / 1000.0, 2)
    session.eta_minutes = int(round((distance_m / 1000.0) / AVG_SPEED_KMPH * 60))


def _to_response(session: TrackingSession) -> FamilyLiveTrackingData:
    return FamilyLiveTrackingData(
        session_id=session.session_id,
        user_id=session.user_id,
        user_name=session.user_name,
        current_lat=session.current_lat,
        current_lng=session.current_lng,
        destination_name=session.destination_name,
        destination_lat=session.destination_lat,
        destination_lng=session.destination_lng,
        distance_remaining_km=session.distance_remaining_km or 0.0,
        eta_minutes=session.eta_minutes or 0,
        battery_level=session.battery_level or 0,
        last_updated_at=session.last_updated_at,
        is_active=bool(session.is_active),
        is_sos=bool(getattr(session, "is_sos", False)),
    )


def _new_session_id() -> str:
    return f"trk_{uuid.uuid4().hex[:12]}"


@router.post("/session/start", response_model=TrackingSessionResponse)
def start_tracking_session(payload: TrackingSessionCreateRequest, request: Request):
    session_id = _new_session_id()
    now = _utc_now()

    with _write_lock, SessionLocal() as db:
        session = TrackingSession(
            session_id=session_id,
            user_id=payload.user_id or "usr_default",
            user_name=payload.user_name or "Aegis User",
            destination_name=payload.destination_name or "Safe Destination",
            destination_lat=payload.destination_lat,
            destination_lng=payload.destination_lng,
            battery_level=100,
            started_at=now,
            last_updated_at=now,
            is_active=True,
            is_sos=bool(payload.is_sos),
        )
        db.add(session)
        db.commit()

    return TrackingSessionResponse(
        session_id=session_id,
        share_url=f"{public_base_url(request)}/track/{session_id}",
        started_at=now,
        status="active",
    )


@router.post("/ping")
def receive_location_ping(payload: Dict[str, Any]):
    session_id = payload.get("session_id") or payload.get("sessionId") or _new_session_id()
    lat = payload.get("latitude", payload.get("lat"))
    lng = payload.get("longitude", payload.get("lng"))
    if lat is None or lng is None:
        raise HTTPException(status_code=422, detail="latitude/longitude are required")
    try:
        lat, lng = float(lat), float(lng)
    except (TypeError, ValueError):
        raise HTTPException(status_code=422, detail="latitude/longitude must be numbers")

    user_name = payload.get("user_name") or payload.get("userName")
    battery = payload.get("battery_level", payload.get("batteryLevel"))
    accuracy = payload.get("accuracy")
    is_active = payload.get("is_active", payload.get("active", True))
    if isinstance(is_active, str):
        is_active = is_active.strip().lower() in {"1", "true", "yes", "on"}
    else:
        is_active = bool(is_active)

    raw_is_sos = payload.get("is_sos", payload.get("isSos"))
    if isinstance(raw_is_sos, str):
        is_sos = raw_is_sos.strip().lower() in {"1", "true", "yes", "on"}
    else:
        is_sos = bool(raw_is_sos) if raw_is_sos is not None else False

    def _as_float(value: Any) -> Optional[float]:
        try:
            return float(value) if value is not None else None
        except (TypeError, ValueError):
            return None

    try:
        battery = int(battery) if battery is not None else None
    except (TypeError, ValueError):
        battery = None

    with _write_lock, SessionLocal() as db:
        session = db.get(TrackingSession, session_id)
        created = session is None
        if created:
            session = TrackingSession(
                session_id=session_id,
                user_id=payload.get("user_id") or payload.get("userId") or "usr_default",
                user_name=user_name or "Aegis User",
                destination_lat=_as_float(payload.get("destination_lat")),
                destination_lng=_as_float(payload.get("destination_lng")),
                destination_name=payload.get("destination_name") or "Safe Destination",
                started_at=_utc_now(),
                last_updated_at=_utc_now(),
                is_active=True,
                is_sos=is_sos,
            )
            db.add(session)

        session.current_lat = lat
        session.current_lng = lng
        if user_name:
            session.user_name = user_name
        if battery is not None:
            session.battery_level = max(0, min(100, battery))
        session.is_active = bool(is_active)
        if is_sos:
            # A session that ever reported SOS stays flagged: later pings that
            # omit the flag must not silently downgrade the alert.
            session.is_sos = True
        session.last_updated_at = _utc_now()

        if (
            session.destination_lat is None
            and session.destination_lng is None
            and not created
        ):
            session.destination_lat = lat
            session.destination_lng = lng

        _recompute_derived(session)

        current_point_count = session.point_count or 0
        should_store_point = current_point_count % TRAIL_SAMPLE_EVERY == 0
        if is_active and should_store_point:
            db.add(
                TrackingPoint(
                    session_id=session_id,
                    lat=lat,
                    lng=lng,
                    accuracy=_as_float(accuracy),
                    recorded_at=session.last_updated_at,
                )
            )
            session.point_count = (session.point_count or 0) + 1

            overflow = (
                db.query(TrackingPoint)
                .filter(TrackingPoint.session_id == session_id)
                .count()
                - MAX_TRAIL_POINTS
            )
            if overflow > 0:
                stale = (
                    db.query(TrackingPoint)
                    .filter(TrackingPoint.session_id == session_id)
                    .order_by(TrackingPoint.id.asc())
                    .limit(overflow)
                    .all()
                )
                for row in stale:
                    db.delete(row)

        db.commit()
        updated_at = session.last_updated_at

    return {"status": "success", "session_id": session_id, "updated_at": updated_at}


@router.get("/session/{session_id}", response_model=FamilyLiveTrackingData)
def get_tracking_session(session_id: str):
    with SessionLocal() as db:
        session = db.get(TrackingSession, session_id)
        if session is None:
            raise HTTPException(
                status_code=404,
                detail=f"Tracking session '{session_id}' has not started yet.",
            )
        return _to_response(session)


@router.get("/session/{session_id}/points", response_model=TrackingPointsResponse)
def get_tracking_points(session_id: str):
    with SessionLocal() as db:
        session = db.get(TrackingSession, session_id)
        if session is None:
            raise HTTPException(
                status_code=404,
                detail=f"Tracking session '{session_id}' has not started yet.",
            )
        rows = (
            db.query(TrackingPoint)
            .filter(TrackingPoint.session_id == session_id)
            .order_by(TrackingPoint.id.asc())
            .all()
        )
        return TrackingPointsResponse(
            session_id=session_id,
            total=len(rows),
            points=[
                {"lat": row.lat, "lng": row.lng, "recorded_at": row.recorded_at}
                for row in rows
            ],
        )


@router.post("/session/{session_id}/stop")
def stop_tracking_session(session_id: str):
    with _write_lock, SessionLocal() as db:
        session = db.get(TrackingSession, session_id)
        if session is None:
            raise HTTPException(
                status_code=404,
                detail=f"Tracking session '{session_id}' has not started yet.",
            )
        session.is_active = False
        session.last_updated_at = _utc_now()
        db.commit()

    return {"status": "success", "message": f"Tracking session {session_id} stopped."}


@router.post("/geofence/check", response_model=GeofenceCheckResponse)
def check_geofence(payload: GeofenceCheckRequest):
    dist = calculate_haversine_meters(
        payload.current_lat, payload.current_lng,
        payload.center_lat, payload.center_lng
    )
    is_inside = dist <= payload.radius_meters
    return GeofenceCheckResponse(
        is_inside=is_inside,
        distance_meters=round(dist, 1),
        zone_name="Safe Corridor Zone"
    )
