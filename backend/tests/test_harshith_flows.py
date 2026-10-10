"""Public SMS-link flow + auth coverage for SOS / GPS / places / tracking routes."""
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core.security import get_current_firebase_uid
from app.main import app
from fake_supabase import FakeSupabase

client = TestClient(app, follow_redirects=False)
ROOT = Path(__file__).resolve().parents[2]
SESSION = "sos-1760000000000-abcdefghijklmnopqr"


@pytest.fixture
def db(monkeypatch):
    fake = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: fake)
    monkeypatch.setattr("app.services.base_url.settings.PUBLIC_BASE_URL", "https://aegis.vercel.example")
    app.dependency_overrides.clear()
    yield fake
    app.dependency_overrides.clear()


def _link(uid="uid-a", session=SESSION):
    app.dependency_overrides[get_current_firebase_uid] = lambda: uid
    r = client.post("/api/v1/tracking/links", json={"session_id": session})
    app.dependency_overrides.clear()
    return r


def test_sms_link_uses_public_base_url_and_resolves_without_auth(db):
    r = _link()
    assert r.status_code == 201
    url = r.json()["url"]
    assert url == f"https://aegis.vercel.example/t/{r.json()['code']}"
    res = client.get(f"/t/{r.json()['code']}")  # no auth header
    assert res.status_code == 302
    assert res.headers["location"] == f"https://aegis.vercel.example/track.html?sessionId={SESSION}"
    assert res.headers["referrer-policy"] == "no-referrer"


def test_link_creation_requires_auth_and_rejects_short_session_ids(db):
    assert client.post("/api/v1/tracking/links", json={"session_id": SESSION}).status_code in (401, 403)
    assert _link(session="short-id-1234").status_code == 422  # RTDB rule + page need >= 16 chars


def test_bad_codes_get_friendly_page_without_data(db):
    for code in ("nope1234", "a" * 40, "x"):
        r = client.get(f"/t/{code}")
        assert r.status_code == 404
        assert "text/html" in r.headers["content-type"]
        assert "expired" in r.text.lower()
        assert "session" not in r.text.lower()


def test_tracking_pages_public_and_embed_no_user_data(db):
    for path in ("/track.html", f"/track/{SESSION}", f"/track.html?sessionId={SESSION}"):
        r = client.get(path)
        assert r.status_code == 200
        assert SESSION not in r.text and "uid-a" not in r.text
        assert r.headers["cache-control"] == "no-store"


def test_rtdb_rules_public_read_owner_bound_write():
    rules = json.loads((ROOT / "firebase-database-rules.json").read_text())["rules"]
    ts = rules["tracking_sessions"]
    assert rules[".read"] is False and rules[".write"] is False
    assert ts[".read"] is False and ts[".write"] is False  # no listing of all sessions
    sess = ts["$sessionId"]
    assert sess[".read"] == "$sessionId.length >= 16"
    assert "auth != null" in sess[".write"] and "auth.uid" in sess[".write"]
    assert "ownerUid" in sess[".write"]


def test_geofence_and_places_require_auth(db):
    body = {"current_lat": 1, "current_lng": 1, "center_lat": 1, "center_lng": 1, "radius_meters": 100, "zone_name": "z"}
    assert client.post("/api/v1/gps/geofence/check", json=body).status_code in (401, 403)
    assert client.get("/api/v1/places/nearby?lat=1&lng=1").status_code in (401, 403)
    assert client.get("/api/v1/places/safe-routes?origin_lat=1&origin_lng=1&dest_lat=2&dest_lng=2").status_code in (401, 403)
    assert client.get("/api/v1/places/search?q=abc").status_code in (401, 403)


def test_geofence_inside_and_outside(db):
    app.dependency_overrides[get_current_firebase_uid] = lambda: "uid-a"
    base = {"center_lat": 16.5, "center_lng": 80.6, "radius_meters": 200, "zone_name": "Home"}
    near = client.post("/api/v1/gps/geofence/check", json={**base, "current_lat": 16.5005, "current_lng": 80.6})
    far = client.post("/api/v1/gps/geofence/check", json={**base, "current_lat": 16.6, "current_lng": 80.6})
    assert near.json()["is_inside"] is True and near.json()["zone_name"] == "Home"
    assert far.json()["is_inside"] is False and far.json()["distance_meters"] > 10000
