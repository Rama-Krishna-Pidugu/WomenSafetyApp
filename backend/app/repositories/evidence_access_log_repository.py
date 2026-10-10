"""Module 17 audit trail: public.incident_evidence_access_log. Best-effort writes (never raise)."""
from datetime import datetime, timezone
from typing import Optional

from fastapi import Request

from app.core.logging import logger
from app.services.system_log import client_ip

TABLE = "incident_evidence_access_log"


def log_access(
    request: Optional[Request],
    *,
    user_id: str,
    action: str,
    evidence_id: Optional[str] = None,
    incident_id: Optional[str] = None,
) -> None:
    try:
        from app.repositories.incident_repository import get_client

        ua = request.headers.get("user-agent") if request is not None else None
        get_client().table(TABLE).insert(
            {
                "evidence_id": evidence_id,
                "user_id": user_id,
                "incident_id": incident_id,
                "action": action,
                "ip": client_ip(request),
                "user_agent": (ua or "")[:300] or None,
                "created_at": datetime.now(timezone.utc).isoformat(),
            }
        ).execute()
    except Exception as err:  # noqa: BLE001
        logger.error(f"evidence access log write failed ({action}): {err}")


def list_for_evidence(user_id: str, evidence_id: str, limit: int = 200):
    """Owner's view of who/what touched one item. IP addresses and user agents are never returned."""
    from app.repositories.incident_repository import get_client

    rows = (
        get_client()
        .table(TABLE)
        .select("*")
        .eq("evidence_id", evidence_id)
        .eq("user_id", user_id)
        .order("created_at", desc=True)
        .limit(limit)
        .execute()
        .data
        or []
    )
    return [
        {"id": str(r.get("id")), "evidence_id": evidence_id, "action": r.get("action"), "accessed_at": r.get("created_at")}
        for r in rows
    ]
