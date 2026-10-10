"""Time-boxed, photo-only admin access to one incident (public.admin_access_grants).

Privacy contract
----------------
* Admins have NO standing access to evidence. Face data, video and audio are never exposed to them.
* A grant is opened only by the system when the AI/monitor escalates a Safe Journey to SOS - never
  on an admin's request - and only for the photos of that single incident.
* It expires on its own after ``PHOTO_WINDOW_MINUTES`` and the user can revoke it at any time
  (deleting a photo also closes it).
* Opening, every view and closing are written to ``system_logs`` against the *user*, so the user
  sees them in their own activity log.
"""
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from app.core.config import settings
from app.core.logging import logger
from app.services.system_log import MODULE_PRIVACY, log_event

TABLE = "admin_access_grants"
PHOTO_WINDOW_MINUTES = 15


def _client():
    from app.repositories.incident_repository import get_client

    return get_client()


def _now() -> datetime:
    return datetime.now(timezone.utc)


def open_photo_window(
    *, incident_id: str, user_id: str, reason: str, minutes: int = PHOTO_WINDOW_MINUTES, now: Optional[datetime] = None
) -> Optional[Dict[str, Any]]:
    """Open (or extend nothing: re-use) the admin photo window. NEVER raises."""
    try:
        existing = find_open_grant(incident_id)
        if existing:
            return existing
        at = now or _now()
        row = (
            _client()
            .table(TABLE)
            .insert(
                {
                    "incident_id": incident_id,
                    "user_id": user_id,
                    "scope": "photos",
                    "reason": reason[:300],
                    "created_at": at.isoformat(),
                    "expires_at": (at + timedelta(minutes=minutes)).isoformat(),
                }
            )
            .execute()
            .data
        )
        grant = (row or [None])[0]
        log_event(
            MODULE_PRIVACY, "ADMIN_PHOTO_WINDOW_OPENED", user_id=user_id, level="WARN", actor="system",
            data={"incident_id": incident_id, "minutes": minutes, "reason": reason[:200]},
        )
        alert_admins(incident_id=incident_id, user_id=user_id, reason=reason)
        return grant
    except Exception as err:  # noqa: BLE001 - escalation must never fail because of this
        logger.error(f"open_photo_window({incident_id}) failed: {err}")
        return None


def find_open_grant(incident_id: str, now: Optional[datetime] = None) -> Optional[Dict[str, Any]]:
    at = (now or _now()).isoformat()
    rows = (
        _client()
        .table(TABLE)
        .select("*")
        .eq("incident_id", incident_id)
        .is_("revoked_at", "null")
        .gt("expires_at", at)
        .order("expires_at", desc=True)
        .limit(1)
        .execute()
        .data
    )
    return rows[0] if rows else None


def list_open_grants_for_user(user_id: str, now: Optional[datetime] = None) -> List[Dict[str, Any]]:
    at = (now or _now()).isoformat()
    return (
        _client()
        .table(TABLE)
        .select("*")
        .eq("user_id", user_id)
        .is_("revoked_at", "null")
        .gt("expires_at", at)
        .order("expires_at", desc=True)
        .execute()
        .data
        or []
    )


def revoke_for_incident(incident_id: str, *, user_id: str, by: str, why: str) -> int:
    """Close any open window for the incident. Returns how many were closed. NEVER raises."""
    try:
        closed = (
            _client()
            .table(TABLE)
            .update({"revoked_at": _now().isoformat(), "revoked_by": by})
            .eq("incident_id", incident_id)
            .eq("user_id", user_id)
            .is_("revoked_at", "null")
            .execute()
            .data
            or []
        )
        if closed:
            log_event(MODULE_PRIVACY, "ADMIN_PHOTO_WINDOW_CLOSED", user_id=user_id, actor=by,
                      data={"incident_id": incident_id, "why": why})
        return len(closed)
    except Exception as err:  # noqa: BLE001
        logger.error(f"revoke_for_incident({incident_id}) failed: {err}")
        return 0


def alert_admins(*, incident_id: str, user_id: str, reason: str) -> int:
    """Push to every admin device that a journey escalated to SOS. Best effort; returns sent count."""
    try:
        uids = [u.strip() for u in (settings.ADMIN_UIDS or "").split(",") if u.strip()]
        if not uids:
            return 0
        users = _client().table("users").select("id").in_("firebase_uid", uids).execute().data or []
        ids = [u["id"] for u in users]
        if not ids:
            return 0
        from app.repositories.device_repository import DeviceRepository
        from app.services.notification.notification_service import NotificationService

        tokens = DeviceRepository().get_tokens_by_user_ids(ids)
        if not tokens:
            return 0
        result = NotificationService().send_multicast(
            tokens,
            "Journey escalated to SOS",
            "A user's safe journey was escalated by the monitor. Photos are available for a limited time.",
            data={"incident_id": incident_id, "type": "ADMIN_JOURNEY_SOS"},
            notification_type="ADMIN_JOURNEY_SOS",
            incident_id=incident_id,
        )
        return int((result or {}).get("sent_count") or 0)
    except Exception as err:  # noqa: BLE001
        logger.error(f"alert_admins({incident_id}) failed: {err}")
        return 0
