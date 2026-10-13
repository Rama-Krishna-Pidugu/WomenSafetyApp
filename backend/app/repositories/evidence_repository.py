"""Supabase persistence for evidence metadata (public.incident_evidence). User-scoped."""
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from app.core.logging import logger
from app.repositories.incident_repository import get_client

TABLE = "incident_evidence"
DEFAULT_RETENTION_DAYS = 365
MIN_RETENTION_DAYS = 30
MAX_RETENTION_DAYS = 730


SETTINGS_TABLE = "evidence_settings"


class RetentionSettingsUnavailable(RuntimeError):
    """evidence_settings does not exist yet (migration 0014 not applied)."""


def _table_missing(err: Exception) -> bool:
    text = f"{type(err).__name__} {err}".lower()
    return (
        "pgrst205" in text
        or "42p01" in text
        or ("evidence_settings" in text and ("does not exist" in text or "could not find" in text or "schema cache" in text))
    )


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

    def find_pending(self, user_id: str, incident_id: str, sha256: str) -> Optional[Dict[str, Any]]:
        result = (
            get_client()
            .table(TABLE)
            .select("*")
            .eq("user_id", user_id)
            .eq("incident_id", incident_id)
            .eq("sha256", sha256)
            .eq("status", "pending")
            .order("created_at", desc=True)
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

    def list_chained(self, user_id: str, incident_id: str) -> List[Dict[str, Any]]:
        result = (
            get_client()
            .table(TABLE)
            .select("*")
            .eq("user_id", user_id)
            .eq("incident_id", incident_id)
            .eq("status", "uploaded")
            .order("chain_seq", desc=False)
            .execute()
        )
        return [r for r in (result.data or []) if r.get("chain_seq") is not None]

    def count_unchained(self, user_id: str, incident_id: str) -> int:
        result = (
            get_client()
            .table(TABLE)
            .select("id,chain_seq")
            .eq("user_id", user_id)
            .eq("incident_id", incident_id)
            .eq("status", "uploaded")
            .execute()
        )
        return sum(1 for r in (result.data or []) if r.get("chain_seq") is None)

    def append_to_chain(self, user_id: str, row: Dict[str, Any], attempts: int = 4) -> Optional[Dict[str, Any]]:
        """Link an uploaded row onto its incident's chain. Retries when a concurrent complete took the seq."""
        from app.services.evidence.chain import GENESIS, compute_chain_hash

        if row.get("chain_seq") is not None:
            return row
        last_err: Optional[Exception] = None
        for _ in range(attempts):
            chained = self.list_chained(user_id, row["incident_id"])
            tail = max(chained, key=lambda r: int(r["chain_seq"])) if chained else None
            prev = tail["chain_hash"] if tail else GENESIS
            seq = (int(tail["chain_seq"]) if tail else 0) + 1
            fields = {
                "chain_seq": seq,
                "prev_hash": prev,
                "chain_hash": compute_chain_hash(prev, row["sha256"], row["size_bytes"], row["created_at"]),
            }
            try:
                updated = self.update(user_id, str(row["id"]), fields)
                return updated or {**row, **fields}
            except Exception as err:  # noqa: BLE001 - unique violation on (incident, chain_seq): re-read tail
                last_err = err
        raise last_err or RuntimeError("could not extend evidence chain")

    def get_retention_days(self, user_id: str) -> int:
        """The user's retention days; DEFAULT_RETENTION_DAYS when unset or the settings table is absent."""
        try:
            result = get_client().table(SETTINGS_TABLE).select("*").eq("user_id", user_id).limit(1).execute()
            return int(result.data[0]["retention_days"]) if result.data else DEFAULT_RETENTION_DAYS
        except Exception as err:  # noqa: BLE001 - never block retention / the UI on a missing optional table
            if not _table_missing(err):
                logger.warning(f"evidence_settings read failed, using default: {type(err).__name__}")
            else:
                logger.warning("evidence_settings table missing (migration 0014 pending): using default retention")
            return DEFAULT_RETENTION_DAYS

    def set_retention_days(self, user_id: str, days: int) -> int:
        try:
            get_client().table(SETTINGS_TABLE).upsert(
                {"user_id": user_id, "retention_days": days, "updated_at": datetime.now(timezone.utc).isoformat()},
                on_conflict="user_id",
            ).execute()
        except Exception as err:  # noqa: BLE001
            if _table_missing(err):
                raise RetentionSettingsUnavailable(str(err)) from err
            raise
        return days

    def list_stale_unfinished(self, older_than_iso: str, limit: int = 500) -> List[Dict[str, Any]]:
        """pending / failed rows created before the cutoff (abandoned uploads), across all users."""
        result = (
            get_client()
            .table(TABLE)
            .select("*")
            .in_("status", ["pending", "failed"])
            .lt("created_at", older_than_iso)
            .limit(limit)
            .execute()
        )
        return result.data or []
