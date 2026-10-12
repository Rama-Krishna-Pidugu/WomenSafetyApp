"""Best-effort writer for public.system_logs (module 20 audit / health trail).

``log_event`` NEVER raises: logging must not be able to break a request. Never put PII (phone,
email, message bodies, tokens, API keys) in ``data``.
"""
from datetime import datetime, timezone
from typing import Any, Dict, Optional

from fastapi import Request

from app.core.logging import logger

TABLE = "system_logs"

# Module numbers used in system_logs.module
MODULE_AUTH = 1
MODULE_CONTACTS = 2
MODULE_SOS = 3
MODULE_GPS = 4
MODULE_RISK = 11
MODULE_TRACKING = 8
MODULE_AI = 9
MODULE_EVIDENCE = 17
MODULE_BEHAVIOR = 18
MODULE_JOURNEY = 19
MODULE_ADMIN = 20
MODULE_WATCHDOG = 21
MODULE_REPORTS = 12
MODULE_SAFETY_CIRCLE = 13
MODULE_NOTIFICATIONS = 14
MODULE_FACE = 22
MODULE_PROFILE = 23
MODULE_PRIVACY = 24
MODULE_FAKE_CALL = 25

# First path segment under /api/v1 -> module number (used by the request audit middleware).
PATH_MODULES = {
    "auth": MODULE_AUTH, "emergency": MODULE_CONTACTS, "guardians": MODULE_CONTACTS,
    "incidents": MODULE_SOS, "gps": MODULE_GPS, "places": MODULE_GPS, "tracking": MODULE_TRACKING,
    "ai": MODULE_AI, "evidence": MODULE_EVIDENCE, "behavior": MODULE_BEHAVIOR,
    "journeys": MODULE_JOURNEY, "admin": MODULE_ADMIN, "reports": MODULE_REPORTS,
    "safety-circle": MODULE_SAFETY_CIRCLE, "notifications": MODULE_NOTIFICATIONS,
    "devices": MODULE_NOTIFICATIONS, "face": MODULE_FACE, "users": MODULE_PROFILE, "me": MODULE_PRIVACY, "risk": MODULE_RISK,
    "fake-call": MODULE_FAKE_CALL,
}

MODULE_LABELS = {
    MODULE_AUTH: "Account & sign-in", MODULE_CONTACTS: "Emergency contacts", MODULE_SOS: "SOS",
    MODULE_GPS: "Location & routes", MODULE_TRACKING: "Live sharing", MODULE_AI: "Assistant",
    MODULE_REPORTS: "Area reports", MODULE_SAFETY_CIRCLE: "Safety circle", MODULE_NOTIFICATIONS: "Notifications",
    MODULE_EVIDENCE: "Photos, video & audio", MODULE_BEHAVIOR: "Safety monitoring", MODULE_JOURNEY: "Safe journey",
    MODULE_ADMIN: "Safety team access", MODULE_WATCHDOG: "Safe journey", MODULE_FACE: "Face verification",
    MODULE_PROFILE: "Profile", MODULE_PRIVACY: "Privacy", MODULE_RISK: "Risk zones",
    MODULE_FAKE_CALL: "Fake call generator",
}



SENSITIVE_KEYS = frozenset({
    "password", "token", "access_token", "refresh_token", "secret", "api_key",
    "authorization", "credit_card", "service_account", "private_key",
    "audio_data", "raw_audio", "audio_stream",
})


def sanitize_log_data(val: Any) -> Any:
    """Recursively redact passwords, tokens, API keys and raw audio from event log payloads."""
    if isinstance(val, dict):
        sanitized = {}
        for k, v in val.items():
            if str(k).lower() in SENSITIVE_KEYS or any(s in str(k).lower() for s in ("password", "secret", "token", "api_key")):
                sanitized[k] = "[REDACTED]"
            else:
                sanitized[k] = sanitize_log_data(v)
        return sanitized
    if isinstance(val, list):
        return [sanitize_log_data(item) for item in val]
    return val


def client_ip(request: Optional[Request]) -> Optional[str]:
    """Caller IP, honouring X-Forwarded-For (first hop) behind API Gateway / a tunnel."""
    if request is None:
        return None
    fwd = request.headers.get("x-forwarded-for")
    if fwd:
        return fwd.split(",")[0].strip()[:64] or None
    return request.client.host if request.client else None


def log_event(
    module: int,
    event: str,
    *,
    user_id: Optional[str] = None,
    actor: Optional[str] = None,
    level: str = "INFO",
    data: Optional[Dict[str, Any]] = None,
    ip: Optional[str] = None,
) -> None:
    norm_level = (level or "INFO").upper()
    safe_data = sanitize_log_data(data or {})

    # Console / process logger for observability in container / server logs
    log_msg = f"[{MODULE_LABELS.get(module, f'M{module}')}] {event} uid={user_id or '-'} data={safe_data}"
    if norm_level in ("ERROR", "CRITICAL"):
        logger.error(log_msg)
    elif norm_level == "WARN" or norm_level == "WARNING":
        logger.warning(log_msg)
    else:
        logger.info(log_msg)

    try:
        from app.repositories.incident_repository import get_client

        get_client().table(TABLE).insert(
            {
                "module": int(module),
                "level": norm_level,
                "event": str(event)[:128],
                "user_id": user_id,
                "actor": actor,
                "data": safe_data,
                "ip": ip,
                "created_at": datetime.now(timezone.utc).isoformat(),
            }
        ).execute()
    except Exception as err:  # noqa: BLE001 - best effort by contract
        logger.debug(f"system_log persistence skipped/failed ({event}): {err}")


_last_location_sample: Dict[str, float] = {}


def should_sample_location_log(key: str, min_interval_sec: float = 30.0) -> bool:
    """Return True if this key hasn't been sampled in the last `min_interval_sec` to avoid GPS bloat."""
    import time
    now = time.monotonic()
    last = _last_location_sample.get(key, 0.0)
    if now - last >= min_interval_sec:
        _last_location_sample[key] = now
        return True
    return False
