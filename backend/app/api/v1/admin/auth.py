"""Admin authentication (module 20): dedicated login, admin-scoped short-lived token, per-request guard."""
import hashlib
from datetime import datetime, timedelta, timezone
from typing import Set

from fastapi import APIRouter, Depends, HTTPException, Request, status

from app.api.v1.auth.router import (
    canonical_identifier,
    INVALID_CREDENTIALS,
    _DUMMY_HASH,
    _check_login_allowed,
    _clear_login_failures,
    LOGIN_MAX_FAILURES,
    LOGIN_WINDOW_SECONDS,
    _record_login_failure,
)
from app.core.config import settings
from app.core.logging import logger
from app.core.security import (
    _app_session_secret,
    AdminSession,
    create_admin_session_token,
    get_admin_session,
    verify_password,
)
from app.repositories.incident_repository import get_client
from app.repositories.user_repository import UserRepository
from app.schemas.auth import PasswordLoginRequest
from app.core.security import client_ip
from app.services.system_log import MODULE_ADMIN, MODULE_AUTH, log_event

auth_router = APIRouter(prefix="/auth")


def admin_uids() -> Set[str]:
    return {u.strip() for u in (settings.ADMIN_UIDS or "").split(",") if u.strip()}


class AdminStoreError(RuntimeError):
    """The admin/user store could not be queried - distinct from 'not an admin'."""


def check_admin_uid(uid: str) -> bool:
    """True/False for admin status; raises AdminStoreError when the answer cannot be determined."""
    try:
        # A suspended account loses admin rights immediately, whichever way it was granted.
        users = get_client().table("users").select("is_active").eq("firebase_uid", uid).limit(1).execute().data
    except Exception as err:  # noqa: BLE001
        logger.error(f"is_admin_uid: users lookup failed: {err}")
        raise AdminStoreError(str(err)) from err
    if users and users[0].get("is_active") is False:
        return False
    if uid in admin_uids():
        return True
    try:
        rows = (
            get_client().table("admin_users").select("id").eq("firebase_uid", uid).eq("is_active", True)
            .limit(1).execute().data
        )
        return bool(rows)
    except Exception as err:  # noqa: BLE001 - table/column missing or store down
        logger.error(f"is_admin_uid: admin_users lookup failed (treated as not admin): {err}")
        raise AdminStoreError(str(err)) from err


def is_admin_uid(uid: str, raise_on_error: bool = False) -> bool:
    """Per-request guard variant: any store error means 'not admin' (fail closed) but is logged.
    With raise_on_error=True (login) a store error raises AdminStoreError so it can be reported as 503."""
    try:
        return check_admin_uid(uid)
    except AdminStoreError:
        if raise_on_error:
            raise
        return False


ADMIN_UNAVAILABLE = "Admin service is temporarily unavailable (not a credentials problem). Please try again shortly."
LOGIN_FAILED_EVENT = "ADMIN_LOGIN_FAILED"


def _identifier_hash(identifier: str) -> str:
    """Salted SHA-256 of the normalised identifier: lets failures be counted without storing it."""
    return hashlib.sha256(_app_session_secret() + b"|admin-login|" + canonical_identifier(identifier).encode()).hexdigest()


def _persistent_failures(ident_hash: str) -> list:
    since = (datetime.now(timezone.utc) - timedelta(seconds=LOGIN_WINDOW_SECONDS)).isoformat()
    try:
        return (
            get_client().table("system_logs").select("created_at").eq("event", LOGIN_FAILED_EVENT)
            .eq("actor", "adminlogin:" + ident_hash).gte("created_at", since)
            .order("created_at").limit(LOGIN_MAX_FAILURES * 4).execute().data or []
        )
    except Exception as err:  # noqa: BLE001 - the in-memory limiter still applies
        logger.error(f"admin login limiter lookup failed: {err}")
        return []


def _check_persistent_limit(ident_hash: str) -> None:
    rows = _persistent_failures(ident_hash)
    if len(rows) >= LOGIN_MAX_FAILURES:
        retry_after = LOGIN_WINDOW_SECONDS
        try:
            oldest = datetime.fromisoformat(str(rows[0]["created_at"]).replace("Z", "+00:00"))
            retry_after = max(1, int(LOGIN_WINDOW_SECONDS - (datetime.now(timezone.utc) - oldest).total_seconds()))
        except Exception:  # noqa: BLE001
            pass
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many failed login attempts. Please try again later.",
            headers={"Retry-After": str(retry_after)},
        )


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
    ident_hash = _identifier_hash(payload.identifier)
    key = "admin|" + ident_hash  # identifier only: rotating IPs or containers must not reset the budget
    _check_login_allowed(key)
    _check_persistent_limit(ident_hash)

    try:
        user_record = UserRepository().get_by_identifier(payload.identifier)
    except RuntimeError as err:
        logger.error(f"Admin login unavailable: {err}")
        raise HTTPException(status_code=503, detail=ADMIN_UNAVAILABLE) from err

    stored_hash = user_record.get("password_hash") if user_record else None
    password_ok = verify_password(payload.password, stored_hash or _DUMMY_HASH)
    uid = user_record.get("firebase_uid") if user_record else None
    # The admin lookup runs for every request shape (same cost for unknown and registered accounts).
    try:
        admin_lookup = is_admin_uid(uid or "-", raise_on_error=True)
    except AdminStoreError as err:
        # Not a credentials problem: do NOT count it against the login budget, and say so (503).
        logger.error(f"Admin login unavailable: {err}")
        raise HTTPException(status_code=503, detail=ADMIN_UNAVAILABLE) from err
    admin_ok = bool(uid) and admin_lookup
    if not (user_record and stored_hash and password_ok and admin_ok):
        _record_login_failure(key)
        log_event(MODULE_ADMIN, LOGIN_FAILED_EVENT, level="WARN", actor="adminlogin:" + ident_hash, ip=ip,
                  data={"id_hash": ident_hash})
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
