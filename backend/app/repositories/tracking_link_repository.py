"""Stable short tracking links (public.tracking_links): opaque code -> live tracking session."""
import re
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional

from app.repositories.incident_repository import _is_unique_violation, get_client

TABLE = "tracking_links"
CODE_RE = re.compile(r"^[A-Za-z0-9_-]{4,32}$")
DEFAULT_TTL_HOURS = 24
MAX_TTL_HOURS = 168


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _parse(value: Any) -> Optional[datetime]:
    if not value:
        return None
    try:
        dt = value if isinstance(value, datetime) else datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


class TrackingLinkRepository:
    def create_or_get(
        self,
        user_id: str,
        session_id: str,
        journey_id: Optional[str] = None,
        incident_id: Optional[str] = None,
        ttl_hours: int = DEFAULT_TTL_HOURS,
        now: Optional[datetime] = None,
    ) -> Dict[str, Any]:
        """Idempotent per (user_id, session_id) while unexpired."""
        now = now or _now()
        client = get_client()
        rows = (
            client.table(TABLE).select("*").eq("user_id", user_id).eq("session_id", session_id).execute().data or []
        )
        for row in sorted(rows, key=lambda r: str(r.get("created_at") or ""), reverse=True):
            exp = _parse(row.get("expires_at"))
            if exp and exp > now:
                return row
        ttl = max(1, min(int(ttl_hours or DEFAULT_TTL_HOURS), MAX_TTL_HOURS))
        for _ in range(5):
            row = {
                "code": secrets.token_urlsafe(6),
                "user_id": user_id,
                "session_id": session_id,
                "journey_id": journey_id,
                "incident_id": incident_id,
                "created_at": now.isoformat(),
                "expires_at": (now + timedelta(hours=ttl)).isoformat(),
            }
            try:
                res = client.table(TABLE).insert(row).execute()
                return (res.data or [row])[0]
            except Exception as err:
                if not _is_unique_violation(err):
                    raise
        raise RuntimeError("could not allocate a unique tracking code")

    def resolve(self, code: str, now: Optional[datetime] = None) -> Optional[Dict[str, Any]]:
        """Row for a live (unexpired) code, else None."""
        if not CODE_RE.match(code or ""):
            return None
        rows = get_client().table(TABLE).select("*").eq("code", code).limit(1).execute().data or []
        if not rows:
            return None
        exp = _parse(rows[0].get("expires_at"))
        if not exp or exp <= (now or _now()):
            return None
        return rows[0]

    def deactivate(self, code: Optional[str], now: Optional[datetime] = None) -> None:
        if not code:
            return
        get_client().table(TABLE).update({"expires_at": (now or _now()).isoformat()}).eq("code", code).execute()
