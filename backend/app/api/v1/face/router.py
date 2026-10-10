from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile

from app.core.security import get_current_firebase_uid
from app.db.database import get_supabase
from app.services.face.face_service import face_service
from app.services.system_log import MODULE_FACE, log_event

SELF_RELATIONSHIP = "self"
SELF_VERIFIED_EVENT = "FACE_SELF_VERIFIED"
SELF_VERIFY_WINDOW = timedelta(minutes=5)


def _is_self(relationship) -> bool:
    return str(relationship or "").strip().lower() == SELF_RELATIONSHIP


def _verified_self_recently(uid: str) -> bool:
    from app.repositories.incident_repository import get_client

    since = (datetime.now(timezone.utc) - SELF_VERIFY_WINDOW).isoformat()
    rows = (
        get_client().table("system_logs").select("id").eq("user_id", uid).eq("event", SELF_VERIFIED_EVENT)
        .gte("created_at", since).limit(1).execute().data
    )
    return bool(rows)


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
    name: str = Form(...),
    relationship: str = Form(...),
    image: UploadFile = File(...),
    firebase_uid: str = Depends(get_current_firebase_uid),
):
    """Register a trusted person's face for the authenticated user."""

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
        raise HTTPException(
            status_code=400,
            detail=str(exc),  # app-authored guidance messages (no face found, etc.)
        ) from exc
    except Exception as exc:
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
            # "Self" is the account owner's enrolment face: reserved, never added to an account that has faces.
            if existing:
                raise HTTPException(status_code=403, detail="'Self' is reserved for the account's first face.")
        elif has_self and not _verified_self_recently(firebase_uid):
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
        raise HTTPException(
            status_code=500,
            detail="Failed to store trusted face.",
        ) from exc

    if not result.data:
        raise HTTPException(
            status_code=500,
            detail="Trusted face was not created.",
        )

    return {
        "success": True,
        "message": "Trusted face registered successfully.",
        "face": result.data[0],
    }


@router.get("/trusted")
async def get_trusted_faces(
    firebase_uid: str = Depends(get_current_firebase_uid),
):
    """Get trusted faces belonging to the authenticated user."""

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
    firebase_uid: str = Depends(get_current_firebase_uid),
):
    """Delete a trusted face belonging to the authenticated user."""

    supabase = get_supabase()

    if supabase is None:
        raise HTTPException(
            status_code=503,
            detail="Supabase is not configured.",
        )

    try:
        existing = supabase.table("trusted_faces").select("id,relationship").eq("user_id", firebase_uid).execute().data or []
        if any(_is_self(f.get("relationship")) for f in existing) and not _verified_self_recently(firebase_uid):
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
        raise HTTPException(
            status_code=500,
            detail="Failed to delete trusted face.",
        ) from exc

    if not result.data:
        raise HTTPException(
            status_code=404,
            detail="Trusted face not found.",
        )

    return {
        "success": True,
        "message": "Trusted face deleted successfully.",
    }


@router.post("/verify")
async def verify_face(
    image: UploadFile = File(...),
    firebase_uid: str = Depends(get_current_firebase_uid),
):
    """Verify a captured face against the user's trusted faces."""

    image_bytes = await image.read(MAX_IMAGE_BYTES + 1)

    if not image_bytes:
        raise HTTPException(
            status_code=400,
            detail="Uploaded image is empty. Please capture or select a valid photo.",
        )

    _validate_image_bytes(image_bytes)

    try:
        probe_embedding = face_service.get_embedding(image_bytes)
    except ValueError as exc:
        raise HTTPException(
            status_code=400,
            detail=str(exc),  # app-authored guidance messages (no face found, etc.)
        ) from exc
    except Exception as exc:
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

    if not trusted_faces:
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
        return {
            "success": True,
            "verified": False,
            "message": "No valid trusted face embeddings found.",
        }

    threshold = 0.40
    verified = best_similarity >= threshold

    if verified and _is_self(best_match.get("relationship")):
        log_event(MODULE_FACE, SELF_VERIFIED_EVENT, user_id=firebase_uid, actor=firebase_uid)

    return {
        "success": True,
        "verified": verified,
        "similarity": best_similarity,
        "threshold": threshold,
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