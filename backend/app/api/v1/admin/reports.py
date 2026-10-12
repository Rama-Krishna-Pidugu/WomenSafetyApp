"""Admin moderation of crowd-sourced incident reports (module 12 x module 20).

Product decision: the community feed (GET /reports) shows PENDING reports immediately, flagged
``verified=false`` and WITHOUT their photos/videos, so a warning reaches people nearby right away but
unreviewed media (public bucket) cannot be abused. Once an admin APPROVES a report it becomes
``verified=true`` and its media is shown; REJECTED reports disappear from the feed and from hotspots.
"""
from datetime import datetime, timezone
from typing import Any, Dict, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field

from app.api.v1.admin.auth import require_admin
from app.api.v1.incidents.errors import to_http_error
from app.core.logging import logger
from app.core.security import client_ip
from app.repositories.incident_repository import get_client
from app.services.system_log import MODULE_ADMIN, log_event

# No prefix: this router is included into the /admin router (a second prefix would double it to /admin/admin).
router = APIRouter(tags=["Admin Module"])

STATUSES = ("PENDING", "APPROVED", "REJECTED")


def _admin_report(row: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "id": str(row.get("id")),
        "user_id": row.get("user_id"),
        "report_type": row.get("report_type"),
        "description": row.get("description"),
        "latitude": row.get("latitude"),
        "longitude": row.get("longitude"),
        "address": row.get("address"),
        "media": row.get("media") or [],
        "status": str(row.get("status") or "PENDING").upper(),
        "created_at": row.get("created_at"),
        "reviewed_by": row.get("reviewed_by"),
        "reviewed_at": row.get("reviewed_at"),
        "review_reason": row.get("review_reason"),
    }


@router.get("/reports")
def list_reports(
    status: str = Query("PENDING", pattern="^(?i)(pending|approved|rejected|all)$"),
    limit: int = Query(25, ge=1, le=100),
    offset: int = Query(0, ge=0, le=100000),
    _admin: str = Depends(require_admin),
):
    try:
        q = get_client().table("crowd_reports").select("*", count="exact")
        if status.upper() != "ALL":
            q = q.eq("status", status.upper())
        res = q.order("created_at", desc=True).range(offset, offset + limit - 1).execute()
        rows = res.data or []
        total = int(res.count) if res.count is not None else offset + len(rows)
    except Exception as err:
        raise to_http_error(err, "list reports")
    return {"reports": [_admin_report(r) for r in rows], "total": total, "limit": limit, "offset": offset,
            "has_more": offset + len(rows) < total}


class ReportModeration(BaseModel):
    action: Literal["approve", "reject"]
    reason: Optional[str] = Field(None, max_length=300)


@router.post("/reports/{report_id}/moderate")
def moderate_report(report_id: str, body: ReportModeration, request: Request, admin_uid: str = Depends(require_admin)):
    reason = (body.reason or "").strip()
    if body.action == "reject" and len(reason) < 3:
        raise HTTPException(status_code=422, detail="A reason is required to reject a report")
    new_status = "APPROVED" if body.action == "approve" else "REJECTED"
    now = datetime.now(timezone.utc).isoformat()
    try:
        client = get_client()
        rows = client.table("crowd_reports").select("*").eq("id", report_id).limit(1).execute().data
        if not rows:
            raise HTTPException(status_code=404, detail="Report not found")
        full = {"status": new_status, "reviewed_by": admin_uid, "reviewed_at": now, "review_reason": reason or None}
        try:
            updated = client.table("crowd_reports").update(full).eq("id", report_id).execute().data
        except Exception as err:  # noqa: BLE001 - audit columns only exist after database/schema/0017
            logger.warning(f"moderate_report: audit columns unavailable, updating status only: {err}")
            updated = client.table("crowd_reports").update({"status": new_status}).eq("id", report_id).execute().data
        row = (updated or [{**rows[0], "status": new_status}])[0]
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "moderate report")
    log_event(MODULE_ADMIN, "ADMIN_REPORT_MODERATED", user_id=None, actor=admin_uid, ip=client_ip(request),
              data={"report_id": report_id, "action": body.action, "status": new_status, "reason": reason or None})
    return {"report": _admin_report(row)}
