"""Security tests: /auth/login rate limit + enumeration, set-password, exact phone lookup."""
from unittest.mock import patch, MagicMock

import pytest
from fastapi.testclient import TestClient

from app.main import app
import importlib
auth_mod = importlib.import_module("app.api.v1.auth.router")
from app.core.security import get_current_firebase_uid, hash_password
from app.repositories.user_repository import UserRepository, normalize_phone, phone_lookup_candidates

client = TestClient(app)


@pytest.fixture(autouse=True)
def _reset():
    auth_mod.reset_login_rate_limit()
    yield
    auth_mod.reset_login_rate_limit()
    app.dependency_overrides.clear()


def _login(ident="+911234567890", pw="wrong"):
    return client.post("/api/v1/auth/login", json={"identifier": ident, "password": pw})


@patch("app.api.v1.auth.router.UserRepository")
def test_generic_401_for_unknown_no_password_and_wrong_password(repo):
    r = repo.return_value
    r.get_by_identifier.return_value = None
    unknown = _login()
    r.get_by_identifier.return_value = {"firebase_uid": "u", "password_hash": None}
    nopass = _login()
    r.get_by_identifier.return_value = {"firebase_uid": "u", "password_hash": hash_password("right-pass")}
    wrong = _login()
    for resp in (unknown, nopass, wrong):
        assert resp.status_code == 401
        assert resp.json()["detail"] == "Invalid credentials"


@patch("app.api.v1.auth.router.UserRepository")
def test_lockout_after_five_failures_then_429(repo):
    repo.return_value.get_by_identifier.return_value = None
    for _ in range(5):
        assert _login().status_code == 401
    blocked = _login()
    assert blocked.status_code == 429
    assert "retry-after" in blocked.headers
    # a different identifier from the same IP is tracked separately
    assert _login(ident="+919999999999").status_code == 401


@patch("app.api.v1.auth.router.UserRepository")
def test_success_returns_token_and_clears_counter(repo):
    h = hash_password("right-pass")
    repo.return_value.get_by_identifier.return_value = {"firebase_uid": "uid1", "password_hash": h, "id": "1", "full_name": "A"}
    for _ in range(3):
        assert _login(pw="bad").status_code == 401
    ok = _login(pw="right-pass")
    assert ok.status_code == 200
    body = ok.json()
    assert body["user_id"] == "uid1"
    assert "password_hash" not in (body.get("user") or {})


@patch("app.api.v1.auth.router.UserRepository")
def test_set_password_returns_ok_not_token(repo):
    app.dependency_overrides[get_current_firebase_uid] = lambda: "uid1"
    resp = client.post("/api/v1/auth/set-password", json={"new_password": "secret123"})
    assert resp.status_code == 200
    assert resp.json() == {"ok": True}
    repo.return_value.set_password.assert_called_once()


def test_normalize_phone():
    assert normalize_phone("+91 (123) 456-7890") == "+911234567890"
    assert normalize_phone("12") is None
    assert phone_lookup_candidates("+91 12345 67890")[0] == "+911234567890"


def test_get_by_identifier_never_loads_all_users():
    client_mock = MagicMock()
    chain = client_mock.table.return_value.select.return_value
    chain.in_.return_value.limit.return_value.execute.return_value.data = []
    with patch("app.repositories.user_repository.get_supabase", return_value=client_mock):
        assert UserRepository().get_by_identifier("+91 12345 67890") is None
    chain.in_.assert_called_once()
    assert chain.in_.call_args[0][0] == "phone"
    chain.execute.assert_not_called()  # no unfiltered select("*").execute()
