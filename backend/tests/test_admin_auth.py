"""Admin console authentication: dedicated login, admin-scoped 30-minute token, per-request admin re-check."""
import importlib
import time
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from app.core import security
from app.core.config import settings
from app.core.security import create_admin_session_token, create_app_session_token, hash_password
from app.main import app
from fake_supabase import FakeSupabase

auth_mod = importlib.import_module("app.api.v1.auth.router")
client = TestClient(app)
ADMIN, USER = "uid-admin", "uid-user"
PW = "right-pass"


def users_for(identifier):
    return {
        "admin@x.com": {"firebase_uid": ADMIN, "password_hash": hash_password(PW)},
        "user@x.com": {"firebase_uid": USER, "password_hash": hash_password(PW)},
    }.get(identifier)


@pytest.fixture(autouse=True)
def env(monkeypatch):
    db = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    monkeypatch.setattr(settings, "ADMIN_UIDS", ADMIN)
    auth_mod.reset_login_rate_limit()
    with patch("app.api.v1.admin.auth.UserRepository") as repo:
        repo.return_value.get_by_identifier.side_effect = users_for
        yield db
    auth_mod.reset_login_rate_limit()
    app.dependency_overrides.clear()


def login(ident="admin@x.com", pw=PW):
    return client.post("/api/v1/admin/auth/login", json={"identifier": ident, "password": pw})


def bearer(token):
    return {"Authorization": f"Bearer {token}"}


def test_non_admin_gets_same_generic_401_as_wrong_password_and_unknown():
    responses = [login("user@x.com"), login("admin@x.com", "bad"), login("nobody@x.com")]
    for r in responses:
        assert r.status_code == 401 and r.json() == {"detail": "Invalid credentials"}


def test_admin_gets_scoped_token_with_30_minute_ttl(env):
    r = login()
    assert r.status_code == 200
    body = r.json()
    assert body["access_token"].startswith("aegis_admin.")
    assert security.ADMIN_SESSION_TTL_SECONDS == 30 * 60
    assert abs(body["expires_at"] - (time.time() + 30 * 60)) < 10
    me = client.get("/api/v1/admin/auth/me", headers=bearer(body["access_token"]))
    assert me.status_code == 200 and me.json() == {"ok": True, "expires_at": body["expires_at"]}
    assert client.get("/api/v1/admin/hotspots", headers=bearer(body["access_token"])).status_code == 200
    events = [(l["event"], l["module"]) for l in env.tables["system_logs"]]
    assert ("ADMIN_LOGIN", 20) in events and ("LOGIN_FAILED", 1) not in events
    assert "admin@x.com" not in str(env.tables["system_logs"]) and PW not in str(env.tables["system_logs"])


def test_failed_login_is_logged_without_identifier(env):
    login("user@x.com")
    rows = [l for l in env.tables["system_logs"] if l["event"] == "LOGIN_FAILED"]
    assert rows and "user@x.com" not in str(rows)


def test_app_user_token_rejected_on_admin_routes():
    for uid in (ADMIN, USER):
        r = client.get("/api/v1/admin/hotspots", headers=bearer(create_app_session_token(uid)))
        assert r.status_code == 401
    assert client.get("/api/v1/admin/auth/me", headers=bearer(create_app_session_token(ADMIN))).status_code == 401
    assert client.get("/api/v1/admin/hotspots").status_code == 401


def test_admin_token_rejected_on_user_route():
    token = login().json()["access_token"]
    assert client.get("/api/v1/me/privacy", headers=bearer(token)).status_code == 401


def test_admin_token_rejected_on_user_route_even_in_debug_jwt_fallback(monkeypatch):
    monkeypatch.setattr(settings, "DEBUG", True)
    token = login().json()["access_token"]
    assert client.get("/api/v1/me/privacy", headers=bearer(token)).status_code == 401


def test_forged_or_rescoped_tokens_rejected():
    app_token = create_app_session_token(ADMIN)
    forged = "aegis_admin." + app_token.removeprefix("aegis_session.")
    assert client.get("/api/v1/admin/hotspots", headers=bearer(forged)).status_code == 401
    good = login().json()["access_token"]
    assert client.get("/api/v1/admin/hotspots", headers=bearer(good[:-2] + "00")).status_code == 401


def test_expired_token_rejected(monkeypatch):
    token, _ = create_admin_session_token(ADMIN)
    assert client.get("/api/v1/admin/hotspots", headers=bearer(token)).status_code == 200
    real = time.time
    monkeypatch.setattr(security.time, "time", lambda: real() + 31 * 60)
    assert client.get("/api/v1/admin/hotspots", headers=bearer(token)).status_code == 401
    assert client.get("/api/v1/admin/auth/me", headers=bearer(token)).status_code == 401


def test_revoked_admin_rejected_on_next_call(monkeypatch):
    token = login().json()["access_token"]
    assert client.get("/api/v1/admin/hotspots", headers=bearer(token)).status_code == 200
    monkeypatch.setattr(settings, "ADMIN_UIDS", "")
    r = client.get("/api/v1/admin/hotspots", headers=bearer(token))
    assert r.status_code == 403
    assert client.get("/api/v1/admin/auth/me", headers=bearer(token)).status_code == 403
    assert login().status_code == 401


def test_admin_users_table_grants_and_revokes(env, monkeypatch):
    monkeypatch.setattr(settings, "ADMIN_UIDS", "")
    env.tables["admin_users"] = [{"id": "a1", "firebase_uid": USER, "is_active": True}]
    token = login("user@x.com").json()["access_token"]
    assert client.get("/api/v1/admin/hotspots", headers=bearer(token)).status_code == 200
    env.tables["admin_users"][0]["is_active"] = False
    assert client.get("/api/v1/admin/hotspots", headers=bearer(token)).status_code == 403
    assert any(l["event"] == "ADMIN_DENIED" for l in env.tables["system_logs"])


def test_login_limiter_triggers_after_five_failures():
    for _ in range(5):
        assert login("admin@x.com", "bad").status_code == 401
    blocked = login("admin@x.com", PW)
    assert blocked.status_code == 429 and "retry-after" in blocked.headers
    assert login("other@x.com", "bad").status_code == 401
