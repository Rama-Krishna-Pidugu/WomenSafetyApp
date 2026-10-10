"""Admin authentication (module 20): dedicated login, admin-scoped short-lived token, per-request guard."""
from typing import Set

from fastapi import APIRouter, Depends, HTTPException, Request, status

from app.api.v1.auth.router import (
    INVALID_CREDENTIALS,
    _DUMMY_HASH,
    _check_login_allowed,
    _clear_login_failures,
    _login_key,
    _record_login_failure,
)
from app.core.config import settings
from app.core.logging import logger
from app.core.security import (
    AdminSession,
    create_admin_session_token,
    get_admin_session,
    verify_password,
)
from app.repositories.incident_repository import get_client
from app.repositories.user_repository import UserRepository
from app.schemas.auth import PasswordLoginRequest
from app.services.system_log import MODULE_ADMIN, MODULE_AUTH, client_ip, log_event

auth_router = APIRouter(prefix="/auth")


def admin_uids() -> Set[str]:
    return {u.strip() for u in (settings.ADMIN_UIDS or "").split(",") if u.strip()}


def is_admin_uid(uid: str) -> bool:
    if uid in admin_uids():
        return True
    try:
        rows = (
            get_client().table("admin_users").select("id").eq("firebase_uid", uid).eq("is_active", True)
            .limit(1).execute().data
        )
        return bool(rows)
    except Exception:  # noqa: BLE001 - table/column missing or store down => not an admin
        return False


def require_admin(request: Request, session: AdminSession = Depends(get_admin_session)) -> str:
    """Admin guard: admin-scoped token + admin status re-checked on every request + audit log."""
    uid = session.uid
    ip = client_ip(request)
    route = f"{request.method} {request.url.path}"
    if not is_admin_uid(uid):
        log_event(MODULE_ADMIN, "ADMIN_DENIED", user_id=uid, actor=uid, level="WARN", ip=ip, data={"route": route})
        raise HTTPException(status_code=403, detail="Admin access required")
    log_event(MODULE_ADMIN, "ADMIN_REQUEST", actor=uid, ip=ip, data={"route": route})
    return uid


@auth_router.post("/login")
async def admin_login(payload: PasswordLoginRequest, request: Request):
    if not payload.identifier or not payload.identifier.strip() or not payload.password:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Identifier and password are required.")

    ip = client_ip(request)
    key = "admin|" + _login_key(request, payload.identifier)
    _check_login_allowed(key)

    try:
        user_record = UserRepository().get_by_identifier(payload.identifier)
    except RuntimeError as err:
        logger.error(f"Admin login unavailable: {err}")
        raise HTTPException(status_code=503, detail="Service temporarily unavailable") from err

    stored_hash = user_record.get("password_hash") if user_record else None
    password_ok = verify_password(payload.password, stored_hash or _DUMMY_HASH)
    uid = user_record.get("firebase_uid") if user_record else None
    # Admin check runs for every request shape so non-admins fail identically to bad passwords.
    admin_ok = bool(uid) and is_admin_uid(uid)
    if not (user_record and stored_hash and password_ok and admin_ok):
        _record_login_failure(key)
        log_event(MODULE_AUTH, "LOGIN_FAILED", level="WARN", ip=ip, data={"method": "admin_password"})
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=INVALID_CREDENTIALS)

    _clear_login_failures(key)
    token, expires_at = create_admin_session_token(uid)
    log_event(MODULE_ADMIN, "ADMIN_LOGIN", actor=uid, ip=ip, data={"method": "password"})
    return {"access_token": token, "token_type": "bearer", "expires_at": expires_at}


@auth_router.get("/me")
async def admin_me(request: Request, session: AdminSession = Depends(get_admin_session)):
    if not is_admin_uid(session.uid):
        raise HTTPException(status_code=403, detail="Admin access required")
    return {"ok": True, "expires_at": session.expires_at}
