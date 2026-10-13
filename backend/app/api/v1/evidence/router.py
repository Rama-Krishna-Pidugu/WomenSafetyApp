"""S3-backed evidence API (audio / video / photo), scoped to the authenticated user.

Flow: POST /evidence/presign -> client PUTs the file to S3 with the returned headers ->
POST /evidence/{id}/complete (server verifies the object with HEAD) or /fail.
"""
import re
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field, field_validator

from app.api.v1.incidents.errors import to_http_error
from app.core.logging import logger
from app.core.security import get_current_firebase_uid
from app.repositories.evidence_access_log_repository import list_for_evidence, log_access
from app.repositories.evidence_repository import (
    MAX_RETENTION_DAYS,
    MIN_RETENTION_DAYS,
    EvidenceRepository,
    RetentionSettingsUnavailable,
)
from app.services.evidence.chain import verify_chain
from app.services.evidence.face_tagging import MAX_TAG_BYTES, count_faces
from app.repositories.incident_repository import IncidentRepository, get_client
from app.schemas.incident import IncidentCreate, TimelineEventCreate
from app.services import admin_access
from app.services.system_log import MODULE_EVIDENCE, client_ip, log_event
from app.services.evidence.s3_service import (
    EvidenceStorage,
    EVIDENCE_VIEW_TTL_SECONDS,
    ObjectNotFound,
    StorageNotConfigured,
    delete_and_verify,
    get_evidence_storage,
)

router = APIRouter(prefix="/evidence", tags=["Evidence & Media Module"])

MB = 1024 * 1024
MAX_SIZE_BYTES = {"audio": 50 * MB, "photo": 15 * MB, "video": 300 * MB, "intruder_face": 15 * MB}
PHOTO_KINDS = ("photo", "intruder_face")  # kinds whose images get a best-effort face count
# content type -> file extension, per kind
ALLOWED_CONTENT_TYPES: Dict[str, Dict[str, str]] = {
    "audio": {
        "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/m4a": "m4a",
        "audio/aac": "aac", "audio/wav": "wav", "audio/x-wav": "wav", "audio/webm": "webm",
        "audio/ogg": "ogg", "audio/3gpp": "3gp", "audio/amr": "amr",
    },
    "video": {
        "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "video/3gpp": "3gp",
    },
    "photo": {
        "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
        "image/heic": "heic", "image/heif": "heif",
    },
    "intruder_face": {
        "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
    },
}
UPLOADED_EVENT = {
    "audio": "AUDIO_UPLOADED", "video": "VIDEO_UPLOADED", "photo": "PHOTO_CAPTURED",
    "intruder_face": "PHOTO_CAPTURED",
}


class PresignRequest(BaseModel):
    incident_id: str = Field(..., min_length=1, max_length=128)
    kind: Literal["audio", "video", "photo", "intruder_face"]
    content_type: str = Field(..., min_length=3, max_length=100)
    file_name: str = Field(..., min_length=1, max_length=255)
    size_bytes: int = Field(..., gt=0)
    sha256: str = Field(..., description="Hex SHA-256 of the file")
    evidence_id: Optional[str] = Field(None, description="Optional existing evidence ID to re-sign for retries")

    @field_validator("sha256")
    @classmethod
    def _hex(cls, v: str) -> str:
        if not re.fullmatch(r"[0-9a-fA-F]{64}", v or ""):
            raise ValueError("sha256 must be a 64 character hex string")
        return v.lower()

    @field_validator("content_type")
    @classmethod
    def _ct(cls, v: str) -> str:
        return v.strip().lower().split(";")[0].strip()


class PresignResponse(BaseModel):
    evidence_id: str
    upload_url: str
    method: Literal["PUT"] = "PUT"
    headers: Dict[str, str]
    object_key: str
    expires_in: int


class CompleteRequest(BaseModel):
    size_bytes: int = Field(..., gt=0)
    duration_sec: Optional[float] = Field(None, ge=0)


class FailRequest(BaseModel):
    reason: str = Field(..., min_length=1, max_length=500)


class EvidenceRecord(BaseModel):
    id: str
    evidence_id: str
    incident_id: str
    kind: str
    content_type: str
    file_name: Optional[str] = None
    size_bytes: int
    sha256: str
    duration_sec: Optional[float] = None
    faces_detected: Optional[int] = None
    status: str
    object_key: str
    created_at: Optional[str] = None
    uploaded_at: Optional[str] = None
    download_url: Optional[str] = None
    expires_in: Optional[int] = None


def storage_dep() -> EvidenceStorage:
    try:
        return get_evidence_storage()
    except StorageNotConfigured:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Evidence storage not configured")


def _safe_name(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9._ -]", "_", name.split("/")[-1].split("\\")[-1])[:255]


def _record(row: Dict[str, Any], storage: Optional[EvidenceStorage] = None) -> EvidenceRecord:
    download_url = None
    if storage is not None and row.get("status") == "uploaded":
        download_url = storage.presign_get(row["object_key"], EVIDENCE_VIEW_TTL_SECONDS)
    return EvidenceRecord(
        id=str(row["id"]),
        evidence_id=str(row["id"]),
        incident_id=row["incident_id"],
        kind=row["kind"],
        content_type=row["content_type"],
        file_name=row.get("file_name"),
        size_bytes=int(row["size_bytes"]),
        sha256=row["sha256"],
        duration_sec=row.get("duration_sec"),
        faces_detected=row.get("faces_detected"),
        status=row["status"],
        object_key=row["object_key"],
        created_at=str(row["created_at"]) if row.get("created_at") else None,
        uploaded_at=str(row["uploaded_at"]) if row.get("uploaded_at") else None,
        download_url=download_url,
        expires_in=EVIDENCE_VIEW_TTL_SECONDS if download_url else None,
    )


def _get_owned(uid: str, evidence_id: str) -> Dict[str, Any]:
    try:
        uuid.UUID(evidence_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="Evidence not found")
    row = EvidenceRepository().get(uid, evidence_id)
    if not row:
        raise HTTPException(status_code=404, detail="Evidence not found")
    return row


def _tag_faces(uid: str, row: Dict[str, Any], storage: EvidenceStorage) -> Dict[str, Any]:
    """Best-effort face count. Never raises; only writes the column when a count was obtained."""
    try:
        reader = getattr(storage, "read_object", None)
        if reader is None:
            return row
        count = count_faces(reader(row["object_key"], MAX_TAG_BYTES))
        if count is None:
            return row
        updated = EvidenceRepository().update(uid, str(row["id"]), {"faces_detected": count})
        return updated or {**row, "faces_detected": count}
    except Exception as err:  # noqa: BLE001 - tagging must never fail the confirm call
        logger.warning(f"Face tagging skipped for evidence {row.get('id')}: {type(err).__name__}")
        return row


def _log_event(
    uid: str, row: Dict[str, Any], event_type: str, severity: str, title: str, extra: Dict[str, Any]
) -> None:
    IncidentRepository().add_timeline_event(
        row["incident_id"],
        uid,
        TimelineEventCreate(
            clientEventId=f"evidence:{row['id']}:{event_type}",
            eventType=event_type,
            source="EVIDENCE",
            severity=severity,
            title=title,
            metadata={
                "evidence_id": str(row["id"]),
                "kind": row["kind"],
                "object_key": row["object_key"],
                **extra,
            },
        ),
        ensure_incident=False,
    )


@router.post("/upload", status_code=status.HTTP_410_GONE, include_in_schema=False)
def legacy_upload():
    raise HTTPException(status_code=status.HTTP_410_GONE, detail="Use POST /evidence/presign")


@router.post("/presign", response_model=PresignResponse, status_code=status.HTTP_201_CREATED)
def presign_upload(
    payload: PresignRequest,
    request: Request,
    uid: str = Depends(get_current_firebase_uid),
    storage: EvidenceStorage = Depends(storage_dep),
):
    ext = ALLOWED_CONTENT_TYPES[payload.kind].get(payload.content_type)
    if ext is None:
        raise HTTPException(status_code=400, detail=f"Content type not allowed for {payload.kind}")
    if payload.size_bytes > MAX_SIZE_BYTES[payload.kind]:
        raise HTTPException(
            status_code=413,
            detail=f"File too large (max {MAX_SIZE_BYTES[payload.kind] // MB} MB for {payload.kind})",
        )

    try:
        incident = IncidentRepository().get_incident_by_id(payload.incident_id, uid)
    except PermissionError:
        incident = None  # do not reveal other users' incident ids
    except Exception as err:
        raise to_http_error(err, "prepare evidence upload")
    if not incident:
        # The SOS timeline events travel through an offline-capable queue, so evidence can be
        # presigned before the incident row has synced: register the caller's client incident id.
        try:
            IncidentRepository().create_incident(
                uid,
                IncidentCreate(clientIncidentId=payload.incident_id, triggerSource="MANUAL_BUTTON"),
            )
        except Exception as err:
            logger.error(f"Could not register incident {payload.incident_id} for evidence: {err}")
            raise HTTPException(status_code=404, detail="Incident not found")

    repo = EvidenceRepository()
    existing_row = None
    if payload.evidence_id:
        try:
            existing_row = repo.get(uid, payload.evidence_id)
        except Exception:
            existing_row = None
    if not existing_row:
        existing_row = repo.find_pending(uid, payload.incident_id, payload.sha256)

    if existing_row and existing_row.get("status") == "pending":
        evidence_id = str(existing_row["id"])
        object_key = existing_row["object_key"]
    else:
        evidence_id = str(uuid.uuid4())
        object_key = f"evidence/{uid}/{payload.incident_id}/{evidence_id}.{ext}"

    try:
        presigned = storage.presign_put(object_key, payload.content_type, payload.sha256, payload.size_bytes)
        if not existing_row or existing_row.get("status") != "pending":
            repo.create(
                {
                    "id": evidence_id,
                    "user_id": uid,
                    "incident_id": payload.incident_id,
                    "kind": payload.kind,
                    "s3_bucket": storage.bucket,
                    "object_key": object_key,
                    "content_type": payload.content_type,
                    "file_name": _safe_name(payload.file_name),
                    "size_bytes": payload.size_bytes,
                    "sha256": payload.sha256,
                    "status": "pending",
                    "created_at": datetime.now(timezone.utc).isoformat(),
                }
            )
    except Exception as err:
        raise to_http_error(err, "prepare evidence upload")

    log_access(request, user_id=uid, action="presign", evidence_id=evidence_id, incident_id=payload.incident_id)
    log_event(MODULE_EVIDENCE, "EVIDENCE_PRESIGNED", user_id=uid, ip=client_ip(request),
              data={"kind": payload.kind, "size_bytes": payload.size_bytes})
    return PresignResponse(
        evidence_id=evidence_id,
        upload_url=presigned["url"],
        headers=presigned["headers"],
        object_key=object_key,
        expires_in=storage.expires_in,
    )


@router.post("/{evidence_id}/complete", response_model=EvidenceRecord)
def complete_upload(
    evidence_id: str,
    payload: CompleteRequest,
    request: Request,
    uid: str = Depends(get_current_firebase_uid),
    storage: EvidenceStorage = Depends(storage_dep),
):
    try:
        row = _get_owned(uid, evidence_id)
        if row["status"] == "failed":
            raise HTTPException(status_code=409, detail="Upload was marked as failed")
        if row["status"] != "uploaded":
            if payload.size_bytes != int(row["size_bytes"]):
                raise HTTPException(status_code=422, detail="size_bytes does not match the presigned upload")
            try:
                head = storage.head_object(row["object_key"])
            except ObjectNotFound:
                raise HTTPException(status_code=409, detail="Object has not been uploaded")
            if head["size_bytes"] != payload.size_bytes:
                raise HTTPException(status_code=422, detail="Uploaded object size does not match size_bytes")
            row = (
                EvidenceRepository().update(
                    uid,
                    evidence_id,
                    {
                        "status": "uploaded",
                        "size_bytes": head["size_bytes"],
                        "duration_sec": payload.duration_sec,
                        "uploaded_at": datetime.now(timezone.utc).isoformat(),
                        "fail_reason": None,
                    },
                )
                or row
            )
        if row["kind"] in PHOTO_KINDS and row.get("faces_detected") is None:
            row = _tag_faces(uid, row, storage)
        if row.get("chain_seq") is None:
            try:
                row = EvidenceRepository().append_to_chain(uid, row) or row
            except Exception as err:  # noqa: BLE001 - upload itself succeeded; a repeated /complete retries linking
                logger.error(f"Could not extend evidence chain for {evidence_id}: {err}")
        # Idempotent: also re-attempted on a repeated /complete if the first event write failed.
        _log_event(
            uid,
            row,
            UPLOADED_EVENT[row["kind"]],
            "INFO",
            f"{row['kind'].capitalize()} evidence uploaded",
            {"uploaded": True, "size_bytes": row["size_bytes"], "duration_sec": row.get("duration_sec")},
        )
        log_access(request, user_id=uid, action="complete", evidence_id=evidence_id, incident_id=row["incident_id"])
        log_event(MODULE_EVIDENCE, "EVIDENCE_COMPLETED", user_id=uid, ip=client_ip(request), data={"kind": row["kind"]})
        return _record(row, storage)
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "complete evidence upload")


@router.post("/{evidence_id}/fail", response_model=EvidenceRecord)
def fail_upload(
    evidence_id: str,
    payload: FailRequest,
    request: Request,
    uid: str = Depends(get_current_firebase_uid),
):
    try:
        row = _get_owned(uid, evidence_id)
        if row["status"] == "uploaded":
            raise HTTPException(status_code=409, detail="Evidence already uploaded")
        if row["status"] != "failed":
            row = (
                EvidenceRepository().update(uid, evidence_id, {"status": "failed", "fail_reason": payload.reason})
                or row
            )
        _log_event(
            uid, row, "EVIDENCE_UPLOAD_FAILED", "MEDIUM", "Evidence upload failed", {"reason": payload.reason}
        )
        log_access(request, user_id=uid, action="fail", evidence_id=evidence_id, incident_id=row["incident_id"])
        log_event(MODULE_EVIDENCE, "EVIDENCE_FAILED", user_id=uid, level="WARN", ip=client_ip(request),
                  data={"kind": row["kind"]})
        return _record(row)
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "mark evidence upload failed")


@router.get("", response_model=List[EvidenceRecord])
def list_evidence(
    request: Request,
    incident_id: str = Query(..., min_length=1),
    uid: str = Depends(get_current_firebase_uid),
    storage: EvidenceStorage = Depends(storage_dep),
):
    try:
        rows = EvidenceRepository().list_for_incident(uid, incident_id)
        log_access(request, user_id=uid, action="list", incident_id=incident_id)
        return [_record(r, storage) for r in rows]
    except Exception as err:
        raise to_http_error(err, "list evidence")


@router.get("/mine")
def list_my_evidence(
    incident_id: Optional[str] = Query(None, min_length=1, max_length=128),
    kind: Optional[Literal["audio", "video", "photo", "intruder_face"]] = None,
    limit: int = Query(100, ge=1, le=200),
    uid: str = Depends(get_current_firebase_uid),
    storage: EvidenceStorage = Depends(storage_dep),
):
    """The caller's own uploaded evidence, newest first, with temporary (3 h) viewing links."""
    try:
        query = get_client().table("incident_evidence").select("*").eq("user_id", uid).eq("status", "uploaded")
        if incident_id:
            query = query.eq("incident_id", incident_id)
        if kind:
            query = query.eq("kind", kind)
        rows = query.order("created_at", desc=True).limit(limit).execute().data or []
        now = datetime.now(timezone.utc)
        expires_at = (now + timedelta(seconds=EVIDENCE_VIEW_TTL_SECONDS)).isoformat()
        items = []
        for r in rows:
            items.append({
                "id": str(r["id"]),
                "kind": r["kind"],
                "incident_id": r["incident_id"],
                "created_at": str(r["created_at"]) if r.get("created_at") else None,
                "size_bytes": int(r["size_bytes"]),
                "content_type": r["content_type"],
                "duration_sec": r.get("duration_sec"),
                "faces_detected": r.get("faces_detected"),
                "url": storage.presign_get(r["object_key"], EVIDENCE_VIEW_TTL_SECONDS),
                "expires_at": expires_at,
                "expires_in": EVIDENCE_VIEW_TTL_SECONDS,
            })
        return {"items": items}
    except Exception as err:
        raise to_http_error(err, "list my evidence")


@router.get("/chain")
def verify_incident_chain(
    request: Request,
    incident_id: str = Query(..., min_length=1),
    uid: str = Depends(get_current_firebase_uid),
):
    """Re-compute the incident's evidence hash chain (owner only) and report the first broken link.

    Tamper-EVIDENCE only: it detects edits to stored hashes / sizes / timestamps and removed items,
    it does not stop someone with full database write access from rebuilding the whole chain.
    """
    try:
        repo = EvidenceRepository()
        result = verify_chain(repo.list_chained(uid, incident_id))
        result["incident_id"] = incident_id
        result["unchained"] = repo.count_unchained(uid, incident_id)
        log_access(request, user_id=uid, action="chain", incident_id=incident_id)
        if not result["valid"]:
            log_event(MODULE_EVIDENCE, "EVIDENCE_CHAIN_BROKEN", user_id=uid, level="WARN", ip=client_ip(request),
                      data={"incident_id": incident_id, "evidence_id": result["first_broken"]["evidence_id"]})
        return result
    except Exception as err:
        raise to_http_error(err, "verify evidence chain")


class RetentionBody(BaseModel):
    retention_days: int = Field(..., ge=MIN_RETENTION_DAYS, le=MAX_RETENTION_DAYS)


@router.get("/retention")
def get_retention(uid: str = Depends(get_current_firebase_uid)):
    """Days evidence is kept after the incident is closed."""
    try:
        return {"retention_days": EvidenceRepository().get_retention_days(uid),
                "min_days": MIN_RETENTION_DAYS, "max_days": MAX_RETENTION_DAYS}
    except Exception as err:
        raise to_http_error(err, "load evidence retention")


@router.put("/retention")
def set_retention(body: RetentionBody, uid: str = Depends(get_current_firebase_uid)):
    try:
        days = EvidenceRepository().set_retention_days(uid, body.retention_days)
        return {"retention_days": days, "min_days": MIN_RETENTION_DAYS, "max_days": MAX_RETENTION_DAYS}
    except RetentionSettingsUnavailable:
        raise HTTPException(status_code=503, detail="Retention settings are not available yet")
    except Exception as err:
        raise to_http_error(err, "update evidence retention")


@router.get("/{evidence_id}/access-log")
def evidence_access_log(
    evidence_id: str,
    request: Request,
    uid: str = Depends(get_current_firebase_uid),
):
    """Owner-only audit trail for one item (IP addresses are never returned)."""
    try:
        uuid.UUID(evidence_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="Evidence not found")
    try:
        entries = list_for_evidence(uid, evidence_id)
        return entries
    except Exception as err:
        raise to_http_error(err, "load evidence access log")


@router.get("/{evidence_id}", response_model=EvidenceRecord)
def get_evidence(
    evidence_id: str,
    request: Request,
    uid: str = Depends(get_current_firebase_uid),
    storage: EvidenceStorage = Depends(storage_dep),
):
    try:
        row = _get_owned(uid, evidence_id)
        log_access(request, user_id=uid, action="view", evidence_id=evidence_id, incident_id=row["incident_id"])
        return _record(row, storage)
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "fetch evidence")


def _delete_owned(uid: str, row: Dict[str, Any], storage: EvidenceStorage, request: Request, why: str) -> None:
    """Remove the object from S3, then the row, then close any admin window on that incident."""
    try:
        delete_and_verify(storage, row["object_key"])
    except Exception as err:  # noqa: BLE001 - keep the row if the bytes could not be removed
        # Never claim success while the object may remain (e.g. s3:DeleteObject not granted).
        logger.error(f"S3 delete failed for evidence {row['id']}: {type(err).__name__}: {err}")
        raise HTTPException(status_code=502, detail="Could not delete the file from storage. Try again.")
    EvidenceRepository().delete(uid, str(row["id"]))
    admin_access.revoke_for_incident(row["incident_id"], user_id=uid, by=uid, why=why)
    log_access(request, user_id=uid, action="delete", evidence_id=str(row["id"]), incident_id=row["incident_id"])
    log_event(MODULE_EVIDENCE, "EVIDENCE_DELETED_BY_USER", user_id=uid, actor=uid, ip=client_ip(request),
              data={"evidence_id": str(row["id"]), "kind": row["kind"], "incident_id": row["incident_id"]})


@router.delete("/{evidence_id}")
def delete_evidence(
    evidence_id: str,
    request: Request,
    uid: str = Depends(get_current_firebase_uid),
    storage: EvidenceStorage = Depends(storage_dep),
):
    """The owner can delete any of their photos / video / audio, at any time."""
    try:
        row = _get_owned(uid, evidence_id)
        _delete_owned(uid, row, storage, request, "evidence deleted by owner")
        return {"deleted": True, "evidence_id": evidence_id}
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "delete evidence")


@router.delete("")
def delete_incident_evidence(
    request: Request,
    incident_id: str = Query(..., min_length=1),
    uid: str = Depends(get_current_firebase_uid),
    storage: EvidenceStorage = Depends(storage_dep),
):
    """Delete everything captured for one incident."""
    try:
        rows = EvidenceRepository().list_for_incident(uid, incident_id)
        deleted, failed = 0, []
        for row in rows:
            try:
                _delete_owned(uid, row, storage, request, "incident evidence deleted by owner")
                deleted += 1
            except HTTPException:
                failed.append(str(row["id"]))  # keep going: delete everything we can, report the rest
        admin_access.revoke_for_incident(incident_id, user_id=uid, by=uid, why="incident evidence deleted by owner")
        if failed:
            raise HTTPException(
                status_code=502,
                detail={
                    "message": "Some files could not be deleted from storage. Try again.",
                    "deleted": deleted,
                    "failed": len(failed),
                    "failed_ids": failed,
                },
            )
        return {"deleted": deleted, "incident_id": incident_id}
    except HTTPException:
        raise
    except Exception as err:
        raise to_http_error(err, "delete incident evidence")
