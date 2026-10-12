import os
import hashlib
import hmac
import base64
import json
import time
from dataclasses import dataclass
from typing import Optional
from fastapi import Depends, Header, HTTPException, Request
from app.core.config import settings
from app.core.firebase import HAS_FIREBASE, get_firebase_app
from app.core.logging import logger

if HAS_FIREBASE:
    from firebase_admin import auth as firebase_auth
else:
    firebase_auth = None

APP_SESSION_PREFIX = "aegis_session."
APP_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60


def _app_session_secret() -> bytes:
    secret = settings.APP_SESSION_SECRET
    if not secret:
        if not settings.DEBUG:
            raise RuntimeError("APP_SESSION_SECRET must be set when DEBUG is off")
        secret = "aegis-development-session-secret"
    return secret.encode("utf-8")


def create_app_session_token(firebase_uid: str) -> str:
    payload = {
        "uid": firebase_uid,
        "exp": int(time.time()) + APP_SESSION_TTL_SECONDS,
    }
    payload_json = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    payload_b64 = base64.urlsafe_b64encode(payload_json).rstrip(b"=").decode("ascii")
    signature = hmac.new(_app_session_secret(), payload_b64.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{APP_SESSION_PREFIX}{payload_b64}.{signature}"


def _extract_uid_from_app_session_token(token: str) -> str:
    if not token.startswith(APP_SESSION_PREFIX):
        raise ValueError("Not an app session token")

    encoded = token.removeprefix(APP_SESSION_PREFIX)
    payload_b64, separator, signature = encoded.partition(".")
    if not separator or not payload_b64 or not signature:
        raise ValueError("Malformed app session token")

    expected_signature = hmac.new(
        _app_session_secret(), payload_b64.encode("ascii"), hashlib.sha256
    ).hexdigest()
    if not hmac.compare_digest(signature, expected_signature):
        raise ValueError("Invalid app session token signature")

    payload_b64 += "=" * (-len(payload_b64) % 4)
    payload = json.loads(base64.urlsafe_b64decode(payload_b64).decode("utf-8"))
    firebase_uid = payload.get("uid")
    expires_at = payload.get("exp")
    if not firebase_uid or not isinstance(expires_at, int) or expires_at <= int(time.time()):
        raise ValueError("Expired app session token")
    return firebase_uid


ADMIN_SESSION_PREFIX = "aegis_admin."
ADMIN_SESSION_TTL_SECONDS = 30 * 60


def _admin_signature(payload_b64: str) -> str:
    # Domain-separated from app session tokens so one can never be replayed as the other.
    return hmac.new(_app_session_secret(), b"admin:" + payload_b64.encode("ascii"), hashlib.sha256).hexdigest()


def create_admin_session_token(firebase_uid: str) -> tuple:
    """Short-lived admin-scoped token. Returns (token, expires_at_epoch). No refresh."""
    expires_at = int(time.time()) + ADMIN_SESSION_TTL_SECONDS
    payload = {"uid": firebase_uid, "exp": expires_at, "scope": "admin"}
    payload_b64 = base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode("utf-8")).rstrip(b"=").decode("ascii")
    return f"{ADMIN_SESSION_PREFIX}{payload_b64}.{_admin_signature(payload_b64)}", expires_at


def verify_admin_session_token(token: str) -> tuple:
    """Returns (uid, expires_at_epoch) or raises ValueError."""
    if not token.startswith(ADMIN_SESSION_PREFIX):
        raise ValueError("Not an admin session token")
    payload_b64, separator, signature = token.removeprefix(ADMIN_SESSION_PREFIX).partition(".")
    if not separator or not payload_b64 or not signature:
        raise ValueError("Malformed admin session token")
    if not hmac.compare_digest(signature, _admin_signature(payload_b64)):
        raise ValueError("Invalid admin session token signature")
    payload = json.loads(base64.urlsafe_b64decode(payload_b64 + "=" * (-len(payload_b64) % 4)).decode("utf-8"))
    uid, exp = payload.get("uid"), payload.get("exp")
    if payload.get("scope") != "admin" or not uid or not isinstance(exp, int) or exp <= int(time.time()):
        raise ValueError("Expired or wrongly scoped admin session token")
    return uid, exp


class AdminSession:
    def __init__(self, uid: str, expires_at: int):
        self.uid = uid
        self.expires_at = expires_at


async def get_admin_session(authorization: Optional[str] = Header(None)) -> AdminSession:
    """Accepts ONLY an admin-scoped session token (never app-user or Firebase tokens)."""
    token = authorization.removeprefix("Bearer ").strip() if authorization and authorization.startswith("Bearer ") else ""
    if not token:
        raise HTTPException(status_code=401, detail="Missing or malformed Authorization header")
    try:
        uid, exp = verify_admin_session_token(token)
    except Exception as exc:
        logger.warning(f"Admin session token verification failed: {exc}")
        raise HTTPException(status_code=401, detail="Invalid or expired authentication token") from exc
    return AdminSession(uid, exp)


def _decode_jwt_payload_unverified(token: str) -> dict:
    try:
        parts = token.split(".")
        if len(parts) != 3:
            raise ValueError("Not a valid JWT (expected 3 parts)")
        payload_b64 = parts[1]
        payload_b64 += "=" * (-len(payload_b64) % 4)
        payload_json = base64.urlsafe_b64decode(payload_b64).decode("utf-8")
        return json.loads(payload_json)
    except Exception as exc:
        raise ValueError(f"Failed to decode JWT payload: {exc}") from exc


def _extract_identity_from_unverified_token(token: str) -> "FirebaseIdentity":
    payload = _decode_jwt_payload_unverified(token)
    uid = payload.get("uid") or payload.get("user_id") or payload.get("sub")
    if not uid:
        raise ValueError("No uid/user_id/sub field found in token payload")
    return FirebaseIdentity(uid=uid, phone_number=payload.get("phone_number"))


@dataclass
class FirebaseIdentity:
    """The verified caller identity extracted from a Firebase ID token or app session token."""
    uid: str
    # Only populated for real Firebase ID tokens (phone-auth claim); app session
    # tokens carry no phone number, so callers must treat this as optional.
    phone_number: Optional[str] = None


async def get_current_firebase_identity(
    request: Request = None,  # type: ignore[assignment]  # injected by FastAPI; None when called directly
    authorization: Optional[str] = Header(None),
) -> FirebaseIdentity:
    """Verify the bearer token, and remember the caller on the request for the audit log."""
    identity = await _verify_identity(authorization)
    if is_account_suspended(identity.uid):
        logger.warning("Rejected request from suspended account")
        raise HTTPException(status_code=403, detail="Account suspended")
    if request is not None:
        request.state.uid = identity.uid
    return identity


# ── Suspension enforcement ───────────────────────────────────────────────────
# users.is_active=False means an admin suspended the account. Cached briefly so a request
# storm costs one lookup per uid per TTL, not one per request. Fails OPEN on store errors
# (an outage must not lock every victim out of SOS); a suspended user only gets in via a
# stale cache entry for at most SUSPENSION_CACHE_TTL_SECONDS.
SUSPENSION_CACHE_TTL_SECONDS = 60
_SUSPENSION_CACHE_MAX = 5000
_suspension_cache: dict = {}  # uid -> (expires_monotonic, suspended)


def clear_suspension_cache() -> None:
    _suspension_cache.clear()


def is_account_suspended(uid: str) -> bool:
    now = time.monotonic()
    hit = _suspension_cache.get(uid)
    if hit and hit[0] > now:
        return hit[1]
    suspended = False
    try:
        from app.repositories.incident_repository import get_client

        rows = get_client().table("users").select("is_active").eq("firebase_uid", uid).limit(1).execute().data
        suspended = bool(rows) and rows[0].get("is_active") is False
    except Exception as err:  # noqa: BLE001 - fail open, see above
        logger.warning(f"Suspension lookup failed (allowing request): {err}")
        return False
    if len(_suspension_cache) >= _SUSPENSION_CACHE_MAX:
        _suspension_cache.clear()
    _suspension_cache[uid] = (now + SUSPENSION_CACHE_TTL_SECONDS, suspended)
    return suspended


# ── Client IP ────────────────────────────────────────────────────────────────
def client_ip(request: Optional[Request]) -> Optional[str]:
    """Caller IP. X-Forwarded-For is attacker-controlled, so it is NEVER used. Behind AWS
    API Gateway / Lambda Function URL (Mangum puts the Lambda event in scope['aws.event']) the
    trustworthy value is requestContext sourceIp, which the gateway sets itself. Otherwise the
    direct socket peer is used."""
    if request is None:
        return None
    try:
        event = request.scope.get("aws.event") or {}
        ctx = event.get("requestContext") or {}
        ip = ((ctx.get("http") or {}).get("sourceIp")) or ((ctx.get("identity") or {}).get("sourceIp"))
        if ip:
            return str(ip)[:64]
    except Exception:  # noqa: BLE001
        pass
    return request.client.host[:64] if request.client else None


async def _verify_identity(authorization: Optional[str]) -> FirebaseIdentity:
    """
    Verifies the Firebase ID token from the `Authorization: Bearer <token>` header
    and returns the caller's real Firebase UID plus phone number (when available).
    """
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing or malformed Authorization header")

    token = authorization.removeprefix("Bearer ").strip()
    if not token:
        raise HTTPException(status_code=401, detail="Missing bearer token")

    if token.startswith(ADMIN_SESSION_PREFIX):
        # Admin tokens are valid on /admin routes only; never as a user identity (also blocks the DEBUG JWT fallback).
        raise HTTPException(status_code=401, detail="Invalid or expired authentication token")

    if token.startswith(APP_SESSION_PREFIX):
        try:
            return FirebaseIdentity(uid=_extract_uid_from_app_session_token(token))
        except Exception as exc:
            logger.warning(f"App session token verification failed: {exc}")
            raise HTTPException(status_code=401, detail="Invalid or expired authentication token") from exc

    firebase_app = get_firebase_app() if (HAS_FIREBASE and firebase_auth) else None

    if firebase_app:
        try:
            decoded = firebase_auth.verify_id_token(token)
            return FirebaseIdentity(uid=decoded["uid"], phone_number=decoded.get("phone_number"))
        except Exception as err:
            logger.warning(f"Firebase ID token verification failed: {err}")
            if settings.DEBUG:
                try:
                    identity = _extract_identity_from_unverified_token(token)
                    logger.info(f"Dev-mode fallback: extracted firebase UID '{identity.uid}' from unverified JWT")
                    return identity
                except Exception as exc:
                    logger.error(f"Dev-mode JWT decode fallback failed: {exc}")
            raise HTTPException(status_code=401, detail="Invalid or expired authentication token")
    else:
        if not settings.DEBUG:
            logger.error("Firebase Admin SDK unavailable and DEBUG is off - rejecting token")
            raise HTTPException(status_code=503, detail="Authentication service unavailable")
        logger.warning("Firebase Admin SDK unavailable - decoding JWT without signature verification (DEV MODE)")
        try:
            identity = _extract_identity_from_unverified_token(token)
            logger.info(f"Dev-mode: extracted firebase UID '{identity.uid}' from unverified JWT")
            return identity
        except Exception as exc:
            logger.error(f"Dev-mode JWT decode failed: {exc}")
            raise HTTPException(status_code=401, detail="Could not extract UID from token (dev mode)")


async def get_current_firebase_uid(identity: FirebaseIdentity = Depends(get_current_firebase_identity)) -> str:
    """Back-compat dependency for routes that only need the UID."""
    return identity.uid



def hash_password(password: str) -> str:
    """Hash a password using PBKDF2 with SHA-256 and a random 16-byte salt."""
    salt = os.urandom(16)
    key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 100000)
    return f"{salt.hex()}:{key.hex()}"


def verify_password(password: str, hashed: str) -> bool:
    """Verify a plain password against a stored PBKDF2 salt:key hash."""
    if not hashed or ":" not in hashed:
        return False
    try:
        salt_hex, key_hex = hashed.split(":", 1)
        if key_hex.startswith("$"):
            key_hex = key_hex[1:]
        salt = bytes.fromhex(salt_hex)
        expected_key = bytes.fromhex(key_hex)
        key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 100000)
        return hmac.compare_digest(key, expected_key)
    except Exception:
        return False
