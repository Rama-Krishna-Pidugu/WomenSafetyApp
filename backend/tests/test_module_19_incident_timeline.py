"""Module 19 incident timeline tests against a fake Supabase client (no network, no SQLite)."""
import uuid

import pytest
from fastapi.testclient import TestClient

from app.core.security import get_current_firebase_uid
from app.main import app
from fake_supabase import FakeSupabase

client = TestClient(app)

USER_ALICE = "user-alice-123"
USER_BOB = "user-bob-456"


@pytest.fixture(autouse=True)
def fake_db(monkeypatch):
    db = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    yield db
    app.dependency_overrides.clear()


def as_user(uid):
    app.dependency_overrides[get_current_firebase_uid] = lambda: uid


def test_create_and_retrieve_incident():
    as_user(USER_ALICE)
    inc_id = f"inc-alice-{uuid.uuid4().hex[:8]}"
    res = client.post("/api/v1/incidents", json={
        "clientIncidentId": inc_id, "triggerSource": "WEARABLE",
        "latitude": 12.9716, "longitude": 77.5946, "dangerScore": 85,
        "notes": "Emergency triggered via smart band double-tap",
    })
    assert res.status_code == 201
    data = res.json()
    assert data["id"] == inc_id and data["userId"] == USER_ALICE
    assert data["triggerSource"] == "WEARABLE" and data["status"] == "ACTIVE"

    # idempotent re-create
    assert client.post("/api/v1/incidents", json={"clientIncidentId": inc_id}).status_code == 201
    incidents = client.get("/api/v1/incidents").json()
    assert [i["id"] for i in incidents].count(inc_id) == 1


def test_cross_user_access_prevention():
    as_user(USER_ALICE)
    inc_id = f"inc-alice-secret-{uuid.uuid4().hex[:8]}"
    client.post("/api/v1/incidents", json={"clientIncidentId": inc_id, "triggerSource": "MANUAL_BUTTON"})

    as_user(USER_BOB)
    assert client.get(f"/api/v1/incidents/{inc_id}").status_code == 403
    assert client.get(f"/api/v1/incidents/{inc_id}/timeline").status_code == 403
    assert client.post(f"/api/v1/incidents/{inc_id}/timeline",
                       json={"eventType": "SOS_CANCELLED"}).status_code == 403
    assert client.post("/api/v1/incidents", json={"clientIncidentId": inc_id}).status_code == 403
    assert client.get("/api/v1/incidents").json() == []


def test_timeline_events_and_idempotency():
    as_user(USER_ALICE)
    inc_id = f"inc-alice-tl-{uuid.uuid4().hex[:8]}"
    client.post("/api/v1/incidents", json={"clientIncidentId": inc_id, "triggerSource": "VOICE"})

    payload = {
        "clientEventId": f"evt-photo-{uuid.uuid4().hex[:8]}", "eventType": "PHOTO_CAPTURED",
        "source": "EVIDENCE", "severity": "MEDIUM", "title": "Photo evidence captured",
        "metadata": {"sha256": "mock-hash-123", "count": 2},
    }
    res1 = client.post(f"/api/v1/incidents/{inc_id}/timeline", json=payload)
    res2 = client.post(f"/api/v1/incidents/{inc_id}/timeline", json=payload)
    assert res1.status_code == 201 and res2.status_code == 201
    assert res1.json()["id"] == res2.json()["id"]
    assert res1.json()["clientEventId"] == payload["clientEventId"]
    assert res1.json()["eventType"] == "PHOTO_CAPTURED"

    client.post(f"/api/v1/incidents/{inc_id}/timeline", json={
        "clientEventId": "evt-threat", "eventType": "HIGH_RISK_DETECTED",
        "source": "BEHAVIOR_ANALYSIS", "severity": "HIGH",
    })
    events = client.get(f"/api/v1/incidents/{inc_id}/timeline").json()
    types = [e["eventType"] for e in events]
    assert types.count("PHOTO_CAPTURED") == 1
    assert "INCIDENT_CREATED" in types and "HIGH_RISK_DETECTED" in types


def test_client_event_id_lookup_is_user_scoped():
    """A second user reusing another user's clientEventId must get their own event."""
    as_user(USER_ALICE)
    client.post("/api/v1/incidents", json={"clientIncidentId": "inc-a"})
    a = client.post("/api/v1/incidents/inc-a/timeline",
                    json={"clientEventId": "shared-key", "eventType": "SOS_ACTIVATED", "title": "alice"}).json()
    as_user(USER_BOB)
    client.post("/api/v1/incidents", json={"clientIncidentId": "inc-b"})
    b = client.post("/api/v1/incidents/inc-b/timeline",
                    json={"clientEventId": "shared-key", "eventType": "SOS_CANCELLED", "title": "bob"})
    assert b.status_code == 201
    assert b.json()["id"] != a["id"] and b.json()["userId"] == USER_BOB
    assert b.json()["incidentId"] == "inc-b"


@pytest.mark.parametrize("event_type", [
    "SOS_TRIGGERED", "SOS_ACTIVATED", "SOS_CANCELLED", "LIVE_SHARING_STARTED", "LIVE_SHARING_STOPPED",
    "CONTACTS_NOTIFIED", "SMS_SENT", "CALL_INITIATED", "AUDIO_RECORDING_STARTED",
    "AUDIO_RECORDING_STOPPED", "AUDIO_UPLOADED", "VIDEO_RECORDING_STARTED", "VIDEO_RECORDING_STOPPED",
    "VIDEO_UPLOADED", "PHOTO_CAPTURED", "EVIDENCE_UPLOAD_FAILED",
])
def test_documented_event_types_accepted(event_type):
    as_user(USER_ALICE)
    client.post("/api/v1/incidents", json={"clientIncidentId": "inc-ev"})
    res = client.post("/api/v1/incidents/inc-ev/timeline", json={"eventType": event_type})
    assert res.status_code == 201 and res.json()["eventType"] == event_type


def test_invalid_event_type_rejected():
    as_user(USER_ALICE)
    assert client.post("/api/v1/incidents/x/timeline", json={"eventType": "bad type!"}).status_code == 422


def test_incident_lifecycle_resolution():
    as_user(USER_ALICE)
    client.post("/api/v1/incidents", json={"clientIncidentId": "inc-life", "triggerSource": "SHAKE"})
    res = client.patch("/api/v1/incidents/inc-life/status",
                       json={"status": "RESOLVED", "notes": "User safely reached destination."})
    assert res.status_code == 200
    assert res.json()["status"] == "RESOLVED" and res.json()["endedAt"] is not None
    assert client.patch("/api/v1/incidents/inc-life/status", json={"status": "WHATEVER"}).status_code == 422
    assert client.patch("/api/v1/incidents/nope/status", json={"status": "CLOSED"}).status_code == 404


def test_incident_location_tracking():
    as_user(USER_ALICE)
    client.post("/api/v1/incidents", json={"clientIncidentId": "inc-loc"})
    for lat, lon, ts in ((12.9716, 77.5946, "2026-01-01T00:00:01Z"), (12.9720, 77.5950, "2026-01-01T00:00:02Z")):
        assert client.post("/api/v1/incidents/inc-loc/locations",
                           json={"latitude": lat, "longitude": lon, "timestamp": ts}).status_code == 201
    pts = client.get("/api/v1/incidents/inc-loc/locations").json()
    assert [p["latitude"] for p in pts] == [12.9716, 12.9720]
    as_user(USER_BOB)
    assert client.get("/api/v1/incidents/inc-loc/locations").status_code == 403


def test_supabase_not_configured_returns_503(monkeypatch):
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: None)
    as_user(USER_ALICE)
    assert client.get("/api/v1/incidents").status_code == 503
    assert client.post("/api/v1/incidents", json={"clientIncidentId": "z"}).status_code == 503


def test_db_error_returns_generic_500(monkeypatch):
    class Boom:
        def table(self, *_):
            raise RuntimeError("secret connection string leaked")

    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: Boom())
    as_user(USER_ALICE)
    res = client.get("/api/v1/incidents")
    assert res.status_code == 500
    assert "secret" not in res.text


def test_incident_endpoints_require_auth():
    app.dependency_overrides.clear()
    assert client.get("/api/v1/incidents").status_code in (401, 403)
