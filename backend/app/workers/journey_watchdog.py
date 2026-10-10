"""Journey watchdog: server-side safety net for journeys whose phone went silent or never arrived.

Run once a minute by the scheduled Lambda (app/workers/watchdog_lambda.py). ``run_watchdog`` is a
plain function with an injectable clock so it is unit-testable. Idempotent: each stage is claimed
atomically (journeys.watchdog_stage) before contacts are pushed, so re-running never double-alerts.
"""
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional

from app.core.logging import logger
from app.repositories.journey_repository import JourneyRepository
from app.repositories.tracking_link_repository import TrackingLinkRepository
from app.services import journey_service as js
from app.services.base_url import configured_base_url
from app.services.system_log import MODULE_WATCHDOG, log_event

MAX_ACTIVE_HOURS = 24


def _link(journey: Dict[str, Any]) -> str:
    base, code = configured_base_url(), journey.get("tracking_code")
    return f" {base}/t/{code}" if base and code else ""


def _hhmm(dt: Optional[datetime]) -> str:
    return dt.astimezone(timezone.utc).strftime("%H:%M UTC") if dt else "an unknown time"


def run_watchdog(now: Optional[datetime] = None, repo: Optional[JourneyRepository] = None) -> Dict[str, int]:
    now = now or datetime.now(timezone.utc)
    repo = repo or JourneyRepository()
    summary = {"checked": 0, "no_contact": 0, "overdue": 0, "expired": 0, "errors": 0}

    for journey in repo.list_active():
        summary["checked"] += 1
        try:
            _check(repo, journey, now, summary)
        except Exception as err:  # noqa: BLE001 - one bad journey must not stop the sweep
            summary["errors"] += 1
            logger.error(f"watchdog failed for journey {journey.get('id')}: {err}")

    log_event(MODULE_WATCHDOG, "WATCHDOG_RUN", data=summary)
    return summary


def _check(repo: JourneyRepository, journey: Dict[str, Any], now: datetime, summary: Dict[str, int]) -> None:
    jid, uid = journey["id"], journey["user_id"]
    started = js.parse_iso(journey.get("started_at"))

    # (c) stale journeys are closed out
    if started and now - started > timedelta(hours=MAX_ACTIVE_HOURS):
        ended = now.isoformat()
        repo.update(jid, {"status": "EXPIRED", "ended_at": ended})
        js.record_event(repo, journey, "JOURNEY_EXPIRED", severity="LOW", client_event_id=f"expired-{jid}")
        TrackingLinkRepository().deactivate(journey.get("tracking_code"), now)
        log_event(MODULE_WATCHDOG, "JOURNEY_EXPIRED", user_id=uid, data={"journey_id": jid})
        summary["expired"] += 1
        return

    th = {**js.merge_thresholds(None), **(journey.get("thresholds") or {})}
    stage = journey.get("watchdog_stage") or 0
    last_ping = js.parse_iso(journey.get("last_ping_at")) or started
    lat, lng = journey.get("last_lat"), journey.get("last_lng")
    where = f"{lat:.5f},{lng:.5f}" if lat is not None and lng is not None else "unknown"

    # (a) no contact
    if (
        stage < 1
        and last_ping
        and now - last_ping > timedelta(minutes=th["watchdog_no_contact_min"])
        and repo.claim_stage(jid, 1)
    ):
        js.record_event(
            repo, journey, "JOURNEY_WATCHDOG_NO_CONTACT", severity="HIGH",
            data={"last_ping_at": journey.get("last_ping_at"), "lat": lat, "lng": lng},
            client_event_id=f"watchdog-no-contact-{jid}-{journey.get('last_ping_at')}",
            title="No contact from phone",
        )
        js.notify_circle(
            uid, "JOURNEY_NO_CONTACT", "No update from {name}",
            f"No update from {{name}} since {_hhmm(last_ping)}, last seen {where}.{_link(journey)}",
            data={"journey_id": jid, "lat": lat, "lng": lng}, severity="HIGH",
        )
        log_event(MODULE_WATCHDOG, "JOURNEY_WATCHDOG_NO_CONTACT", user_id=uid, level="WARN", data={"journey_id": jid})
        summary["no_contact"] += 1
        stage = 1

    # (b) overdue
    eta = js.parse_iso(journey.get("planned_eta_at"))
    if (
        stage < 2
        and eta
        and now > eta + timedelta(minutes=th["watchdog_overdue_min"])
        and repo.claim_stage(jid, 2)
    ):
        js.record_event(
            repo, journey, "JOURNEY_WATCHDOG_OVERDUE", severity="HIGH",
            data={"planned_eta_at": journey.get("planned_eta_at"), "lat": lat, "lng": lng},
            client_event_id=f"watchdog-overdue-{jid}", title="Journey overdue",
        )
        js.notify_circle(
            uid, "JOURNEY_OVERDUE", "{name} is overdue",
            f"{{name}} has not arrived (expected {_hhmm(eta)}). Last seen {where}.{_link(journey)}",
            data={"journey_id": jid, "lat": lat, "lng": lng}, severity="HIGH",
        )
        log_event(MODULE_WATCHDOG, "JOURNEY_WATCHDOG_OVERDUE", user_id=uid, level="WARN", data={"journey_id": jid})
        summary["overdue"] += 1
