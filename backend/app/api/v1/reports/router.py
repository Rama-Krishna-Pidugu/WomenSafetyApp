from datetime import datetime, timedelta, timezone
from typing import List, Optional, Tuple

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile, status

from app.core.logging import logger
from app.core.security import get_current_firebase_uid
from app.repositories.incident_report_repository import IncidentReportRepository, to_public
from app.repositories.user_repository import UserRepository
from app.schemas.report import IncidentReportResponse, PublicIncidentReportResponse, ReportType

router = APIRouter(prefix="/reports", tags=["Crowd-Sourced Incident Reporting"])

MAX_FILES_PER_REPORT = 5
MAX_IMAGE_BYTES = 10 * 1024 * 1024
MAX_VIDEO_BYTES = 50 * 1024 * 1024
MAX_TOTAL_BYTES = 60 * 1024 * 1024
REPORTS_PER_HOUR = 10
REPORTS_PER_DAY = 30
_CHUNK = 1024 * 1024


def sniff_media(head: bytes) -> Optional[Tuple[str, str]]:
    """(content_type, kind) from magic bytes. The client's Content-Type / filename are never trusted."""
    if head[:3] == bytes([0xFF, 0xD8, 0xFF]):
        return "image/jpeg", "image"
    if head[:8] == bytes([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]):
        return "image/png", "image"
        return "image/png", "image"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp", "image"
    if head[4:8] == b"ftyp":
        brand = head[8:12]
        if brand in (b"heic", b"heix", b"hevc", b"heim", b"heis", b"mif1", b"msf1"):
            return "image/heic", "image"
        if brand == b"qt  ":
            return "video/quicktime", "video"
        return "video/mp4", "video"
    return None


async def _read_validated(upload: UploadFile) -> Tuple[bytes, str]:
    """Stream-read one attachment: sniff the type from the first chunk, then enforce the per-kind
    size cap while reading (never buffers more than cap + one chunk)."""
    buf = bytearray(await upload.read(_CHUNK))
    sniffed = sniff_media(bytes(buf[:16]))
    if sniffed is None:
        raise HTTPException(status_code=400, detail="Attachments must be JPEG, PNG, WebP, HEIC, MP4 or MOV files")
    content_type, kind = sniffed
    cap = MAX_IMAGE_BYTES if kind == "image" else MAX_VIDEO_BYTES
    while len(buf) <= cap:
        chunk = await upload.read(_CHUNK)
        if not chunk:
            return bytes(buf), content_type
        buf += chunk
    raise HTTPException(status_code=413, detail=f"Attachment is too large (max {cap // (1024 * 1024)} MB for {kind}s)")


def _enforce_rate_limit(repo: IncidentReportRepository, user_id: str) -> None:
    now = datetime.now(timezone.utc)
    try:
        hour = repo.count_recent_by_user(user_id, (now - timedelta(hours=1)).isoformat())
        day = repo.count_recent_by_user(user_id, (now - timedelta(days=1)).isoformat())
    except Exception as err:  # noqa: BLE001 - a counting failure must not block reporting
        logger.warning(f"report rate-limit lookup failed: {err}")
        return
    if hour >= REPORTS_PER_HOUR or day >= REPORTS_PER_DAY:
        raise HTTPException(status_code=429, detail="You are submitting reports too quickly. Please try again later.",
                            headers={"Retry-After": "3600"})


def _resolve_caller_user_id(current_uid: str) -> str:
    caller = UserRepository().get_by_firebase_uid(current_uid)
    if not caller:
        raise HTTPException(status_code=400, detail="Complete your profile before submitting a report")
    return caller["id"]


@router.post("", response_model=IncidentReportResponse, status_code=status.HTTP_201_CREATED)
async def create_report(
    report_type: ReportType = Form(...),
    description: Optional[str] = Form(None, max_length=2000),
    latitude: float = Form(..., ge=-90, le=90),
    longitude: float = Form(..., ge=-180, le=180),
    address: Optional[str] = Form(None, max_length=300),
    files: List[UploadFile] = File(default=[]),
    current_uid: str = Depends(get_current_firebase_uid),
):
    user_id = _resolve_caller_user_id(current_uid)

    if len(files) > MAX_FILES_PER_REPORT:
        raise HTTPException(status_code=400, detail=f"A report can include at most {MAX_FILES_PER_REPORT} files")

    repo = IncidentReportRepository()
    _enforce_rate_limit(repo, user_id)

    # Validate every attachment (size + magic bytes) BEFORE storing any, so a bad file rejects the lot.
    validated = []
    total = 0
    for upload in files:
        content, content_type = await _read_validated(upload)
        total += len(content)
        if total > MAX_TOTAL_BYTES:
            raise HTTPException(status_code=413, detail="Attachments are too large in total")
        validated.append((content, content_type))

    media = []
    for content, content_type in validated:
        uploaded = repo.upload_media(user_id, content, content_type)
        if uploaded:
            media.append(uploaded)

    try:
        report = repo.create(
            user_id=user_id,
            report_type=report_type.value,
            latitude=latitude,
            longitude=longitude,
            description=description,
            address=address,
            media=media,
        )
        logger.info(f"Incident report submitted by user_id={user_id}")
        return report
    except Exception as err:
        logger.error(f"Error creating incident report: {err}")
        raise HTTPException(status_code=500, detail="Failed to submit report")


@router.get("/me", response_model=List[IncidentReportResponse])
async def list_my_reports(current_uid: str = Depends(get_current_firebase_uid)):
    user_id = _resolve_caller_user_id(current_uid)
    try:
        return IncidentReportRepository().list_by_user(user_id)
    except Exception as err:
        logger.error(f"Error fetching reports for user {user_id}: {err}")
        raise HTTPException(status_code=500, detail="Failed to fetch reports")


@router.get("", response_model=List[PublicIncidentReportResponse])
async def list_nearby_reports(
    latitude: float = Query(..., ge=-90, le=90),
    longitude: float = Query(..., ge=-180, le=180),
    radius_km: float = Query(5.0, gt=0, le=50),
    limit: int = Query(50, gt=0, le=200),
    current_uid: str = Depends(get_current_firebase_uid),
):
    try:
        return IncidentReportRepository().list_nearby(latitude, longitude, radius_km, limit)
    except Exception as err:
        logger.error(f"Error fetching nearby reports: {err}")
        raise HTTPException(status_code=500, detail="Failed to fetch nearby reports")


@router.get("/{report_id}", response_model=PublicIncidentReportResponse)
async def get_report(report_id: str, current_uid: str = Depends(get_current_firebase_uid)):
    try:
        report = IncidentReportRepository().get(report_id)
    except Exception as err:
        logger.error(f"Error fetching report: {err}")
        raise HTTPException(status_code=404, detail="Report not found")
    if not report or str(report.get("status") or "").upper() == "REJECTED":
        raise HTTPException(status_code=404, detail="Report not found")
    return to_public(report)
