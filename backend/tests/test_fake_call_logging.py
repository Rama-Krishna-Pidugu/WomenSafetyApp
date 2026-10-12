"""Unit and integration tests for Fake Call activity logging (Module 8)."""
import pytest
from fastapi.testclient import TestClient

from app.core.security import get_current_firebase_uid
from app.main import app
from fake_supabase import FakeSupabase

client = TestClient(app)
ALICE = "uid-alice-123"
BOB = "uid-bob-456"


@pytest.fixture
def env(monkeypatch):
    db = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    yield db
    app.dependency_overrides.clear()


def test_record_single_fake_call_event(env):
    payload = {
        "session_id": "session-call-001",
        "event_type": "FAKE_CALL_SCHEDULED",
        "caller_name": "Mom",
        "delay_seconds": 30,
        "status": "success",
        "metadata": {"source": "quick_action"},
    }
    resp = client.post("/api/v1/fake-call/events", json=payload)
    assert resp.status_code == 201, resp.text
    data = resp.json()
    assert data["session_id"] == "session-call-001"
    assert data["event_type"] == "FAKE_CALL_SCHEDULED"
    assert data["caller_name"] == "Mom"
    assert data["delay_seconds"] == 30
    assert data["status"] == "success"
    assert data["user_id"] == ALICE
    assert "id" in data
    assert "occurred_at" in data
    assert "created_at" in data


def test_spoofed_user_id_is_ignored(env):
    """Never trust a user ID supplied by the client without server-side verification."""
    payload = {
        "user_id": "malicious-hacker-id",
        "session_id": "session-call-002",
        "event_type": "FAKE_CALL_COUNTDOWN_STARTED",
        "caller_name": "Police",
        "delay_seconds": 10,
        "status": "success",
    }
    resp = client.post("/api/v1/fake-call/events", json=payload)
    assert resp.status_code == 201
    data = resp.json()
    assert data["user_id"] == ALICE
    assert data["user_id"] != "malicious-hacker-id"


def test_record_batch_events(env):
    payload = {
        "events": [
            {
                "session_id": "session-batch-001",
                "event_type": "FAKE_CALL_INCOMING_DISPLAYED",
                "caller_name": "Boss",
                "status": "success",
            },
            {
                "session_id": "session-batch-001",
                "event_type": "FAKE_CALL_ANSWERED",
                "caller_name": "Boss",
                "status": "success",
            },
            {
                "session_id": "session-batch-001",
                "event_type": "FAKE_CALL_AUDIO_STARTED",
                "caller_name": "Boss",
                "status": "success",
            },
            {
                "session_id": "session-batch-001",
                "event_type": "FAKE_CALL_ENDED",
                "caller_name": "Boss",
                "status": "success",
            },
        ]
    }
    resp = client.post("/api/v1/fake-call/events/batch", json=payload)
    assert resp.status_code == 201
    saved = resp.json()
    assert len(saved) == 4
    for item in saved:
        assert item["user_id"] == ALICE
        assert item["session_id"] == "session-batch-001"


def test_record_failure_with_error_details(env):
    payload = {
        "session_id": "session-err-001",
        "event_type": "FAKE_CALL_AUDIO_FAILED",
        "caller_name": "Doctor",
        "status": "failure",
        "error_details": "Audio playback hardware failure: player not initialized",
    }
    resp = client.post("/api/v1/fake-call/events", json=payload)
    assert resp.status_code == 201
    data = resp.json()
    assert data["status"] == "failure"
    assert data["error_details"] == "Audio playback hardware failure: player not initialized"


def test_sensitive_data_and_audio_stripped(env):
    """Ensure passwords, tokens, audio, voice keys are stripped/redacted from metadata."""
    payload = {
        "session_id": "session-sec-001",
        "event_type": "FAKE_CALL_CANCELLED",
        "caller_name": "Friend",
        "status": "success",
        "metadata": {
            "token": "secret_jwt_token",
            "password": "my_password",
            "audio": "binary_audio_stream",
            "safe_note": "cancelled by user tap",
        },
    }
    resp = client.post("/api/v1/fake-call/events", json=payload)
    assert resp.status_code == 201
    meta = resp.json()["metadata"]
    assert "token" not in meta
    assert "password" not in meta
    assert "audio" not in meta
    assert meta.get("safe_note") == "cancelled by user tap"


def test_user_can_retrieve_own_logs(env):
    # Log 2 events for Alice
    client.post("/api/v1/fake-call/events", json={
        "session_id": "s-1",
        "event_type": "FAKE_CALL_SCHEDULED",
        "caller_name": "Alice Contact",
        "status": "success",
    })
    client.post("/api/v1/fake-call/events", json={
        "session_id": "s-1",
        "event_type": "FAKE_CALL_ANSWERED",
        "caller_name": "Alice Contact",
        "status": "success",
    })

    resp = client.get("/api/v1/fake-call/logs")
    assert resp.status_code == 200
    body = resp.json()
    assert "logs" in body
    assert len(body["logs"]) == 2
    assert body["logs"][0]["user_id"] == ALICE


def test_cross_user_isolation(env):
    # Alice logs an event
    create_resp = client.post("/api/v1/fake-call/events", json={
        "session_id": "alice-session",
        "event_type": "FAKE_CALL_SCHEDULED",
        "caller_name": "Alice Private",
        "status": "success",
    })
    alice_log_id = create_resp.json()["id"]

    # Switch identity to Bob
    app.dependency_overrides[get_current_firebase_uid] = lambda: BOB

    # Bob's log list should be empty
    bob_list = client.get("/api/v1/fake-call/logs")
    assert bob_list.status_code == 200
    assert len(bob_list.json()["logs"]) == 0

    # Bob cannot access Alice's log by ID
    bob_get = client.get(f"/api/v1/fake-call/logs/{alice_log_id}")
    assert bob_get.status_code == 404


def test_filter_by_session_id(env):
    client.post("/api/v1/fake-call/events", json={
        "session_id": "session-A",
        "event_type": "FAKE_CALL_SCHEDULED",
        "caller_name": "Caller A",
        "status": "success",
    })
    client.post("/api/v1/fake-call/events", json={
        "session_id": "session-B",
        "event_type": "FAKE_CALL_SCHEDULED",
        "caller_name": "Caller B",
        "status": "success",
    })

    resp = client.get("/api/v1/fake-call/logs?session_id=session-A")
    assert resp.status_code == 200
    logs = resp.json()["logs"]
    assert len(logs) == 1
    assert logs[0]["session_id"] == "session-A"
