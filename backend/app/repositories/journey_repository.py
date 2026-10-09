"""Supabase persistence for journeys + journey_events (tables from database/schema/0009)."""
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from app.repositories.incident_repository import _is_unique_violation, get_client

JOURNEYS = "journeys"
EVENTS = "journey_events"


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class JourneyRepository:
    def create(self, row: Dict[str, Any]) -> Dict[str, Any]:
        res = get_client().table(JOURNEYS).insert(row).execute()
        return (res.data or [row])[0]

    def get(self, journey_id: str) -> Optional[Dict[str, Any]]:
        rows = get_client().table(JOURNEYS).select("*").eq("id", journey_id).limit(1).execute().data
        return rows[0] if rows else None

    def get_owned(self, user_id: str, journey_id: str) -> Optional[Dict[str, Any]]:
        row = self.get(journey_id)
        return row if row and row.get("user_id") == user_id else None

    def update(self, journey_id: str, fields: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        fields = {**fields, "updated_at": now_iso()}
        res = get_client().table(JOURNEYS).update(fields).eq("id", journey_id).execute()
        return res.data[0] if res.data else None

    def list_for_user(self, user_id: str, limit: int = 50) -> List[Dict[str, Any]]:
        return (
            get_client().table(JOURNEYS).select("*").eq("user_id", user_id)
            .order("created_at", desc=True).limit(limit).execute().data or []
        )

    def list_active(self) -> List[Dict[str, Any]]:
        return get_client().table(JOURNEYS).select("*").eq("status", "ACTIVE").execute().data or []

    # ------------------------------------------------------------------ events
    def add_event(
        self,
        journey_id: str,
        user_id: str,
        event_type: str,
        severity: str = "INFO",
        data: Optional[Dict[str, Any]] = None,
        occurred_at: Optional[str] = None,
        client_event_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Idempotent per (user_id, client_event_id): a replay returns the stored row."""
        client = get_client()
        if client_event_id:
            ex = self._by_client_id(user_id, client_event_id)
            if ex:
                return ex
        now = now_iso()
        row = {
            "id": str(uuid.uuid4()),
            "journey_id": journey_id,
            "user_id": user_id,
            "client_event_id": client_event_id,
            "event_type": event_type,
            "severity": severity,
            "data": data or {},
            "occurred_at": occurred_at or now,
            "created_at": now,
        }
        try:
            res = client.table(EVENTS).insert(row).execute()
        except Exception as err:
            if client_event_id and _is_unique_violation(err):
                ex = self._by_client_id(user_id, client_event_id)
                if ex:
                    return ex
            raise
        return (res.data or [row])[0]

    def _by_client_id(self, user_id: str, client_event_id: str) -> Optional[Dict[str, Any]]:
        rows = (
            get_client().table(EVENTS).select("*").eq("user_id", user_id)
            .eq("client_event_id", client_event_id).limit(1).execute().data
        )
        return rows[0] if rows else None

    def list_events(self, journey_id: str, limit: int = 500) -> List[Dict[str, Any]]:
        return (
            get_client().table(EVENTS).select("*").eq("journey_id", journey_id)
            .order("occurred_at", desc=False).limit(limit).execute().data or []
        )

    def last_event(self, journey_id: str, event_type: str) -> Optional[Dict[str, Any]]:
        rows = (
            get_client().table(EVENTS).select("*").eq("journey_id", journey_id).eq("event_type", event_type)
            .order("occurred_at", desc=True).limit(1).execute().data
        )
        return rows[0] if rows else None

    def claim_stage(self, journey_id: str, stage: int) -> bool:
        """Atomically move watchdog_stage up to `stage` (only if currently lower).

        Returns True for the single caller that won the claim, so overlapping watchdog runs
        never alert contacts twice for the same stage.
        """
        res = (
            get_client().table(JOURNEYS)
            .update({"watchdog_stage": stage, "updated_at": now_iso()})
            .eq("id", journey_id).eq("status", "ACTIVE").lt("watchdog_stage", stage)
            .execute()
        )
        return bool(res.data)
