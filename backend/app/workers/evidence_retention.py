"""Evidence retention sweep: deletes S3 objects + rows once an incident has been closed for longer
than the owner's retention period (default 365 days, user-configurable 30-730).

Idempotent and safe to re-run: an item whose S3 delete fails keeps its row and is retried on the
next run; a run with nothing due changes nothing. Scheduling (EventBridge, e.g. rate(1 day)) is an
owner action, see backend/README.md "Evidence storage". Each purge is written to the user's own
activity log as EVIDENCE_PURGED (module 17).
"""
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional

from app.core.logging import logger
from app.repositories.evidence_repository import MIN_RETENTION_DAYS, EvidenceRepository
from app.repositories.incident_repository import get_client
from app.services.evidence.s3_service import (
    EvidenceStorage,
    ObjectNotFound,
    delete_and_verify,
    get_evidence_storage,
)
from app.services.system_log import MODULE_EVIDENCE, log_event

CLOSED_STATUSES = ("RESOLVED", "CLOSED", "CANCELLED")
# A presigned upload that never completed after this long is abandoned (the phone retried for hours).
PENDING_ABANDON_HOURS = 48


def _parse(value: Any) -> Optional[datetime]:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def run_retention(
    now: Optional[datetime] = None,
    storage: Optional[EvidenceStorage] = None,
    repo: Optional[EvidenceRepository] = None,
) -> Dict[str, int]:
    now = now or datetime.now(timezone.utc)
    storage = storage or get_evidence_storage()
    repo = repo or EvidenceRepository()
    summary = {"incidents_checked": 0, "purged": 0, "failed": 0, "errors": 0,
               "abandoned_removed": 0, "abandoned_recovered": 0}

    cutoff = (now - timedelta(days=MIN_RETENTION_DAYS)).isoformat()
    incidents = (
        get_client()
        .table("safety_incidents")
        .select("id,user_id,status,ended_at")
        .in_("status", list(CLOSED_STATUSES))
        .lt("ended_at", cutoff)
        .execute()
        .data
        or []
    )
    days_cache: Dict[str, int] = {}
    for inc in incidents:
        summary["incidents_checked"] += 1
        try:
            uid, ended = inc["user_id"], _parse(inc.get("ended_at"))
            if ended is None:
                continue
            if uid not in days_cache:
                days_cache[uid] = repo.get_retention_days(uid)
            if now < ended + timedelta(days=days_cache[uid]):
                continue
            for row in repo.list_for_incident(uid, inc["id"]):
                try:
                    delete_and_verify(storage, row["object_key"])
                except Exception as err:  # noqa: BLE001 - keep the row, retry next run
                    summary["failed"] += 1
                    logger.error(f"retention: S3 delete failed for {row['id']}: {err}")
                    continue
                repo.delete(uid, str(row["id"]))
                summary["purged"] += 1
                log_event(
                    MODULE_EVIDENCE, "EVIDENCE_PURGED", user_id=uid, actor="system",
                    data={"evidence_id": str(row["id"]), "kind": row["kind"], "incident_id": inc["id"],
                          "why": f"kept {days_cache[uid]} days after the incident closed"},
                )
        except Exception as err:  # noqa: BLE001 - one bad incident must not stop the sweep
            summary["errors"] += 1
            logger.error(f"retention failed for incident {inc.get('id')}: {err}")

    _sweep_abandoned(now, storage, repo, summary)

    log_event(MODULE_EVIDENCE, "EVIDENCE_RETENTION_RUN", data=summary)
    return summary


def _sweep_abandoned(
    now: datetime, storage: EvidenceStorage, repo: EvidenceRepository, summary: Dict[str, int]
) -> None:
    """Resolve pending/failed rows nobody finished.

    * object present with the declared size -> the bytes did arrive (only /complete was lost): mark the row
      uploaded so the evidence is NOT lost (S3 already verified the SHA-256 on PUT);
    * object absent -> delete the dead row;
    * object present but wrong size / failed row -> delete the object and the row.
    Any failure leaves the row for the next run. Never raises.
    """
    try:
        cutoff = (now - timedelta(hours=PENDING_ABANDON_HOURS)).isoformat()
        stale = repo.list_stale_unfinished(cutoff)
    except Exception as err:  # noqa: BLE001
        summary["errors"] += 1
        logger.error(f"retention: could not list abandoned uploads: {err}")
        return
    for row in stale:
        uid = row.get("user_id")
        try:
            try:
                head = storage.head_object(row["object_key"])
            except ObjectNotFound:
                head = None
            if (
                head is not None
                and row.get("status") == "pending"
                and int(head["size_bytes"]) == int(row["size_bytes"])
            ):
                repo.update(uid, str(row["id"]), {"status": "uploaded", "uploaded_at": now.isoformat(), "fail_reason": None})
                summary["abandoned_recovered"] += 1
                continue
            if head is not None:
                delete_and_verify(storage, row["object_key"])
            repo.delete(uid, str(row["id"]))
            summary["abandoned_removed"] += 1
        except Exception as err:  # noqa: BLE001 - retry next run
            summary["failed"] += 1
            logger.error(f"retention: abandoned cleanup failed for {row.get('id')}: {err}")


def handler(event: Any = None, context: Any = None) -> Dict[str, Any]:
    """Scheduled-Lambda entrypoint (CMD override ``app.workers.evidence_retention.handler``)."""
    summary = run_retention()
    logger.info(f"evidence retention summary {summary}")
    return {"ok": True, **summary}
