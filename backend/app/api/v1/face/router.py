from datetime import datetime, timedelta, timezone

from typing import Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile

from app.core.security import get_current_firebase_uid
from app.db.database import get_supabase
from app.services.face.face_service import FaceQualityError, face_service
from app.core.security import client_ip
from app.services.system_log import MODULE_FACE, log_event

SELF_RELATIONSHIP = "self"
SELF_VERIFIED_EVENT = "FACE_SELF_VERIFIED"
SELF_VERIFY_WINDOW = timedelta(minutes=5)

# A failed verification = no match or an unusable photo. Successes are not counted, so the owner is
# never locked out for succeeding; the cap exists to stop guessing/replay against the matcher.
SOS_STOP_REJECTED_EVENT = "FACE_SOS_STOP_REJECTED"
SOS_STOP_VERIFIED_EVENT = "FACE_SOS_STOP_VERIFIED"
# Only general (non-SOS) verification failures feed the cooldown below. purpose=sos_stop is NEVER
# blocked by it: an attacker who can fail verifications must not be able to lock the owner out of
# cancelling an SOS. SOS-stop is instead bounded by the strict threshold + the phone-side
# consecutive_rejections counter (and every rejection is logged and uploaded as evidence).
VERIFY_FAILED_EVENTS = ["FACE_VERIFY_NO_MATCH", "FACE_VERIFY_REJECTED_QUALITY"]
VERIFY_MAX_FAILURES = 10
VERIFY_WINDOW = timedelta(minutes=5)

MATCH_THRESHOLD = 0.40

# purpose=sos_stop: only the account owner's "Self" face may stop an SOS. Trusted-person faces are never
# consulted. OpenCV's published SFace cosine decision threshold is 0.363 for the fp32 model; this
# deployment runs the weaker int8 model, so a clearly stricter 0.50 is used, plus a margin: if a
# non-Self enrolled face resembles the probe nearly as much as Self does, the match is ambiguous.
PURPOSE_GENERAL = "general"
PURPOSE_SOS_STOP = "sos_stop"
VALID_PURPOSES = {PURPOSE_GENERAL, PURPOSE_SOS_STOP}
SOS_STOP_THRESHOLD = 0.50
SOS_STOP_OTHER_MARGIN = 0.05
CONSECUTIVE_REJECTION_WINDOW = timedelta(hours=1)


def _public_face(row: dict) -> dict:
    """Allow-list of fields safe to return: NEVER the embedding (a biometric template)."""
    return {k: row.get(k) for k in ("id", "name", "relationship", "created_at") if k in row}


def _is_self(relationship) -> bool:
    return str(relationship or "").strip().lower() == SELF_RELATIONSHIP


def _client():
    from app.repositories.incident_repository import get_client

    return get_client()


def _verified_self_recently(uid: str) -> bool:
    since = (datetime.now(timezone.utc) - SELF_VERIFY_WINDOW).isoformat()
    rows = (
        _client().table("system_logs").select("id").eq("user_id", uid).eq("event", SELF_VERIFIED_EVENT)
        .gte("created_at", since).limit(1).execute().data
    )
    return bool(rows)


def _verify_failures(uid: str) -> list:
    since = (datetime.now(timezone.utc) - VERIFY_WINDOW).isoformat()
    return (
        _client().table("system_logs").select("created_at").eq("user_id", uid)
        .in_("event", VERIFY_FAILED_EVENTS).gte("created_at", since).execute().data or []
    )


def _log(event: str, uid: str, request: Request, level: str = "INFO", **data) -> None:
    """System log (module 22). Never receives image bytes, embeddings, names or relationships."""
    log_event(MODULE_FACE, event, user_id=uid, actor=uid, level=level, data=data, ip=client_ip(request))


MAX_IMAGE_BYTES = 5 * 1024 * 1024  # 5 MB
_JPEG_MAGIC = bytes([0xFF, 0xD8, 0xFF])
_PNG_MAGIC = bytes([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])


def _validate_image_bytes(data: bytes) -> None:
    """Accept only real JPEG/PNG content (magic bytes) within the size cap.

    Client-supplied filename / Content-Type are deliberately ignored.
    """
    if len(data) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="Image is too large (max 5 MB).")
    if not (data.startswith(_JPEG_MAGIC) or data.startswith(_PNG_MAGIC)):
        raise HTTPException(status_code=400, detail="Uploaded file must be a valid JPEG or PNG image.")


router = APIRouter(
    prefix="/face",
    tags=["Face Verification"],
)


@router.post("/register")
async def register_face(
    request: Request,
    name: str = Form(...),
    relationship: str = Form(...),
    image: UploadFile = File(...),
    firebase_uid: str = Depends(get_current_firebase_uid),
):
    """Register a trusted person's face (or, once, the account owner's own "Self" face).

    The photo is processed in memory into an embedding and discarded; only the embedding is stored.
    """

    image_bytes = await image.read(MAX_IMAGE_BYTES + 1)

    if not image_bytes:
        raise HTTPException(
            status_code=400,
            detail="Uploaded image is empty. Please capture or select a valid photo.",
        )

    _validate_image_bytes(image_bytes)

    try:
        embedding = face_service.get_embedding(image_bytes)
    except ValueError as exc:
        _log("FACE_REGISTER_REJECTED", firebase_uid, request, "WARNING",
             reason="quality" if isinstance(exc, FaceQualityError) else "unreadable")
        raise HTTPException(
            status_code=400,
            detail=str(exc),  # app-authored guidance messages (no face found, blurry, etc.)
        ) from exc
    except Exception as exc:
        _log("FACE_REGISTER_FAILED", firebase_uid, request, "ERROR", reason="processing")
        raise HTTPException(
            status_code=500,
            detail="Face processing failed.",
        ) from exc

    supabase = get_supabase()

    if supabase is None:
        raise HTTPException(
            status_code=503,
            detail="Supabase is not configured.",
        )

    relationship = (relationship or "").strip()
    try:
        existing = supabase.table("trusted_faces").select("id,relationship").eq("user_id", firebase_uid).execute().data or []
        has_self = any(_is_self(f.get("relationship")) for f in existing)
        if _is_self(relationship):
            # "Self" is the account owner's own face: one per account. An account that has trusted faces
            # but no Self face (created before enrolment was compulsory) may enrol it once, with nothing
            # to verify against.
            if has_self:
                _log("FACE_REGISTER_REFUSED", firebase_uid, request, "WARNING", reason="self_exists")
                raise HTTPException(status_code=403, detail="Your own face is already registered.")
        elif has_self and not _verified_self_recently(firebase_uid):
            _log("FACE_REGISTER_REFUSED", firebase_uid, request, "WARNING", reason="self_verification_required")
            raise HTTPException(
                status_code=403,
                detail="Verify your own face first, then add a trusted person.",
            )
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail="Failed to check existing faces.") from exc

    try:
        result = (
            supabase
            .table("trusted_faces")
            .insert(
                {
                    "user_id": firebase_uid,
                    "name": name,
                    "relationship": relationship,
                    "embedding": embedding,
                }
            )
            .execute()
        )
    except Exception as exc:
        _log("FACE_REGISTER_FAILED", firebase_uid, request, "ERROR", reason="store")
        raise HTTPException(
            status_code=500,
            detail="Failed to store trusted face.",
        ) from exc

    if not result.data:
        _log("FACE_REGISTER_FAILED", firebase_uid, request, "ERROR", reason="not_created")
        raise HTTPException(
            status_code=500,
            detail="Trusted face was not created.",
        )

    _log("FACE_REGISTERED", firebase_uid, request,
         face_id=str(result.data[0].get("id")), is_self=_is_self(relationship))
    return {
        "success": True,
        "message": "Trusted face registered successfully.",
        "face": _public_face(result.data[0]),
    }


@router.get("/trusted")
async def get_trusted_faces(
    firebase_uid: str = Depends(get_current_firebase_uid),
):
    """Get trusted faces belonging to the authenticated user (never the embeddings)."""

    supabase = get_supabase()

    if supabase is None:
        raise HTTPException(
            status_code=503,
            detail="Supabase is not configured.",
        )

    try:
        result = (
            supabase
            .table("trusted_faces")
            .select("id,name,relationship,created_at")
            .eq("user_id", firebase_uid)
            .execute()
        )
    except Exception as exc:
        raise HTTPException(
            status_code=500,
            detail="Failed to retrieve trusted faces.",
        ) from exc

    return {
        "success": True,
        "faces": result.data or [],
    }


@router.delete("/trusted/{face_id}")
async def delete_trusted_face(
    face_id: str,
    request: Request,
    firebase_uid: str = Depends(get_current_firebase_uid),
):
    """Delete a trusted face belonging to the authenticated user (the row, and so the embedding, is removed)."""

    supabase = get_supabase()

    if supabase is None:
        raise HTTPException(
            status_code=503,
            detail="Supabase is not configured.",
        )

    try:
        existing = supabase.table("trusted_faces").select("id,relationship").eq("user_id", firebase_uid).execute().data or []
        if any(_is_self(f.get("relationship")) for f in existing) and not _verified_self_recently(firebase_uid):
            _log("FACE_DELETE_REFUSED", firebase_uid, request, "WARNING", reason="self_verification_required")
            raise HTTPException(status_code=403, detail="Verify your own face first, then remove a trusted face.")
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail="Failed to check existing faces.") from exc

    try:
        result = (
            supabase
            .table("trusted_faces")
            .delete()
            .eq("id", face_id)
            .eq("user_id", firebase_uid)
            .execute()
        )
    except Exception as exc:
        _log("FACE_DELETE_FAILED", firebase_uid, request, "ERROR")
        raise HTTPException(
            status_code=500,
            detail="Failed to delete trusted face.",
        ) from exc

    if not result.data:
        raise HTTPException(
            status_code=404,
            detail="Trusted face not found.",
        )

    _log("FACE_DELETED", firebase_uid, request, face_id=face_id, was_self=_is_self(result.data[0].get("relationship")))
    return {
        "success": True,
        "message": "Trusted face deleted successfully.",
    }


def _consecutive_sos_rejections(uid: str) -> int:
    """Rejected SOS-stop attempts since the last accepted one (within an hour), including the one just logged."""
    since = (datetime.now(timezone.utc) - CONSECUTIVE_REJECTION_WINDOW).isoformat()
    client = _client()
    last_ok = (
        client.table("system_logs").select("created_at").eq("user_id", uid).eq("event", SOS_STOP_VERIFIED_EVENT)
        .gte("created_at", since).order("created_at", desc=True).limit(1).execute().data or []
    )
    start = str(last_ok[0].get("created_at")) if last_ok else since
    rows = (
        client.table("system_logs").select("id").eq("user_id", uid).eq("event", SOS_STOP_REJECTED_EVENT)
        .gt("created_at", start).execute().data or []
    )
    return len(rows)


def _sos_stop_rejection(uid: str, request: Request, reason: str, message: str, similarity=None) -> dict:
    """verified=false for an SOS stop. The phone then uploads the probe photo as 'intruder_face' evidence."""
    _log(SOS_STOP_REJECTED_EVENT, uid, request, "WARNING", reason=reason, similarity=similarity)
    try:
        consecutive = _consecutive_sos_rejections(uid)
    except Exception:
        consecutive = 1
    return {
        "success": True,
        "verified": False,
        "purpose": PURPOSE_SOS_STOP,
        "message": message,
        "similarity": similarity,
        "threshold": SOS_STOP_THRESHOLD,
        "match": None,
        "mismatch_capture_requested": True,
        "consecutive_rejections": consecutive,
    }


def _similarity(probe, stored):
    try:
        return float(face_service.verify(probe, stored)["similarity"])
    except (TypeError, ValueError):
        return None


@router.post("/verify")
async def verify_face(
    request: Request,
    image: UploadFile = File(...),
    purpose_form: Optional[str] = Form(None, alias="purpose"),
    purpose_query: Optional[str] = Query(None, alias="purpose"),
    firebase_uid: str = Depends(get_current_firebase_uid),
):
    """Verify a captured face against the user's enrolled faces.

    purpose=general (default): any enrolled face (Self or trusted person) at MATCH_THRESHOLD.
    purpose=sos_stop: ONLY the account owner's "Self" face, at the stricter SOS_STOP_THRESHOLD with a margin
    over any other enrolled face. No Self face => rejected (never falls back to trusted people). A rejection
    carries mismatch_capture_requested=true so the phone can upload the probe as evidence.

    This is a face-similarity check, NOT liveness detection: a held-up photo of an enrolled person could
    pass. The image is processed in memory and never stored or logged. After 10 failed general checks in 5 minutes
    general verification pauses until the oldest failure ages out (time-window cooldown); purpose=sos_stop is
    never subject to it, so the owner can always try to cancel their own SOS.
    """

    purpose = (purpose_form or purpose_query or PURPOSE_GENERAL).strip().lower()
    if purpose not in VALID_PURPOSES:
        raise HTTPException(status_code=400, detail="Invalid purpose.")
    sos_stop = purpose == PURPOSE_SOS_STOP

    # Time-window cooldown (not a permanent lock): after VERIFY_MAX_FAILURES failures in VERIFY_WINDOW
    # general verification pauses until the oldest failure ages out. Skipped entirely for sos_stop.
    failures = [] if sos_stop else _verify_failures(firebase_uid)
    if len(failures) >= VERIFY_MAX_FAILURES:
        oldest = min(str(f.get("created_at")) for f in failures)
        try:
            wait = int((datetime.fromisoformat(oldest) + VERIFY_WINDOW - datetime.now(timezone.utc)).total_seconds())
        except ValueError:
            wait = int(VERIFY_WINDOW.total_seconds())
        wait = max(wait, 1)
        _log("FACE_VERIFY_LOCKED", firebase_uid, request, "WARNING", retry_after=wait)
        raise HTTPException(
            status_code=429,
            detail=f"Too many failed face checks. Try again in {-(-wait // 60)} minute(s).",
            headers={"Retry-After": str(wait)},
        )

    image_bytes = await image.read(MAX_IMAGE_BYTES + 1)

    if not image_bytes:
        raise HTTPException(
            status_code=400,
            detail="Uploaded image is empty. Please capture or select a valid photo.",
        )

    _validate_image_bytes(image_bytes)

    try:
        # sos_stop uses the strict one-person gate (any visible second face is refused).
        probe_embedding = (
            face_service.get_embedding(image_bytes, strict=True) if sos_stop else face_service.get_embedding(image_bytes)
        )
    except ValueError as exc:
        _log("FACE_VERIFY_REJECTED_QUALITY", firebase_uid, request, "WARNING")
        raise HTTPException(
            status_code=400,
            detail=str(exc),  # app-authored guidance messages (no face found, blurry, etc.)
        ) from exc
    except Exception as exc:
        _log("FACE_VERIFY_FAILED", firebase_uid, request, "ERROR", reason="processing")
        raise HTTPException(
            status_code=500,
            detail="Face processing failed.",
        ) from exc

    supabase = get_supabase()

    if supabase is None:
        raise HTTPException(
            status_code=503,
            detail="Supabase is not configured.",
        )

    try:
        result = (
            supabase
            .table("trusted_faces")
            .select("id,name,relationship,embedding")
            .eq("user_id", firebase_uid)
            .execute()
        )
    except Exception as exc:
        raise HTTPException(
            status_code=500,
            detail="Failed to retrieve trusted faces.",
        ) from exc

    trusted_faces = result.data or []

    if sos_stop:
        return _verify_sos_stop(firebase_uid, request, probe_embedding, trusted_faces)

    if not trusted_faces:
        _log("FACE_VERIFY_NO_FACES", firebase_uid, request)
        return {
            "success": True,
            "verified": False,
            "message": "No trusted faces registered.",
        }

    best_match = None
    best_similarity = -1.0

    for trusted_face in trusted_faces:
        registered_embedding = trusted_face.get("embedding")

        if not registered_embedding:
            continue

        try:
            comparison = face_service.verify(
                probe_embedding,
                registered_embedding,
            )
        except (TypeError, ValueError):
            continue

        if comparison["similarity"] > best_similarity:
            best_similarity = comparison["similarity"]
            best_match = trusted_face

    if best_match is None:
        _log("FACE_VERIFY_NO_MATCH", firebase_uid, request, "WARNING", reason="no_valid_faces")
        return {
            "success": True,
            "verified": False,
            "message": "No valid trusted face embeddings found.",
        }

    verified = best_similarity >= MATCH_THRESHOLD

    if verified:
        is_self = _is_self(best_match.get("relationship"))
        _log("FACE_VERIFY_MATCH", firebase_uid, request, is_self=is_self)
        if is_self:
            log_event(MODULE_FACE, SELF_VERIFIED_EVENT, user_id=firebase_uid, actor=firebase_uid, ip=client_ip(request))
    else:
        _log("FACE_VERIFY_NO_MATCH", firebase_uid, request, "WARNING")

    return {
        "success": True,
        "verified": verified,
        "similarity": best_similarity,
        "threshold": MATCH_THRESHOLD,
        "match": (
            {
                "id": best_match["id"],
                "name": best_match["name"],
                "relationship": best_match["relationship"],
            }
            if verified
            else None
        ),
    }


def _verify_sos_stop(uid: str, request: Request, probe_embedding, faces: list) -> dict:
    self_faces = [f for f in faces if _is_self(f.get("relationship")) and f.get("embedding")]
    if not self_faces:
        return _sos_stop_rejection(
            uid, request, "no_self_face",
            "Your own face is not registered, so a face check cannot stop this SOS. Register your face in settings.",
        )

    scored = [(s, f) for f in self_faces if (s := _similarity(probe_embedding, f["embedding"])) is not None]
    if not scored:
        return _sos_stop_rejection(uid, request, "no_valid_self_embedding", "Your registered face could not be read. Please re-enrol it.")
    best_self, self_face = max(scored, key=lambda p: p[0])

    # Non-Self faces are NEVER a way to pass; they only make an ambiguous match stricter.
    other_sims = [
        s for f in faces
        if not _is_self(f.get("relationship")) and f.get("embedding")
        and (s := _similarity(probe_embedding, f["embedding"])) is not None
    ]
    best_other = max(other_sims) if other_sims else None

    if best_self < SOS_STOP_THRESHOLD:
        return _sos_stop_rejection(uid, request, "below_threshold", "This is not the account owner's face. The SOS is still active.", best_self)
    if best_other is not None and best_self - best_other < SOS_STOP_OTHER_MARGIN:
        return _sos_stop_rejection(uid, request, "ambiguous_margin", "This face could not be told apart from another person. The SOS is still active.", best_self)

    _log("FACE_VERIFY_MATCH", uid, request, is_self=True, purpose=PURPOSE_SOS_STOP)
    log_event(MODULE_FACE, SELF_VERIFIED_EVENT, user_id=uid, actor=uid, ip=client_ip(request))
    log_event(MODULE_FACE, SOS_STOP_VERIFIED_EVENT, user_id=uid, actor=uid, ip=client_ip(request))
    return {
        "success": True,
        "verified": True,
        "purpose": PURPOSE_SOS_STOP,
        "similarity": best_self,
        "threshold": SOS_STOP_THRESHOLD,
        "match": {"id": self_face["id"], "name": self_face["name"], "relationship": self_face["relationship"]},
        "mismatch_capture_requested": False,
        "consecutive_rejections": 0,
    }
