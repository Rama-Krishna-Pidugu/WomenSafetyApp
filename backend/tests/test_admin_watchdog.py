"""Admin API and journey watchdog tests (fake Supabase, injected clock)."""
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app.core.config import settings
from app.core.security import AdminSession, get_admin_session, get_current_firebase_uid
from app.main import app
from app.repositories.journey_repository import JourneyRepository
from app.services import journey_service as js
from app.workers import journey_watchdog
from app.workers.watchdog_lambda import handler
from fake_supabase import FakeSupabase

client = TestClient(app)
ADMIN, USER = "uid-admin", "uid-user"
T0 = datetime(2030, 1, 1, 12, 0, tzinfo=timezone.utc)


def as_admin_session(uid):
    app.dependency_overrides[get_admin_session] = lambda: AdminSession(uid, 2**31)


@pytest.fixture
def env(monkeypatch):
    db = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    monkeypatch.setattr(settings, "ADMIN_UIDS", f"other, {ADMIN}")
    as_admin_session(ADMIN)
    yield db
    app.dependency_overrides.clear()


def seed(db):
    db.tables["users"] = [
        {"id": "u1", "firebase_uid": USER, "full_name": "Asha K", "phone": "+911", "is_active": True,
         "created_at": "2029-12-30T00:00:00+00:00", "updated_at": "2029-12-31T00:00:00+00:00"},
        {"id": "u2", "firebase_uid": ADMIN, "full_name": "Root", "phone": "+912", "is_active": True,
         "created_at": "2029-12-01T00:00:00+00:00", "updated_at": "2029-12-31T00:00:00+00:00"},
    ]
    db.tables["safety_incidents"] = [
        {"id": "i1", "user_id": USER, "trigger_type": "VOICE", "status": "ACTIVE", "danger_score": 80,
         "latitude": 1.0, "longitude": 2.0, "started_at": "2030-01-01T00:00:00+00:00",
         "created_at": "2030-01-01T00:00:00+00:00"},
        {"id": "i2", "user_id": USER, "trigger_type": "MANUAL_BUTTON", "status": "RESOLVED", "danger_score": 10,
         "started_at": "2030-01-01T00:00:00+00:00", "ended_at": "2030-01-01T01:00:00+00:00",
         "created_at": "2030-01-01T00:00:00+00:00"},
    ]
    db.tables["incident_evidence"] = [{"id": "e1", "status": "uploaded", "size_bytes": 100}]


def test_non_admin_forbidden_and_logged(env):
    as_admin_session(USER)
    for path in ("overview", "incidents", "users", "logs", "hotspots", "health"):
        assert client.get(f"/api/v1/admin/{path}").status_code == 403
    assert any(l["event"] == "ADMIN_DENIED" and l["module"] == 20 for l in env.tables["system_logs"])


def test_admin_via_admin_users_table(env, monkeypatch):
    monkeypatch.setattr(settings, "ADMIN_UIDS", "")
    env.tables["admin_users"] = [{"id": "a1", "firebase_uid": USER, "is_active": True}]
    as_admin_session(USER)
    assert client.get("/api/v1/admin/hotspots").status_code == 200
    env.tables["admin_users"][0]["is_active"] = False
    assert client.get("/api/v1/admin/hotspots").status_code == 403


def test_overview_matches_dashboard_shape(env):
    seed(env)
    r = client.get("/api/v1/admin/overview")
    assert r.status_code == 200
    o = r.json()["overview"]
    for k in ("total_users", "active_users_7d", "suspended_users", "total_incidents", "active_incidents",
              "avg_response_seconds", "total_evidence", "storage_bytes_used"):
        assert k in o
    assert o["total_users"] == 2 and o["active_incidents"] == 1 and o["storage_bytes_used"] == 100
    assert o["users"] == 2 and "active_journeys" in o and "notifications_24h" in o


def test_incidents_and_filter(env):
    seed(env)
    all_ = client.get("/api/v1/admin/incidents").json()["incidents"]
    assert {i["id"] for i in all_} == {"i1", "i2"}
    active = client.get("/api/v1/admin/incidents?status=active").json()["incidents"]
    assert [i["id"] for i in active] == ["i1"] and active[0]["status"] == "active" and active[0]["severity"] == 80


def test_users_list_and_patch(env):
    seed(env)
    users = client.get("/api/v1/admin/users?q=asha").json()["users"]
    assert [u["id"] for u in users] == ["u1"] and users[0]["status"] == "active" and users[0]["is_admin"] is False
    r = client.patch("/api/v1/admin/users/u1", json={"status": "suspended", "reason": "fraud"})
    assert r.status_code == 200 and r.json()["user"]["status"] == "suspended"
    assert env.tables["users"][0]["is_active"] is False
    assert client.patch("/api/v1/admin/users/u1", json={"status": "weird"}).status_code == 422
    assert client.patch("/api/v1/admin/users/u1", json={"status": "active", "is_admin": True}).status_code == 422
    assert client.patch("/api/v1/admin/users/nope", json={"status": "active"}).status_code == 404
    assert client.patch("/api/v1/admin/users/u2", json={"status": "suspended", "reason": "x y z"}).status_code == 400  # self
    assert any(l["event"] == "ADMIN_USER_STATUS_CHANGED" for l in env.tables["system_logs"])


def test_logs_filters_and_every_call_logged(env):
    env.tables["system_logs"] = [
        {"id": "1", "module": 9, "level": "INFO", "event": "AI_CHAT", "created_at": "2000-01-01T00:00:01+00:00"},
        {"id": "2", "module": 1, "level": "WARN", "event": "LOGIN_FAILED", "created_at": "2000-01-01T00:00:02+00:00"},
    ]
    r = client.get("/api/v1/admin/logs?module=1").json()["logs"]
    assert [l["event"] for l in r] == ["LOGIN_FAILED"]
    r = client.get("/api/v1/admin/logs?before=2000-01-01T00:00:02%2B00:00").json()["logs"]
    assert [l["event"] for l in r] == ["AI_CHAT"]
    assert sum(1 for l in env.tables["system_logs"] if l["event"] == "ADMIN_REQUEST" and l["actor"] == ADMIN) == 2


def test_hotspots_empty_and_present_and_health(env):
    assert client.get("/api/v1/admin/hotspots").json() == {"hotspots": []}
    env.tables["crime_hotspots"] = [{"id": "h1", "name": "X", "lat": 1, "lng": 2, "risk_level": "high",
                                     "incident_count": 3, "updated_at": "2030-01-01T00:00:00+00:00"}]
    assert client.get("/api/v1/admin/hotspots").json()["hotspots"][0]["name"] == "X"
    h = client.get("/api/v1/admin/health").json()
    assert h["status"] == "ok" and any(m["service"] == "database" and m["metric"] == "up" for m in h["health"])
    assert client.get("/api/v1/admin/incidents/analytics").status_code == 200


# ---------------------------------------------------------------- watchdog
@pytest.fixture
def wd(monkeypatch):
    db = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    monkeypatch.setattr("app.services.base_url.settings.PUBLIC_BASE_URL", "https://api.example.com")
    pushes = []
    monkeypatch.setattr(js, "notify_circle", lambda uid, et, title, body, data=None, severity="INFO":
                        pushes.append((uid, et, body)) or 1)
    return db, pushes


def add_journey(db, **over):
    row = {
        "id": "j1", "user_id": USER, "status": "ACTIVE", "dest_lat": 1, "dest_lng": 2,
        "started_at": (T0 - timedelta(minutes=30)).isoformat(),
        "last_ping_at": (T0 - timedelta(minutes=1)).isoformat(),
        "planned_eta_at": (T0 + timedelta(minutes=60)).isoformat(),
        "last_lat": 12.5, "last_lng": 77.5, "thresholds": {}, "tracking_code": "abc123", "watchdog_stage": 0,
    }
    row.update(over)
    db.tables.setdefault("journeys", []).append(row)
    return row


def test_watchdog_quiet_journey_untouched(wd):
    db, pushes = wd
    add_journey(db)
    s = journey_watchdog.run_watchdog(now=T0)
    assert s["checked"] == 1 and s["no_contact"] == 0 and s["overdue"] == 0 and pushes == []


def test_watchdog_no_contact_once(wd):
    db, pushes = wd
    row = add_journey(db, last_ping_at=(T0 - timedelta(minutes=6)).isoformat())
    assert journey_watchdog.run_watchdog(now=T0)["no_contact"] == 1
    assert row["watchdog_stage"] == 1
    assert pushes[0][1] == "JOURNEY_NO_CONTACT" and "12.50000,77.50000" in pushes[0][2]
    assert "https://api.example.com/t/abc123" in pushes[0][2]
    # idempotent
    assert journey_watchdog.run_watchdog(now=T0 + timedelta(minutes=1))["no_contact"] == 0
    assert len(pushes) == 1
    assert any(e["event_type"] == "JOURNEY_WATCHDOG_NO_CONTACT" for e in db.tables["journey_events"])


def test_watchdog_respects_custom_threshold(wd):
    db, pushes = wd
    add_journey(db, thresholds={"watchdog_no_contact_min": 30}, last_ping_at=(T0 - timedelta(minutes=6)).isoformat())
    assert journey_watchdog.run_watchdog(now=T0)["no_contact"] == 0


def test_watchdog_overdue_stage2(wd):
    db, pushes = wd
    row = add_journey(db, planned_eta_at=(T0 - timedelta(minutes=11)).isoformat(), watchdog_stage=1)
    assert journey_watchdog.run_watchdog(now=T0)["overdue"] == 1
    assert row["watchdog_stage"] == 2 and pushes[0][1] == "JOURNEY_OVERDUE"
    assert journey_watchdog.run_watchdog(now=T0)["overdue"] == 0 and len(pushes) == 1


def test_watchdog_not_overdue_within_grace(wd):
    db, pushes = wd
    add_journey(db, planned_eta_at=(T0 - timedelta(minutes=9)).isoformat())
    assert journey_watchdog.run_watchdog(now=T0)["overdue"] == 0


def test_watchdog_both_alerts_same_run(wd):
    db, pushes = wd
    add_journey(db, last_ping_at=(T0 - timedelta(minutes=20)).isoformat(),
                planned_eta_at=(T0 - timedelta(minutes=30)).isoformat())
    s = journey_watchdog.run_watchdog(now=T0)
    assert s["no_contact"] == 1 and s["overdue"] == 1
    assert [p[1] for p in pushes] == ["JOURNEY_NO_CONTACT", "JOURNEY_OVERDUE"]


def test_watchdog_expires_after_24h_and_skips_ended(wd):
    db, pushes = wd
    old = add_journey(db, id="old", started_at=(T0 - timedelta(hours=25)).isoformat())
    done = add_journey(db, id="done", status="ARRIVED", last_ping_at=(T0 - timedelta(hours=3)).isoformat())
    s = journey_watchdog.run_watchdog(now=T0)
    assert s["expired"] == 1 and old["status"] == "EXPIRED" and old["ended_at"]
    assert done["status"] == "ARRIVED" and pushes == []


def test_watchdog_isolates_failures(wd, monkeypatch):
    db, pushes = wd
    add_journey(db, id="bad", last_ping_at="garbage")
    add_journey(db, id="good", last_ping_at=(T0 - timedelta(minutes=9)).isoformat())
    real = journey_watchdog._check

    def flaky(repo, journey, now, summary):
        if journey["id"] == "bad":
            raise RuntimeError("boom")
        return real(repo, journey, now, summary)

    monkeypatch.setattr(journey_watchdog, "_check", flaky)
    s = journey_watchdog.run_watchdog(now=T0)
    assert s["errors"] == 1 and s["no_contact"] == 1


def test_lambda_handler(wd, monkeypatch):
    db, pushes = wd
    monkeypatch.setattr("app.core.firebase.initialize_firebase", lambda: None)
    add_journey(db, last_ping_at="2000-01-01T00:00:00+00:00")
    out = handler({}, None)
    assert out["ok"] is True and out["checked"] == 1 and out["no_contact"] == 1


def test_ping_rearms_no_contact(wd, monkeypatch):
    db, pushes = wd
    add_journey(db, watchdog_stage=1)
    app.dependency_overrides[get_current_firebase_uid] = lambda: USER
    try:
        r = client.post("/api/v1/journeys/j1/ping", json={"lat": 1, "lng": 2})
        assert r.json()["watchdog_stage"] == 0
    finally:
        app.dependency_overrides.clear()


def test_sos_alerts_after_10s_with_top3_contacts(env):
    seed(env)
    now = datetime.now(timezone.utc)
    env.tables["safety_incidents"] = [
        {"id": "old", "user_id": USER, "trigger_type": "MANUAL_BUTTON", "status": "ACTIVE", "latitude": 1.0,
         "longitude": 2.0, "started_at": (now - timedelta(seconds=30)).isoformat(),
         "created_at": (now - timedelta(seconds=30)).isoformat()},
        {"id": "fresh", "user_id": USER, "trigger_type": "MANUAL_BUTTON", "status": "ACTIVE",
         "started_at": (now - timedelta(seconds=3)).isoformat(), "created_at": now.isoformat()},
        {"id": "done", "user_id": USER, "trigger_type": "MANUAL_BUTTON", "status": "RESOLVED",
         "started_at": (now - timedelta(minutes=5)).isoformat(), "created_at": now.isoformat()},
    ]
    env.tables["emergency_contacts"] = [
        {"id": f"c{i}", "user_id": "u1", "name": f"Contact {i}", "phone": f"+91900000000{i}",
         "relationship": "Friend", "priority": i, "is_active": True}
        for i in (4, 1, 3, 2)
    ]
    body = client.get("/api/v1/admin/sos-alerts").json()
    assert [a["incident_id"] for a in body["alerts"]] == ["old"]
    alert = body["alerts"][0]
    assert alert["user"]["full_name"] == "Asha K" and alert["user"]["phone"] == "+911"
    assert [c["name"] for c in alert["contacts"]] == ["Contact 1", "Contact 2", "Contact 3"]
    assert [c["primary"] for c in alert["contacts"]] == [True, True, False]
