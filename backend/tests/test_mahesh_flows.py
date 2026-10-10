"""Safe Journey / assistant flows: destination search, SOS escalation audit trail, watchdog idempotence."""
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app.core.security import get_current_firebase_uid
from app.main import app
from app.services import journey_service as js
from app.services import place_search_service as ps
from app.workers import journey_watchdog
from fake_supabase import FakeSupabase

client = TestClient(app)
UID = "uid-m"
T0 = datetime(2030, 1, 1, 12, 0, tzinfo=timezone.utc)


@pytest.fixture
def env(monkeypatch):
    db = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    monkeypatch.setattr(js, "notify_circle", lambda *a, **k: 1)
    monkeypatch.setattr("app.services.base_url.settings.PUBLIC_BASE_URL", "https://api.example.com")
    ps._cache.clear()
    app.dependency_overrides[get_current_firebase_uid] = lambda: UID
    yield db
    app.dependency_overrides.clear()


def _photon(*items):
    return {"features": [
        {"geometry": {"coordinates": [lng, lat]}, "properties": {"name": n, "osm_id": i, "city": "Pune", **({"street": "MG Road"} if n else {})}}
        for i, n, lat, lng in items
    ]}


def test_place_search_parses_and_caches(env, monkeypatch):
    calls = []

    async def fake_fetch(params):
        calls.append(params)
        return _photon((1, "Central Mall", 18.5, 73.8), (2, "", 18.6, 73.9))

    monkeypatch.setattr(ps, "_fetch", fake_fetch)
    r = client.get("/api/v1/places/search", params={"q": "central", "lat": 18.5, "lng": 73.8})
    assert r.status_code == 200
    places = r.json()["places"]
    assert len(places) == 1 and places[0]["name"] == "Central Mall"
    assert places[0]["lat"] == 18.5 and places[0]["lng"] == 73.8 and "MG Road" in places[0]["address"]
    client.get("/api/v1/places/search", params={"q": "central", "lat": 18.5, "lng": 73.8})
    assert len(calls) == 1


def test_place_search_failure_returns_empty_and_validates(env, monkeypatch):
    async def boom(params):
        raise RuntimeError("down")

    monkeypatch.setattr(ps, "_fetch", boom)
    assert client.get("/api/v1/places/search", params={"q": "mall"}).json() == {"places": []}
    assert client.get("/api/v1/places/search", params={"q": "a"}).status_code == 422


def test_stage3_escalation_is_logged_and_opens_photo_window(env):
    jid = "journey-sos-0001"
    r = client.post("/api/v1/journeys", json={
        "id": jid, "destination": {"name": "Home", "lat": 12.97, "lng": 77.59}, "origin": {"lat": 12.9, "lng": 77.5},
        "route": [[12.9, 77.5], [12.95, 77.55], [12.97, 77.59]], "planned_eta_at": "2030-01-01T10:00:00Z",
    })
    assert r.status_code == 201, r.text
    r = client.post(f"/api/v1/journeys/{jid}/escalate", json={"stage": 3, "reason": "VOICE: help", "lat": 12.9, "lng": 77.5})
    assert r.status_code == 200 and r.json()["photo_window"]["incident_id"] == jid
    assert env.tables.get("admin_access_grants")
    events = [l["event"] for l in env.tables["system_logs"] if l["module"] == 19]
    assert "JOURNEY_STARTED" in events and "JOURNEY_ESCALATED" in events


def test_watchdog_alerts_once_and_logs_expiry(env):
    def add(jid, **over):
        row = {
            "id": jid, "user_id": UID, "status": "ACTIVE", "dest_lat": 1, "dest_lng": 2,
            "started_at": (T0 - timedelta(minutes=30)).isoformat(),
            "last_ping_at": (T0 - timedelta(minutes=30)).isoformat(),
            "planned_eta_at": (T0 + timedelta(minutes=60)).isoformat(),
            "last_lat": 12.5, "last_lng": 77.5, "thresholds": {}, "tracking_code": "abc", "watchdog_stage": 0,
        }
        row.update(over)
        env.tables.setdefault("journeys", []).append(row)

    add("silent")
    add("old", started_at=(T0 - timedelta(hours=30)).isoformat(), last_ping_at=(T0 - timedelta(minutes=1)).isoformat())
    first = journey_watchdog.run_watchdog(now=T0)
    second = journey_watchdog.run_watchdog(now=T0)
    assert first["no_contact"] == 1 and first["expired"] == 1
    assert second["no_contact"] == 0 and second["expired"] == 0
    events = [l["event"] for l in env.tables["system_logs"] if l["module"] == 21]
    assert "JOURNEY_EXPIRED" in events and events.count("JOURNEY_WATCHDOG_NO_CONTACT") == 1
