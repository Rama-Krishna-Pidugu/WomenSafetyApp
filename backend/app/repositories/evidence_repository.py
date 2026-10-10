"""Supabase persistence for evidence metadata (public.incident_evidence). User-scoped."""
from typing import Any, Dict, List, Optional

from app.repositories.incident_repository import get_client

TABLE = "incident_evidence"


class EvidenceRepository:
    def create(self, row: Dict[str, Any]) -> Dict[str, Any]:
        result = get_client().table(TABLE).insert(row).execute()
        return (result.data or [row])[0]

    def get(self, user_id: str, evidence_id: str) -> Optional[Dict[str, Any]]:
        result = (
            get_client()
            .table(TABLE)
            .select("*")
            .eq("id", evidence_id)
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        )
        return result.data[0] if result.data else None

    def list_for_incident(self, user_id: str, incident_id: str) -> List[Dict[str, Any]]:
        result = (
            get_client()
            .table(TABLE)
            .select("*")
            .eq("user_id", user_id)
            .eq("incident_id", incident_id)
            .order("created_at", desc=False)
            .execute()
        )
        return result.data or []

    def update(self, user_id: str, evidence_id: str, fields: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        result = (
            get_client()
            .table(TABLE)
            .update(fields)
            .eq("id", evidence_id)
            .eq("user_id", user_id)
            .execute()
        )
        return result.data[0] if result.data else None

    def delete(self, user_id: str, evidence_id: str) -> Optional[Dict[str, Any]]:
        result = (
            get_client().table(TABLE).delete().eq("id", evidence_id).eq("user_id", user_id).execute()
        )
        return result.data[0] if result.data else None

    def list_photos_for_incident(self, incident_id: str, user_id: str) -> List[Dict[str, Any]]:
        """Uploaded PHOTOS only, for the time-boxed admin window (never audio/video)."""
        result = (
            get_client()
            .table(TABLE)
            .select("*")
            .eq("incident_id", incident_id)
            .eq("user_id", user_id)
            .eq("kind", "photo")
            .eq("status", "uploaded")
            .order("created_at", desc=False)
            .execute()
        )
        return result.data or []
