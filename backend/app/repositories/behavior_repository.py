"""Supabase persistence for behavior_events (module 18)."""
import uuid
from typing import Any, Dict, List, Optional

from app.repositories.incident_repository import _is_unique_violation, get_client
from app.repositories.journey_repository import now_iso

TABLE = "behavior_events"


class BehaviorRepository:
    def add_many(self, user_id: str, events: List[Dict[str, Any]]) -> int:
        """Store events, skipping replays (same client_event_id). Returns how many are new."""
        client = get_client()
        stored = 0
        for ev in events:
            cid = ev.get("client_event_id")
            if cid:
                dup = client.table(TABLE).select("id").eq("user_id", user_id).eq("client_event_id", cid).limit(1).execute()
                if dup.data:
                    continue
            now = now_iso()
            row = {
                "id": str(uuid.uuid4()),
                "user_id": user_id,
                "journey_id": ev.get("journey_id"),
                "incident_id": ev.get("incident_id"),
                "signal": ev["signal"],
                "score": ev.get("score"),
                "severity": ev.get("severity") or "INFO",
                "data": ev.get("data") or {},
                "client_event_id": cid,
                "occurred_at": ev.get("occurred_at") or now,
                "created_at": now,
            }
            try:
                client.table(TABLE).insert(row).execute()
                stored += 1
            except Exception as err:
                if cid and _is_unique_violation(err):
                    continue
                raise
        return stored

    def list(
        self, user_id: str, journey_id: Optional[str] = None, incident_id: Optional[str] = None, limit: int = 100
    ) -> List[Dict[str, Any]]:
        q = get_client().table(TABLE).select("*").eq("user_id", user_id)
        if journey_id:
            q = q.eq("journey_id", journey_id)
        if incident_id:
            q = q.eq("incident_id", incident_id)
        return q.order("occurred_at", desc=True).limit(limit).execute().data or []

    def recent_for_user(self, user_id: str, since_iso: str, limit: int = 200) -> List[Dict[str, Any]]:
        return (
            get_client().table(TABLE).select("signal,severity,occurred_at").eq("user_id", user_id)
            .gte("occurred_at", since_iso).order("occurred_at", desc=True).limit(limit).execute().data or []
        )
