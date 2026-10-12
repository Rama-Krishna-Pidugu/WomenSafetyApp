"""Comprehensive tests for Safe Journey logging, storage, and SOS audit trail."""
import pytest
from unittest.mock import MagicMock
from fastapi.testclient import TestClient

from app.core.security import get_current_firebase_uid
from app.main import app
from app.services import journey_service as js
from app.services.system_log import (
    MODULE_JOURNEY,
    MODULE_GPS,
    MODULE_TRACKING,
    MODULE_SOS,
    sanitize_log_data,
    log_event,
)
from fake_supabase import FakeSupabase

client = TestClient(app)
ALICE, BOB = "uid-alice", "uid-bob"
JID = "journey-alice-audit-1"


@pytest.fixture
def env(monkeypatch):
    db = FakeSupabase()
    system_log_calls = []

    def mock_log_event(module, event, *, user_id=None, actor=None, level="INFO", data=None, ip=None):
        safe_data = sanitize_log_data(data or {})
        system_log_calls.append({
            "module": module,
            "event": event,
            "user_id": user_id,
            "actor": actor,
            "level": level,
            "data": safe_data,
            "ip": ip,
        })

    import importlib
    journeys_mod = importlib.import_module("app.api.v1.journeys.router")
    tracking_mod = importlib.import_module("app.api.v1.tracking_live.router")
    emergency_mod = importlib.import_module("app.api.v1.emergency.router")

    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    monkeypatch.setattr("app.services.system_log.log_event", mock_log_event)
    monkeypatch.setattr(journeys_mod, "log_event", mock_log_event)
    monkeypatch.setattr(tracking_mod, "log_event", mock_log_event)
    monkeypatch.setattr(emergency_mod, "log_event", mock_log_event)

    pushes = []

    def fake_notify(uid, event_type, title, body, data=None, severity="INFO"):
        pushes.append({"uid": uid, "type": event_type, "title": title, "body": body, "data": data})
        return 2

    monkeypatch.setattr(js, "notify_circle", fake_notify)
    monkeypatch.setattr("app.services.base_url.settings.PUBLIC_BASE_URL", "https://api.example.com")
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    yield db, system_log_calls, pushes
    app.dependency_overrides.clear()


def start_alice_journey():
    payload = {
        "id": JID,
        "destination": {"name": "Home", "lat": 12.97, "lng": 77.59},
        "origin": {"lat": 12.9, "lng": 77.5},
        "route": [[12.9, 77.5], [12.95, 77.55], [12.97, 77.59]],
        "planned_eta_at": "2030-01-01T10:00:00Z",
    }
    return client.post("/api/v1/journeys", json=payload)


def test_authenticated_journey_event_persistence(env):
    """Voice keyword and countdown events are persisted to journey_events and logged."""
    db, system_logs, _ = env
    r = start_alice_journey()
    assert r.status_code == 201

    # Add VOICE_KEYWORD_DETECTED
    r_kw = client.post(
        f"/api/v1/journeys/{JID}/events",
        json={"type": "VOICE_KEYWORD_DETECTED", "severity": "HIGH", "data": {"keyword": "Help", "confidence": 0.95}},
    )
    assert r_kw.status_code == 201
    assert r_kw.json()["type"] == "VOICE_KEYWORD_DETECTED"

    # Add SOS_COUNTDOWN_STARTED
    r_cd = client.post(
        f"/api/v1/journeys/{JID}/events",
        json={"type": "SOS_COUNTDOWN_STARTED", "severity": "HIGH", "data": {"duration_s": 5, "source": "VOICE"}},
    )
    assert r_cd.status_code == 201

    # Verify events exist in db.journey_events
    events = [e for e in db.tables.get("journey_events", []) if e.get("journey_id") == JID]
    types = [e["event_type"] for e in events]
    assert "VOICE_KEYWORD_DETECTED" in types
    assert "SOS_COUNTDOWN_STARTED" in types

    # Verify mirrored in system_logs audit
    log_events = [l["event"] for l in system_logs]
    assert "VOICE_KEYWORD_DETECTED" in log_events
    assert "SOS_COUNTDOWN_STARTED" in log_events


def test_cross_user_writes_rejected(env):
    """Bob cannot write events or pings to Alice's journey, nor hijack Alice's live tracking session."""
    db, system_logs, _ = env
    r = start_alice_journey()
    assert r.status_code == 201

    # Switch to Bob
    app.dependency_overrides[get_current_firebase_uid] = lambda: BOB

    # Bob tries to write event to Alice's journey -> 404 (Not Found / Not Owned)
    r_evt = client.post(f"/api/v1/journeys/{JID}/events", json={"type": "JOURNEY_CHECKIN_OK"})
    assert r_evt.status_code == 404

    # Bob tries to ping Alice's journey -> 404
    r_ping = client.post(f"/api/v1/journeys/{JID}/ping", json={"lat": 12.91, "lng": 77.51})
    assert r_ping.status_code == 404

    # Now test live tracking ownership
    # Alice creates a live position session
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    session_id = "alice-session-12345678"
    r_live1 = client.post(
        "/api/v1/tracking/live",
        json={"session_id": session_id, "lat": 12.91, "lng": 77.51, "active": True},
    )
    assert r_live1.status_code == 200

    # Bob attempts to update Alice's live session -> 403 Forbidden
    app.dependency_overrides[get_current_firebase_uid] = lambda: BOB
    r_live_bob = client.post(
        "/api/v1/tracking/live",
        json={"session_id": session_id, "lat": 13.0, "lng": 78.0, "active": True},
    )
    assert r_live_bob.status_code == 403


def test_location_updates_stored_in_correct_backend_location(env):
    """Pings update public.journeys (and incident_locations if SOS), while live sharing updates public.live_positions."""
    db, _, _ = env
    start_alice_journey()

    # Ping writes to public.journeys
    r_ping = client.post(
        f"/api/v1/journeys/{JID}/ping",
        json={"lat": 12.93, "lng": 77.53, "accuracy": 5.0, "battery": 80},
    )
    assert r_ping.status_code == 200

    j_row = next(r for r in db.tables["journeys"] if r["id"] == JID)
    assert j_row["last_lat"] == 12.93
    assert j_row["last_lng"] == 77.53
    assert j_row["last_accuracy"] == 5.0
    assert j_row["last_battery"] == 80

    # Live position writes to public.live_positions
    sess = "session-test-012345678"
    r_live = client.post(
        "/api/v1/tracking/live",
        json={"session_id": sess, "lat": 12.94, "lng": 77.54, "accuracy": 8.0, "battery": 75, "active": True},
    )
    assert r_live.status_code == 200

    live_row = next(r for r in db.tables["live_positions"] if r["session_id"] == sess)
    assert live_row["user_id"] == ALICE
    assert live_row["lat"] == 12.94
    assert live_row["lng"] == 77.54
    assert live_row["accuracy"] == 8.0
    assert live_row["battery"] == 75


def test_cancelled_countdown_not_reported_as_triggered_sos(env):
    """When a countdown is cancelled, it logs SOS_COUNTDOWN_CANCELLED and does not trigger SOS."""
    db, system_logs, _ = env
    start_alice_journey()

    # Record countdown started
    client.post(
        f"/api/v1/journeys/{JID}/events",
        json={"type": "SOS_COUNTDOWN_STARTED", "severity": "HIGH", "data": {"reason": "Voice Help"}},
    )
    # Cancel countdown
    client.post(
        f"/api/v1/journeys/{JID}/events",
        json={"type": "SOS_COUNTDOWN_CANCELLED", "severity": "INFO", "data": {"via": "user_tap"}},
    )

    j_row = next(r for r in db.tables["journeys"] if r["id"] == JID)
    assert j_row["status"] == "ACTIVE"  # Still active, not SOS

    events = [e["event_type"] for e in db.tables.get("journey_events", []) if e.get("journey_id") == JID]
    assert "SOS_COUNTDOWN_CANCELLED" in events
    assert "SOS_TRIGGERED" not in events
    assert "JOURNEY_SOS_ESCALATED" not in events


def test_duplicate_event_handling_and_retry(env):
    """Repeated client_event_id is idempotent; duplicate escalation stages within dedupe window are ignored."""
    db, _, _ = env
    start_alice_journey()

    # First event with client_event_id
    r1 = client.post(
        f"/api/v1/journeys/{JID}/events",
        json={"type": "JOURNEY_BATTERY_LOW", "client_event_id": "client-low-bat-1", "data": {"battery": 8}},
    )
    assert r1.status_code == 201

    # Duplicate event with same client_event_id
    r2 = client.post(
        f"/api/v1/journeys/{JID}/events",
        json={"type": "JOURNEY_BATTERY_LOW", "client_event_id": "client-low-bat-1", "data": {"battery": 8}},
    )
    assert r2.status_code == 201
    # Both return successfully, but journey_events table only stores it once
    matching = [e for e in db.tables.get("journey_events", []) if e.get("client_event_id") == "client-low-bat-1"]
    assert len(matching) == 1

    # Escalation deduplication
    e1 = client.post(f"/api/v1/journeys/{JID}/escalate", json={"stage": 2, "reason": "Deviation 1"})
    assert e1.status_code == 200
    assert e1.json()["notified"] == 2

    # Immediate second escalation at same stage
    e2 = client.post(f"/api/v1/journeys/{JID}/escalate", json={"stage": 2, "reason": "Deviation retry"})
    assert e2.status_code == 200
    assert e2.json().get("deduplicated") is True
    assert e2.json()["notified"] == 0


def test_sensitive_data_excluded_from_logs():
    """Verify that sanitize_log_data strips passwords, tokens, API keys, and raw audio."""
    raw_payload = {
        "user_id": "uid-123",
        "journey_id": "j-456",
        "password": "SuperSecretPassword123!",
        "access_token": "Bearer eyJhbGciOi...",
        "api_key": "sk_live_xyz",
        "audio_stream": "base64audio...",
        "raw_audio": b"binary_pcm_audio",
        "nested": {
            "token": "refresh_token_abc",
            "safe_metric": 42.5,
            "keyword": "Help",
        },
    }

    sanitized = sanitize_log_data(raw_payload)

    assert sanitized["user_id"] == "uid-123"
    assert sanitized["journey_id"] == "j-456"
    assert sanitized["password"] == "[REDACTED]"
    assert sanitized["access_token"] == "[REDACTED]"
    assert sanitized["api_key"] == "[REDACTED]"
    assert sanitized["audio_stream"] == "[REDACTED]"
    assert sanitized["raw_audio"] == "[REDACTED]"
    assert sanitized["nested"]["token"] == "[REDACTED]"
    assert sanitized["nested"]["safe_metric"] == 42.5
    assert sanitized["nested"]["keyword"] == "Help"


def test_failed_notification_delivery_logged_truthfully(env, monkeypatch):
    """When notification dispatch fails, EMERGENCY_CONTACT_NOTIFICATION_FAILED and SOS_DELIVERY_FAILED are logged."""
    import importlib
    from unittest.mock import MagicMock
    db, system_logs, _ = env

    emergency_mod = importlib.import_module("app.api.v1.emergency.router")
    valid_uuid = "00000000-0000-0000-0000-000000000001"
    monkeypatch.setattr(emergency_mod.UserRepository, "get_by_firebase_uid", lambda self, uid: {"id": valid_uuid})

    mock_notif = MagicMock()
    mock_notif.dispatch_safety_event.side_effect = RuntimeError("SMS gateway down")
    monkeypatch.setattr(emergency_mod.router, "NotificationService", lambda db: mock_notif)
    monkeypatch.setattr(emergency_mod, "NotificationService", lambda db: mock_notif)

    r = client.post(
        "/api/v1/emergency/sos/trigger",
        json={"user_id": valid_uuid, "trigger_type": "VOICE", "latitude": 12.9, "longitude": 77.5},
    )
    assert r.status_code == 201

    events = [l["event"] for l in system_logs]
    assert "SOS_TRIGGERED" in events
    assert "EMERGENCY_CONTACT_NOTIFICATION_FAILED" in events
    assert "SOS_DELIVERY_FAILED" in events
    assert "SOS_DELIVERY_SUCCEEDED" not in events


def test_location_write_failure_logged_truthfully(env, monkeypatch):
    """When location ping update raises a database error, LOCATION_UPDATE_FAILED is logged."""
    db, system_logs, _ = env
    start_alice_journey()

    # Monkeypatch JourneyRepository.update to simulate failure
    from app.repositories.journey_repository import JourneyRepository
    def fail_update(*args, **kwargs):
        raise RuntimeError("Database connection lost")

    monkeypatch.setattr(JourneyRepository, "update", fail_update)

    r_ping = client.post(
        f"/api/v1/journeys/{JID}/ping",
        json={"lat": 12.95, "lng": 77.55},
    )
    # Ping should fail with 500 / 503
    assert r_ping.status_code in (500, 503)

    failed_logs = [l for l in system_logs if l["event"] == "LOCATION_UPDATE_FAILED"]
    assert len(failed_logs) >= 1
    assert "Database connection lost" in failed_logs[0]["data"].get("error", "")

