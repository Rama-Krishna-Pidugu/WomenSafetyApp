"""Repository for Fake Call Generator activity logs (Module 8).
Stores simulated call lifecycle events in public.fake_call_logs.
"""
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from app.core.logging import logger
from app.repositories.incident_repository import get_client
from app.services.system_log import (
    MODULE_FAKE_CALL,
    log_event,
    sanitize_log_data,
)

TABLE = "fake_call_logs"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _format_iso(val: Any) -> str:
    if isinstance(val, datetime):
        return val.isoformat()
    if isinstance(val, str) and val.strip():
        return val
    return _now_iso()


class FakeCallRepository:
    def create_event(self, user_id: str, event_data: Dict[str, Any]) -> Dict[str, Any]:
        """Insert a single fake call activity log event.
        Guarantees that user_id is the server-authenticated user.
        """
        raw_metadata = event_data.get("metadata") or {}
        safe_metadata = sanitize_log_data(raw_metadata) if isinstance(raw_metadata, dict) else {}

        # Disallow audio data or sensitive credentials
        for key in ("audio", "voice", "recording", "token", "password", "secret"):
            safe_metadata.pop(key, None)

        record_id = event_data.get("id") or str(uuid.uuid4())
        occurred_at = _format_iso(event_data.get("occurred_at"))
        created_at = _now_iso()

        status = str(event_data.get("status") or "success").lower()
        if status not in ("success", "failure"):
            status = "success"

        error_details = event_data.get("error_details")
        if status != "failure":
            error_details = None
        elif error_details:
            error_details = str(error_details)[:2000]

        row = {
            "id": record_id,
            "user_id": user_id,
            "session_id": str(event_data.get("session_id", "")),
            "event_type": str(event_data.get("event_type", "")).upper(),
            "caller_name": str(event_data.get("caller_name", "Unknown")),
            "delay_seconds": event_data.get("delay_seconds"),
            "status": status,
            "error_details": error_details,
            "metadata": safe_metadata,
            "occurred_at": occurred_at,
            "created_at": created_at,
        }

        client = get_client()
        res = client.table(TABLE).insert(row).execute()
        saved = (res.data or [row])[0]

        # Audit mirror to system_logs for diagnostic & observability
        log_event(
            MODULE_FAKE_CALL,
            row["event_type"],
            user_id=user_id,
            actor=user_id,
            level="ERROR" if status == "failure" else "INFO",
            data={
                "session_id": row["session_id"],
                "caller_name": row["caller_name"],
                "delay_seconds": row["delay_seconds"],
                "status": status,
                "error": error_details,
            },
        )

        return saved

    def create_batch(self, user_id: str, events: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """Insert a batch of fake call activity log events."""
        results = []
        for ev in events:
            saved = self.create_event(user_id, ev)
            results.append(saved)
        return results

    def list_for_user(
        self,
        user_id: str,
        limit: int = 50,
        offset: int = 0,
        session_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """List fake call events owned by user_id, newest first."""
        client = get_client()
        query = client.table(TABLE).select("*").eq("user_id", user_id)
        if session_id:
            query = query.eq("session_id", session_id)

        query = query.order("occurred_at", desc=True)
        if offset > 0:
            query = query.range(offset, offset + limit - 1)
        else:
            query = query.limit(limit)

        res = query.execute()
        return res.data or []

    def get_by_id(self, user_id: str, log_id: str) -> Optional[Dict[str, Any]]:
        """Retrieve a specific log entry if owned by the user."""
        client = get_client()
        res = client.table(TABLE).select("*").eq("id", log_id).eq("user_id", user_id).limit(1).execute()
        rows = res.data or []
        return rows[0] if rows else None
