import threading
import time
from typing import Dict, List

from fastapi import APIRouter, HTTPException, Depends, Request, status
from app.schemas.auth import TokenResponse, LoginRequest, PasswordLoginRequest, SetPasswordRequest, PasswordStatusResponse
from app.repositories.user_repository import UserRepository
from app.core.security import (
    create_app_session_token,
    get_current_firebase_identity,
    get_current_firebase_uid,
    hash_password,
    verify_password,
)
from app.core.logging import logger
from app.core.security import client_ip
from app.services.system_log import MODULE_AUTH, log_event

router = APIRouter(prefix="/auth", tags=["Authentication Module"])

# --- /auth/login brute-force protection (per client IP + identifier, in-memory) ---
# In-memory means per-process: fine for a single instance / best-effort on Lambda.
LOGIN_MAX_FAILURES = 5
LOGIN_WINDOW_SECONDS = 15 * 60
_login_failures: Dict[str, List[float]] = {}
_login_lock = threading.Lock()
_DUMMY_HASH = hash_password("dummy-password-for-timing-equalisation")
INVALID_CREDENTIALS = "Invalid credentials"


def canonical_identifier(identifier: str) -> str:
    """One canonical spelling per account so '+91 99999 99999', '9999999999' and '+919999999999'
    (or 'A@X.com' / 'a@x.com') share one rate-limit budget instead of each getting its own."""
    raw = (identifier or "").strip()
    if "@" in raw:
        return raw.lower()
    digits = "".join(ch for ch in raw if ch.isdigit())
    if not 7 <= len(digits) <= 15:
        return raw.lower()
    if raw.startswith("+"):
        return f"+{digits}"
    if len(digits) == 10 and digits[0] in "6789":
        return f"+91{digits}"
    if len(digits) == 12 and digits.startswith("91"):
        return f"+{digits}"
    return digits


def _login_key(request: Request, identifier: str) -> str:
    ip = client_ip(request) or "unknown"
    return f"{ip}|{canonical_identifier(identifier)}"


def _prune(key: str, now: float) -> List[float]:
    recent = [t for t in _login_failures.get(key, []) if now - t < LOGIN_WINDOW_SECONDS]
    if recent:
        _login_failures[key] = recent
    else:
        _login_failures.pop(key, None)
    return recent


def _check_login_allowed(key: str) -> None:
    now = time.time()
    with _login_lock:
        recent = _prune(key, now)
        if len(recent) >= LOGIN_MAX_FAILURES:
            retry_after = max(1, int(LOGIN_WINDOW_SECONDS - (now - recent[0])))
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Too many failed login attempts. Please try again later.",
                headers={"Retry-After": str(retry_after)},
            )


def _record_login_failure(key: str) -> None:
    now = time.time()
    with _login_lock:
        _prune(key, now)
        _login_failures.setdefault(key, []).append(now)


def _clear_login_failures(key: str) -> None:
    with _login_lock:
        _login_failures.pop(key, None)


def reset_login_rate_limit() -> None:
    """Test helper."""
    with _login_lock:
        _login_failures.clear()


@router.post("/verify-token", response_model=TokenResponse)
async def verify_id_token(payload: LoginRequest, request: Request):
    """
    Verifies a Firebase ID Token, generates a signed app session token,
    and returns user profile details if registered.
    """
    token = payload.firebase_id_token.strip() if payload.firebase_id_token else ""
    if not token:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="firebase_id_token is required.",
        )

    try:
        identity = await get_current_firebase_identity(authorization=f"Bearer {token}")
        uid = identity.uid
    except HTTPException:
        log_event(MODULE_AUTH, "LOGIN_FAILED", level="WARN", ip=client_ip(request), data={"method": "firebase"})
        raise
    except Exception as err:
        log_event(MODULE_AUTH, "LOGIN_FAILED", level="WARN", ip=client_ip(request), data={"method": "firebase"})
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired Firebase ID token",
        ) from err

    log_event(MODULE_AUTH, "LOGIN_SUCCESS", user_id=uid, ip=client_ip(request), data={"method": "firebase"})
    user_repo = UserRepository()
    try:
        user_record = user_repo.get_by_firebase_uid(uid)
    except RuntimeError as err:
        logger.error(f"verify-token unavailable: {err}")
        raise HTTPException(status_code=503, detail="Service temporarily unavailable") from err
    safe_user = {k: v for k, v in user_record.items() if k != "password_hash"} if user_record else None

    return TokenResponse(
        access_token=create_app_session_token(uid),
        user_id=uid,
        user=safe_user,
    )


@router.post("/login", response_model=TokenResponse)
async def login_with_password(payload: PasswordLoginRequest, request: Request):
    """
    Password login for registered users. Looks up user by phone/email in database,
    verifies password hash, and returns user profile details.
    """
    if not payload.identifier or not payload.identifier.strip():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Phone number or email is required.",
        )
    if not payload.password:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Password is required.",
        )

    key = _login_key(request, payload.identifier)
    _check_login_allowed(key)

    try:
        user_record = UserRepository().get_by_identifier(payload.identifier)
    except RuntimeError as err:
        logger.error(f"Login unavailable: {err}")
        raise HTTPException(status_code=503, detail="Service temporarily unavailable") from err

    stored_hash = user_record.get("password_hash") if user_record else None
    # Always run a hash verification so unknown/passwordless accounts are not
    # distinguishable from wrong passwords by response or timing.
    password_ok = verify_password(payload.password, stored_hash or _DUMMY_HASH)
    if not user_record or not stored_hash or not password_ok:
        _record_login_failure(key)
        log_event(MODULE_AUTH, "LOGIN_FAILED", level="WARN", ip=client_ip(request), data={"method": "password"})
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=INVALID_CREDENTIALS)

    if user_record.get("is_active") is False:
        log_event(MODULE_AUTH, "LOGIN_BLOCKED_SUSPENDED", user_id=user_record.get("firebase_uid"), level="WARN",
                  ip=client_ip(request), data={"method": "password"})
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Account suspended")

    _clear_login_failures(key)
    log_event(MODULE_AUTH, "LOGIN_SUCCESS", user_id=user_record.get("firebase_uid"), ip=client_ip(request),
              data={"method": "password"})
    logger.info(f"Password login successful for user {user_record.get('firebase_uid', '')[:8]}...")
    # Never expose password_hash to the client
    safe_user = {k: v for k, v in user_record.items() if k != "password_hash"}
    return TokenResponse(
        access_token=create_app_session_token(user_record.get("firebase_uid")),
        user_id=user_record.get("firebase_uid"),
        user=safe_user,
    )


@router.post("/set-password")
async def set_app_password(
    payload: SetPasswordRequest,
    current_uid: str = Depends(get_current_firebase_uid),
):
    """
    Allows an authenticated user to set or update their app password in the database.
    """
    if not payload.new_password or len(payload.new_password) < 6:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Password must be at least 6 characters.",
        )

    if payload.firebase_uid and payload.firebase_uid != current_uid:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Cannot set a password for another user.",
        )

    hashed = hash_password(payload.new_password)
    user_repo = UserRepository()
    try:
        user_repo.set_password(current_uid, hashed)
    except ValueError as err:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(err)) from err
    except RuntimeError as err:
        logger.error(f"Set password unavailable: {err}")
        raise HTTPException(status_code=503, detail="Service temporarily unavailable") from err
    except Exception as err:
        logger.error(f"Failed to set password for uid={current_uid[:8]}...: {err}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to set password",
        ) from err

    return {"ok": True}


@router.get("/password-status", response_model=PasswordStatusResponse)
async def get_password_status(current_uid: str = Depends(get_current_firebase_uid)):
    """Returns whether the authenticated user has set an app password in the database."""
    user_repo = UserRepository()
    return PasswordStatusResponse(has_password=user_repo.has_password(current_uid))
