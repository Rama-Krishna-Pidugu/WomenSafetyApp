"""Safe Journey API (see docs/superpowers/specs/2026-10-09-safe-journey-design.md)."""
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status

from app.api.v1.incidents.errors import to_http_error
from app.core.logging import logger
from app.core.security import get_current_firebase_uid
from app.repositories.incident_repository import IncidentRepository
from app.services import admin_access
from app.repositories.journey_repository import JourneyRepository, now_iso
from app.repositories.tracking_link_repository import TrackingLinkRepository
from app.schemas.incident import IncidentCreate, IncidentLocationCreate
from app.schemas.journey import (
    END_STATUSES,
    JOURNEY_EVENT_TYPES,
    SEVERITIES,
    JourneyCreate,
    JourneyEnd,
    JourneyEscalate,
    JourneyEventCreate,
    JourneyPing,
)
from app.services import journey_service as js
from app.services.base_url import resolve_base_url
from app.services.system_log import (
    MODULE_GPS,
    MODULE_JOURNEY,
    client_ip,
    log_event,
    should_sample_location_log,
)

router = APIRouter(prefix="/journeys", tags=["Safe Journey"])

ESCALATION_DEDUPE_SECONDS = 60


def _authorise_incident(uid: str, incident_id: Optional[str]) -> None:
    """A client-supplied incident id must be the caller's own (or new, then created for them)."""
    if not incident_id:
        return
    try:
        IncidentRepository().create_incident(
            uid, IncidentCreate(clientIncidentId=incident_id, triggerSource="MANUAL_BUTTON")
        )
    except PermissionError:
        raise HTTPException(status_code=403, detail="Incident does not belong to you")
BATTERY_LOW_PERCENT = 10


def _tracking(journey: Dict[str, Any], request: Request) -> Optional[Dict[str, str]]:
    code = journey.get("tracking_code")
    if not code:
        return None
    return {"code": code, "url": f"{resolve_base_url(request)}/t/{code}"}


def _view(journey: Dict[str, Any], request: Request, *, with_route: bool = True) -> Dict[str, Any]:
    out = {
        "id": journey["id"],
        "status": journey["status"],
        "origin": {"lat": journey.get("origin_lat"), "lng": journey.get("origin_lng")},
        "destination": {
            "name": journey.get("dest_name"),
            "lat": journey.get("dest_lat"),
            "lng": journey.get("dest_lng"),
        },
        "planned_eta_at": journey.get("planned_eta_at"),
        "started_at": journey.get("started_at"),
        "ended_at": journey.get("ended_at"),
        "last_ping_at": journey.get("last_ping_at"),
        "last_location": {
            "lat": journey.get("last_lat"),
            "lng": journey.get("last_lng"),
            "accuracy": journey.get("last_accuracy"),
            "battery": journey.get("last_battery"),
        },
        "thresholds": journey.get("thresholds") or {},
        "tracking": _tracking(journey, request),
        "incident_id": journey.get("incident_id"),
        "notify_contact_ids": journey.get("notify_contact_ids") or [],
        "watchdog_stage": journey.get("watchdog_stage") or 0,
    }
    if with_route:
        out["route"] = journey.get("route") or []
    return out


def _owned(repo: JourneyRepository, uid: str, journey_id: str) -> Dict[str, Any]:
    row = repo.get_owned(uid, journey_id)
    if not row:
        raise HTTPException(status_code=404, detail="Journey not found")
    return row


def _eta_text(value: Any) -> str:
    dt = js.parse_iso(value)
    return dt.strftime("%H:%M UTC") if dt else "unknown"


@router.post("", status_code=status.HTTP_201_CREATED)
def start_journey(payload: JourneyCreate, request: Request, response: Response, uid: str = Depends(get_current_firebase_uid)):
    repo = JourneyRepository()
    try:
        thresholds = js.merge_thresholds(payload.thresholds)
        route = js.simplify_route(js.validate_route(payload.route))
    except ValueError as err:
        raise HTTPException(status_code=422, detail=str(err))

    journey_id = payload.id or str(uuid.uuid4())
    try:
        existing = repo.get(journey_id)
        if existing:
            if existing["user_id"] != uid:
                raise HTTPException(status_code=409, detail="Journey id already in use")
            response.status_code = status.HTTP_200_OK  # idempotent replay
            return _view(existing, request)

        now = datetime.now(timezone.utc)
        link = TrackingLinkRepository().create_or_get(uid, journey_id, journey_id=journey_id, ttl_hours=24)
        row = {
            "id": journey_id,
            "user_id": uid,
            "status": "ACTIVE",
            "origin_lat": payload.origin.lat,
            "origin_lng": payload.origin.lng,
            "dest_name": payload.destination.name,
            "dest_lat": payload.destination.lat,
            "dest_lng": payload.destination.lng,
            "route": route,
            "planned_eta_at": js.to_iso(payload.planned_eta_at),
            "started_at": now.isoformat(),
            "last_ping_at": now.isoformat(),  # watchdog counts silence from the start
            "last_lat": payload.origin.lat,
            "last_lng": payload.origin.lng,
            "thresholds": thresholds,
            "tracking_code": link["code"],
            "notify_contact_ids": payload.notify_contact_ids,
            "watchdog_stage": 0,
            "created_at": now.isoformat(),
            "updated_at": now.isoformat(),
        }
        created = repo.create(row)
        js.record_event(repo, created, "JOURNEY_STARTED", data={"destination": payload.destination.name})
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "start journey")

    url = f"{resolve_base_url(request)}/t/{link['code']}"
    dest = payload.destination.name or "their destination"
    js.notify_circle(
        uid,
        "JOURNEY_STARTED",
        "{name} started a journey",
        f"Heading to {dest}, ETA {_eta_text(row['planned_eta_at'])}. Track: {url}",
        data={"journey_id": journey_id, "url": url},
    )
    log_event(MODULE_JOURNEY, "JOURNEY_STARTED", user_id=uid, ip=client_ip(request), data={"journey_id": journey_id})
    return _view(created, request)


@router.get("")
def list_journeys(request: Request, uid: str = Depends(get_current_firebase_uid)):
    try:
        rows = JourneyRepository().list_for_user(uid, 50)
    except Exception as err:
        raise to_http_error(err, "list journeys")
    return {"journeys": [_view(r, request, with_route=False) for r in rows]}


@router.get("/{journey_id}")
def get_journey(journey_id: str, request: Request, uid: str = Depends(get_current_firebase_uid)):
    repo = JourneyRepository()
    try:
        row = _owned(repo, uid, journey_id)
        events = repo.list_events(journey_id)
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "fetch journey")
    return {
        **_view(row, request),
        "events": [
            {
                "id": str(e["id"]),
                "type": e["event_type"],
                "severity": e.get("severity"),
                "data": e.get("data"),
                "occurred_at": e.get("occurred_at"),
                "client_event_id": e.get("client_event_id"),
            }
            for e in events
        ],
    }


@router.post("/{journey_id}/ping")
def ping(journey_id: str, payload: JourneyPing, request: Request, uid: str = Depends(get_current_firebase_uid)):
    repo = JourneyRepository()
    try:
        journey = _owned(repo, uid, journey_id)
        if journey["status"] != "ACTIVE":
            return {"status": journey["status"], "watchdog_stage": journey.get("watchdog_stage") or 0}

        ts = js.to_iso(payload.ts) if payload.ts else now_iso()
        stage = journey.get("watchdog_stage") or 0
        if stage == 1:  # contact restored after a "no contact" alert: re-arm so a new silence alerts again
            stage = 0
        fields = {
            "last_ping_at": now_iso(),
            "last_lat": payload.lat,
            "last_lng": payload.lng,
            "last_accuracy": payload.accuracy,
            "watchdog_stage": stage,
        }
        if payload.battery is not None:
            fields["last_battery"] = payload.battery
        repo.update(journey_id, fields)

        # Sampled structured event logging for location updates
        if should_sample_location_log(f"journey-{journey_id}", 30.0):
            log_event(
                MODULE_GPS,
                "LOCATION_UPDATE_SAVED",
                user_id=uid,
                ip=client_ip(request),
                data={
                    "journey_id": journey_id,
                    "lat": payload.lat,
                    "lng": payload.lng,
                    "accuracy": payload.accuracy,
                    "battery": payload.battery,
                },
            )

        prev_battery = journey.get("last_battery")
        if (
            payload.battery is not None
            and payload.battery <= BATTERY_LOW_PERCENT
            and (prev_battery is None or prev_battery > BATTERY_LOW_PERCENT)
        ):
            js.record_event(
                repo, journey, "JOURNEY_BATTERY_LOW", severity="MEDIUM",
                data={"battery": payload.battery}, client_event_id=f"battery-low-{journey_id}",
            )

        if journey.get("incident_id"):
            try:
                IncidentRepository().add_location_track(
                    journey["incident_id"], uid,
                    IncidentLocationCreate(
                        latitude=payload.lat, longitude=payload.lng,
                        accuracy=payload.accuracy, speed=payload.speed,
                    ),
                )
            except Exception as err:  # noqa: BLE001 - breadcrumb is best effort
                logger.error(f"Journey {journey_id} breadcrumb failed: {err}")
    except HTTPException:
        raise
    except Exception as err:
        log_event(
            MODULE_GPS,
            "LOCATION_UPDATE_FAILED",
            user_id=uid,
            level="ERROR",
            ip=client_ip(request),
            data={"journey_id": journey_id, "error": str(err)},
        )
        raise to_http_error(err, "record journey ping")
    return {"status": "ACTIVE", "watchdog_stage": stage, "ts": ts}


@router.post("/{journey_id}/events", status_code=status.HTTP_201_CREATED)
def add_event(journey_id: str, payload: JourneyEventCreate, request: Request, uid: str = Depends(get_current_firebase_uid)):
    norm_type = payload.type.strip().upper()
    if norm_type not in JOURNEY_EVENT_TYPES:
        raise HTTPException(status_code=422, detail=f"Unsupported event type. Allowed: {sorted(JOURNEY_EVENT_TYPES)}")
    severity = (payload.severity or "INFO").upper()
    if severity not in SEVERITIES:
        raise HTTPException(status_code=422, detail=f"severity must be one of {list(SEVERITIES)}")
    repo = JourneyRepository()
    try:
        journey = _owned(repo, uid, journey_id)
        row = js.record_event(
            repo, journey, norm_type, severity=severity, data=payload.data,
            occurred_at=js.to_iso(payload.occurred_at), client_event_id=payload.client_event_id,
        )
        # Mirror event to system_logs audit table
        log_event(
            MODULE_JOURNEY,
            norm_type,
            user_id=uid,
            level="WARN" if severity in ("HIGH", "CRITICAL") else "INFO",
            ip=client_ip(request),
            data={"journey_id": journey_id, **(payload.data or {})},
        )
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "record journey event")
    return {
        "id": str(row["id"]),
        "type": row["event_type"],
        "severity": row.get("severity"),
        "occurred_at": row.get("occurred_at"),
        "client_event_id": row.get("client_event_id"),
    }


@router.post("/{journey_id}/escalate")
def escalate(
    journey_id: str, payload: JourneyEscalate, request: Request, uid: str = Depends(get_current_firebase_uid)
):
    repo = JourneyRepository()
    try:
        journey = _owned(repo, uid, journey_id)
        _authorise_incident(uid, payload.incident_id)
        if journey["status"] not in ("ACTIVE", "SOS"):
            raise HTTPException(status_code=409, detail="Journey is not active")

        # De-dupe client retries: same stage within a minute is not re-sent to contacts.
        last = repo.last_event(journey_id, "JOURNEY_ESCALATED")
        if last and (last.get("data") or {}).get("stage") == payload.stage:
            prev = js.parse_iso(last.get("occurred_at"))
            if prev and (datetime.now(timezone.utc) - prev) < timedelta(seconds=ESCALATION_DEDUPE_SECONDS):
                return {"notified": 0, "deduplicated": True}

        lat = payload.lat if payload.lat is not None else journey.get("last_lat")
        lng = payload.lng if payload.lng is not None else journey.get("last_lng")
        data = {"stage": payload.stage, "reason": payload.reason[:300], "lat": lat, "lng": lng}
        js.record_event(repo, journey, "JOURNEY_ESCALATED", severity="HIGH", data=data, title="Journey escalated")
        if payload.stage == 3:
            js.record_event(repo, journey, "JOURNEY_SOS_ESCALATED", severity="CRITICAL", data=data,
                            title="Journey escalated to SOS")
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "escalate journey")

    url = f"{resolve_base_url(request)}/t/{journey['tracking_code']}" if journey.get("tracking_code") else ""
    notified = js.notify_circle(
        uid,
        "JOURNEY_ESCALATED",
        "{name} may need help",
        f"{{name}} may need help: {payload.reason[:200]} {url}".strip(),
        data={"journey_id": journey_id, "url": url, "stage": payload.stage, "lat": lat, "lng": lng},
        severity="CRITICAL" if payload.stage == 3 else "HIGH",
    )
    log_event(MODULE_JOURNEY, "JOURNEY_ESCALATED", user_id=uid, level="WARN", ip=client_ip(request),
              data={"journey_id": journey_id, "stage": payload.stage})
    if payload.stage == 3:
        log_event(MODULE_JOURNEY, "JOURNEY_STATUS_CHANGED", user_id=uid, level="CRITICAL", ip=client_ip(request),
                  data={"journey_id": journey_id, "status": "SOS", "stage": 3})

    photo_window = None
    if payload.stage == 3:
        # AI/monitor decided this journey is now an SOS: alert admins and open the 15-minute,
        # photos-only window for this incident (user is told, every view is logged to them).
        incident_id = payload.incident_id or journey.get("incident_id") or journey_id
        grant = admin_access.open_photo_window(
            incident_id=incident_id, user_id=uid, reason=f"Journey escalated to SOS: {payload.reason[:200]}"
        )
        photo_window = {"incident_id": incident_id, "expires_at": (grant or {}).get("expires_at")}
    return {"notified": notified, "photo_window": photo_window}


@router.post("/{journey_id}/end")
def end_journey(journey_id: str, payload: JourneyEnd, request: Request, uid: str = Depends(get_current_firebase_uid)):
    end_status = (payload.status or "").upper()
    if end_status not in END_STATUSES:
        raise HTTPException(status_code=422, detail=f"status must be one of {list(END_STATUSES)}")
    repo = JourneyRepository()
    try:
        journey = _owned(repo, uid, journey_id)
        _authorise_incident(uid, payload.incident_id)
        if journey["status"] != "ACTIVE":  # idempotent: already ended
            return _view(journey, request)

        fields: Dict[str, Any] = {"status": end_status, "ended_at": now_iso()}
        if payload.lat is not None and payload.lng is not None:
            fields["last_lat"], fields["last_lng"] = payload.lat, payload.lng
        if payload.incident_id:
            fields["incident_id"] = payload.incident_id
        updated = repo.update(journey_id, fields) or {**journey, **fields}
        js.record_event(
            repo, updated, "JOURNEY_ENDED", severity="CRITICAL" if end_status == "SOS" else "INFO",
            data={"status": end_status}, title=f"Journey ended: {end_status}",
        )
        # An SOS keeps its link alive: it may already have been texted to contacts.
        if end_status != "SOS":
            TrackingLinkRepository().deactivate(journey.get("tracking_code"))
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "end journey")

    if end_status == "ARRIVED":
        js.notify_circle(
            uid, "ARRIVED_SAFE", "{name} arrived safely",
            f"{{name}} reached {journey.get('dest_name') or 'their destination'}.",
            data={"journey_id": journey_id},
        )
    log_event(MODULE_JOURNEY, "JOURNEY_ENDED", user_id=uid, ip=client_ip(request),
              data={"journey_id": journey_id, "status": end_status})
    log_event(MODULE_JOURNEY, "JOURNEY_STATUS_CHANGED", user_id=uid, ip=client_ip(request),
              data={"journey_id": journey_id, "status": end_status})
    return _view(updated, request)
