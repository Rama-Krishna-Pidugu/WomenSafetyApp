"""Security tests for app session tokens and the DEBUG-gated unsigned-JWT fallback."""
import asyncio
import base64
import json
import time

import pytest
from fastapi import HTTPException

from app.core import security
from app.core.config import settings


def _run(token):
    return asyncio.run(security.get_current_firebase_identity(authorization=f"Bearer {token}"))


@pytest.fixture
def secret(monkeypatch):
    monkeypatch.setattr(settings, "APP_SESSION_SECRET", "unit-test-secret", raising=False)
    monkeypatch.setattr(settings, "DEBUG", False, raising=False)


def _b64(d):
    return base64.urlsafe_b64encode(json.dumps(d).encode()).rstrip(b"=").decode()


def _unsigned_jwt(uid):
    return f"{_b64({'alg': 'none'})}.{_b64({'uid': uid})}.sig"


def test_valid_session_token_roundtrip(secret):
    assert _run(security.create_app_session_token("uid-1")).uid == "uid-1"


def test_forged_signature_rejected(secret):
    tok = security.create_app_session_token("uid-1")
    prefix, payload, sig = tok.split(".")
    forged_payload = _b64({"uid": "victim", "exp": int(time.time()) + 999})
    for bad in (f"{prefix}.{forged_payload}.{sig}", f"{prefix}.{payload}.{'0' * 64}", f"{prefix}.{payload}."):
        with pytest.raises(HTTPException) as e:
            _run(bad)
        assert e.value.status_code == 401


def test_token_signed_with_other_secret_rejected(secret, monkeypatch):
    tok = security.create_app_session_token("uid-1")
    monkeypatch.setattr(settings, "APP_SESSION_SECRET", "different-secret", raising=False)
    with pytest.raises(HTTPException) as e:
        _run(tok)
    assert e.value.status_code == 401


def test_expired_token_rejected(secret, monkeypatch):
    monkeypatch.setattr(security, "APP_SESSION_TTL_SECONDS", -10)
    tok = security.create_app_session_token("uid-1")
    with pytest.raises(HTTPException) as e:
        _run(tok)
    assert e.value.status_code == 401


def test_secret_required_when_debug_off(monkeypatch):
    monkeypatch.setattr(settings, "APP_SESSION_SECRET", None, raising=False)
    monkeypatch.setattr(settings, "DEBUG", False, raising=False)
    with pytest.raises(RuntimeError):
        security.create_app_session_token("uid-1")
    # verification must fail closed (401), never accept
    with pytest.raises(HTTPException) as e:
        _run("aegis_session.abc.def")
    assert e.value.status_code == 401


def test_debug_off_rejects_unsigned_jwt_without_firebase(secret, monkeypatch):
    monkeypatch.setattr(security, "get_firebase_app", lambda: None)
    with pytest.raises(HTTPException) as e:
        _run(_unsigned_jwt("attacker"))
    assert e.value.status_code == 503


def test_debug_off_rejects_unsigned_jwt_when_firebase_present(secret, monkeypatch):
    class FakeAuth:
        @staticmethod
        def verify_id_token(_t):
            raise ValueError("bad signature")

    monkeypatch.setattr(security, "get_firebase_app", lambda: object())
    monkeypatch.setattr(security, "HAS_FIREBASE", True)
    monkeypatch.setattr(security, "firebase_auth", FakeAuth)
    with pytest.raises(HTTPException) as e:
        _run(_unsigned_jwt("attacker"))
    assert e.value.status_code == 401


def test_debug_on_dev_fallback_still_works(monkeypatch):
    monkeypatch.setattr(settings, "DEBUG", True, raising=False)
    monkeypatch.setattr(security, "get_firebase_app", lambda: None)
    assert _run(_unsigned_jwt("dev-user")).uid == "dev-user"
