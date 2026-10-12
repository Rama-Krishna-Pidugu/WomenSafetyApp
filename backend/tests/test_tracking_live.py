"""Supabase live-position relay (fake Supabase)."""
import pytest
from fastapi.testclient import TestClient

import sys
import app.api.v1.tracking_live  # noqa: F401

live_module = sys.modules["app.api.v1.tracking_live.router"]
from app.core.security import get_current_firebase_uid
from app.main import app
from fake_supabase import FakeSupabase

client = TestClient(app)
SID = "session_abcdefgh1234"


def as_user(uid):
    app.dependency_overrides[get_current_firebase_uid] = lambda: uid


def body(**over):
    data = {"session_id": SID, "lat": 12.5, "lng": 77.5, "active": True, "battery": 80, "user_name": "Asha"}
    data.update(over)
    return data


@pytest.fixture
def db(monkeypatch):
    fake = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: fake)
    live_module._recent_writes.clear()
    as_user("u1")
    yield fake
    app.dependency_overrides.clear()


def test_owner_upsert_and_update(db):
    assert client.post("/api/v1/tracking/live", json=body()).json() == {"ok": True}
    assert client.post("/api/v1/tracking/live", json=body(lat=13.0, is_sos=True)).status_code == 200
    rows = db.tables["live_positions"]
    assert len(rows) == 1 and rows[0]["lat"] == 13.0 and rows[0]["is_sos"] is True


def test_other_user_forbidden(db):
    client.post("/api/v1/tracking/live", json=body())
    as_user("u2")
    assert client.post("/api/v1/tracking/live", json=body(lat=1.0)).status_code == 403
    assert db.tables["live_positions"][0]["lat"] == 12.5


def test_public_read_shape(db):
    client.post("/api/v1/tracking/live", json=body(speed=3.5))
    app.dependency_overrides.clear()
    r = client.get(f"/api/v1/tracking/live/{SID}")
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-store"
    data = r.json()
    assert "user_id" not in data and "u1" not in r.text
    assert data["lat"] == 12.5 and data["active"] is True and data["isSos"] is False
    assert data["userName"] == "Asha" and data["batteryLevel"] == 80 and data["speed"] == 3.5
    assert isinstance(data["updatedAt"], int) and data["updatedAt"] > 0


def test_unknown_and_invalid_id(db):
    assert client.get("/api/v1/tracking/live/unknown_session_id1").status_code == 404
    assert client.get("/api/v1/tracking/live/short").status_code == 422


def test_bad_lat_422(db):
    assert client.post("/api/v1/tracking/live", json=body(lat=91)).status_code == 422


def test_rate_limit(db):
    codes = [client.post("/api/v1/tracking/live", json=body()).status_code for _ in range(7)]
    assert codes[:5] == [200] * 5 and codes[-1] == 429
