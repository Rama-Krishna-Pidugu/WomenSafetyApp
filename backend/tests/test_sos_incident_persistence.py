"""/emergency/sos/trigger, /incidents/sync and /incidents/history persist to Supabase (fake client)."""
import time
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.core.security import get_current_firebase_uid
from app.main import app
from fake_supabase import FakeSupabase

client = TestClient(app)
UID, USER_ID = "uid-alice", "db-user-alice"


@pytest.fixture
def env(monkeypatch):
    db = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    app.dependency_overrides[get_current_firebase_uid] = lambda: UID
    with patch("app.api.v1.emergency.router.UserRepository") as users, \
         patch("app.api.v1.emergency.router.NotificationService") as notif:
        users.return_value.get_by_firebase_uid.return_value = {"id": USER_ID}
        yield db, notif
    app.dependency_overrides.clear()


def sos(**over):
    body = {"user_id": USER_ID, "trigger_type": "SHAKE", "latitude": 1.5, "longitude": 2.5}
    body.update(over)
    return client.post("/api/v1/emergency/sos/trigger", json=body)


def test_sos_trigger_creates_real_incident_and_events(env):
    db, notif = env
    res = sos()
    assert res.status_code == 201
    d = res.json()
    assert d["id"] != "sos-456" and len(d["id"]) == 36
    assert d["status"] == "ACTIVE" and d["trigger_type"] == "SHAKE" and d["user_id"] == USER_ID
    assert db.tables["safety_incidents"][0]["id"] == d["id"]
    assert db.tables["safety_incidents"][0]["user_id"] == UID

    events = client.get(f"/api/v1/incidents/{d['id']}/timeline").json()
    types = [e["eventType"] for e in events]
    assert types.index("SOS_TRIGGERED") < types.index("SOS_ACTIVATED")
    notif.return_value.send_sos_alert_to_user.assert_called_once()


def test_sos_trigger_forbidden_for_other_user(env):
    assert sos(user_id="someone-else").status_code == 403


def test_sos_persist_failure_still_alerts_then_503(env, monkeypatch):
    _, notif = env
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: None)
    res = sos()
    assert res.status_code == 503
    notif.return_value.send_sos_alert_to_user.assert_called_once()


def test_incident_sync_and_history(env):
    now = int(time.time() * 1000)
    base = {"clientIncidentId": "c-1", "firebaseUid": UID, "source": "BUTTON", "status": "active",
            "startedAt": now, "location": {"lat": 1.0, "lon": 2.0}, "occurredAt": now}
    r1 = client.post("/api/v1/emergency/incidents/sync", json={**base, "step": "SOS_TRIGGERED"})
    assert r1.status_code == 200 and r1.json()["data"]["incidentId"] == "c-1"
    # same step replayed -> no duplicate event
    client.post("/api/v1/emergency/incidents/sync", json={**base, "step": "SOS_TRIGGERED"})
    client.post("/api/v1/emergency/incidents/sync", json={**base, "step": "contacts-notified", "occurredAt": now + 1})
    client.post("/api/v1/emergency/incidents/sync",
                json={**base, "step": "SOS_CANCELLED", "status": "resolved", "occurredAt": now + 2})

    types = [e["eventType"] for e in client.get("/api/v1/incidents/c-1/timeline").json()]
    assert types.count("SOS_TRIGGERED") == 1
    assert "CONTACTS_NOTIFIED" in types and "SOS_CANCELLED" in types

    hist = client.get("/api/v1/emergency/incidents/history", params={"firebaseUid": UID}).json()
    assert hist["success"] is True and len(hist["data"]) == 1
    item = hist["data"][0]
    assert item["clientIncidentId"] == "c-1" and item["status"] == "RESOLVED" and item["firebaseUid"] == UID


def test_sync_and_history_are_scoped(env):
    now = int(time.time() * 1000)
    payload = {"clientIncidentId": "c-x", "firebaseUid": UID, "source": "BUTTON", "status": "active",
               "startedAt": now, "step": "SOS_TRIGGERED", "occurredAt": now}
    assert client.post("/api/v1/emergency/incidents/sync", json=payload).status_code == 200
    # another uid in body -> 403
    assert client.post("/api/v1/emergency/incidents/sync",
                       json={**payload, "firebaseUid": "other"}).status_code == 403
    assert client.get("/api/v1/emergency/incidents/history", params={"firebaseUid": "other"}).status_code == 403
    # another authenticated user cannot append to Alice's incident
    app.dependency_overrides[get_current_firebase_uid] = lambda: "uid-bob"
    assert client.post("/api/v1/emergency/incidents/sync",
                       json={**payload, "firebaseUid": "uid-bob"}).status_code == 403
    hist = client.get("/api/v1/emergency/incidents/history", params={"firebaseUid": "uid-bob"}).json()
    assert hist["data"] == []


def test_sync_requires_auth():
    app.dependency_overrides.clear()
    res = client.post("/api/v1/emergency/incidents/sync", json={})
    assert res.status_code in (401, 403, 422)
    assert client.get("/api/v1/emergency/incidents/history", params={"firebaseUid": "x"}).status_code in (401, 403)
