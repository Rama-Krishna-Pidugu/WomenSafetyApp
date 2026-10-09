"""Safe Journey + behavior events + journey service tests (fake Supabase, notifications stubbed)."""
import pytest
from fastapi.testclient import TestClient

from app.core.security import get_current_firebase_uid
from app.main import app
from app.services import journey_service as js
from fake_supabase import FakeSupabase

client = TestClient(app)
ALICE, BOB = "uid-alice", "uid-bob"
JID = "journey-alice-0001"


@pytest.fixture
def env(monkeypatch):
    db = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    pushes = []

    def fake_notify(uid, event_type, title, body, data=None, severity="INFO"):
        pushes.append({"uid": uid, "type": event_type, "title": title, "body": body, "data": data})
        return 2

    monkeypatch.setattr(js, "notify_circle", fake_notify)
    monkeypatch.setattr("app.services.base_url.settings.PUBLIC_BASE_URL", "https://api.example.com")
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    yield db, pushes
    app.dependency_overrides.clear()


def as_user(uid):
    app.dependency_overrides[get_current_firebase_uid] = lambda: uid


def body(**over):
    b = {
        "id": JID,
        "destination": {"name": "Home", "lat": 12.97, "lng": 77.59},
        "origin": {"lat": 12.9, "lng": 77.5},
        "route": [[12.9, 77.5], [12.95, 77.55], [12.97, 77.59]],
        "planned_eta_at": "2030-01-01T10:00:00Z",
    }
    b.update(over)
    return b


def start(**over):
    return client.post("/api/v1/journeys", json=body(**over))


def test_start_journey_merges_thresholds_and_pushes(env):
    db, pushes = env
    r = start(thresholds={"corridor_m": 200, "sos_countdown_s": 999})
    assert r.status_code == 201
    j = r.json()
    assert j["id"] == JID and j["status"] == "ACTIVE"
    assert j["thresholds"]["corridor_m"] == 200  # override
    assert j["thresholds"]["sos_countdown_s"] == 30  # clamped to max
    assert j["thresholds"]["off_route_hold_s"] == 45  # server default
    code = j["tracking"]["code"]
    assert j["tracking"]["url"] == f"https://api.example.com/t/{code}"
    assert [p["type"] for p in pushes] == ["JOURNEY_STARTED"]
    assert pushes[0]["data"]["journey_id"] == JID
    assert db.tables["tracking_links"][0]["session_id"] == JID
    assert any(e["event_type"] == "JOURNEY_STARTED" for e in db.tables["journey_events"])
    assert any(l["event"] == "JOURNEY_STARTED" for l in db.tables["system_logs"])


def test_start_is_idempotent(env):
    _, pushes = env
    assert start().status_code == 201
    again = start()
    assert again.status_code == 200 and again.json()["id"] == JID
    assert len(pushes) == 1


def test_start_rejects_bad_thresholds_and_foreign_id(env):
    assert start(thresholds={"nope": 1}).status_code == 422
    assert start(thresholds={"corridor_m": "x"}).status_code == 422
    assert start(destination={"lat": 99, "lng": 0}).status_code == 422
    assert start().status_code == 201
    as_user(BOB)
    assert start().status_code == 409


def test_route_simplified_above_limit(env):
    route = [[12.0 + i * 1e-5, 77.0 + (i % 7) * 1e-5] for i in range(5000)]
    r = start(route=route)
    assert r.status_code == 201
    got = client.get(f"/api/v1/journeys/{JID}").json()["route"]
    assert len(got) <= 2000
    assert got[0] == [round(route[0][0], 6), round(route[0][1], 6)]
    assert got[-1] == [round(route[-1][0], 6), round(route[-1][1], 6)]


def test_simplify_short_route_untouched():
    r = [[1.0, 2.0], [1.1, 2.1]]
    assert js.simplify_route(r) == r


def test_ping_updates_and_battery_low_once(env):
    db, _ = env
    start()
    r = client.post(f"/api/v1/journeys/{JID}/ping", json={"lat": 12.91, "lng": 77.51, "accuracy": 10, "battery": 8})
    assert r.status_code == 200 and r.json()["status"] == "ACTIVE"
    client.post(f"/api/v1/journeys/{JID}/ping", json={"lat": 12.92, "lng": 77.52, "battery": 7})
    row = db.tables["journeys"][0]
    assert row["last_lat"] == 12.92 and row["last_battery"] == 7
    lows = [e for e in db.tables["journey_events"] if e["event_type"] == "JOURNEY_BATTERY_LOW"]
    assert len(lows) == 1


def test_ping_breadcrumb_only_with_incident(env):
    db, _ = env
    start()
    client.post(f"/api/v1/journeys/{JID}/ping", json={"lat": 12.91, "lng": 77.51})
    assert "incident_locations" not in db.tables or not db.tables["incident_locations"]


def test_ping_other_user_404(env):
    start()
    as_user(BOB)
    assert client.post(f"/api/v1/journeys/{JID}/ping", json={"lat": 1, "lng": 1}).status_code == 404
    assert client.get(f"/api/v1/journeys/{JID}").status_code == 404


def test_events_allowed_types_and_idempotency(env):
    start()
    ok = {"type": "JOURNEY_OFF_ROUTE_DETECTED", "severity": "HIGH", "client_event_id": "c1", "data": {"d": 40}}
    a = client.post(f"/api/v1/journeys/{JID}/events", json=ok)
    b = client.post(f"/api/v1/journeys/{JID}/events", json=ok)
    assert a.status_code == 201 and b.status_code == 201 and a.json()["id"] == b.json()["id"]
    assert client.post(f"/api/v1/journeys/{JID}/events", json={"type": "HACK"}).status_code == 422
    detail = client.get(f"/api/v1/journeys/{JID}").json()
    assert [e["type"] for e in detail["events"]].count("JOURNEY_OFF_ROUTE_DETECTED") == 1


def test_escalate_stage2_and_3(env):
    db, pushes = env
    start()
    r = client.post(f"/api/v1/journeys/{JID}/escalate", json={"stage": 2, "reason": "no answer"})
    assert r.status_code == 200 and r.json()["notified"] == 2
    assert pushes[-1]["type"] == "JOURNEY_ESCALATED"
    # duplicate retry within a minute is not re-sent
    again = client.post(f"/api/v1/journeys/{JID}/escalate", json={"stage": 2, "reason": "no answer"})
    assert again.json()["notified"] == 0
    r3 = client.post(f"/api/v1/journeys/{JID}/escalate", json={"stage": 3, "reason": "still no answer"})
    assert r3.json()["notified"] == 2
    types = [e["event_type"] for e in db.tables["journey_events"]]
    assert "JOURNEY_SOS_ESCALATED" in types
    assert client.post(f"/api/v1/journeys/{JID}/escalate", json={"stage": 1, "reason": "x"}).status_code == 422


def test_end_arrived_pushes_and_deactivates_link(env):
    db, pushes = env
    start()
    r = client.post(f"/api/v1/journeys/{JID}/end", json={"status": "ARRIVED", "lat": 12.97, "lng": 77.59})
    assert r.status_code == 200 and r.json()["status"] == "ARRIVED"
    assert pushes[-1]["type"] == "ARRIVED_SAFE"
    link = db.tables["tracking_links"][0]
    from app.repositories.tracking_link_repository import TrackingLinkRepository
    assert TrackingLinkRepository().resolve(link["code"]) is None
    # idempotent
    n = len(pushes)
    assert client.post(f"/api/v1/journeys/{JID}/end", json={"status": "ARRIVED"}).status_code == 200
    assert len(pushes) == n
    assert client.post(f"/api/v1/journeys/{JID}/end", json={"status": "BOGUS"}).status_code == 422


def test_end_sos_keeps_link_and_sets_incident(env):
    db, _ = env
    start()
    r = client.post(f"/api/v1/journeys/{JID}/end", json={"status": "SOS", "incident_id": "inc-1"})
    assert r.json()["incident_id"] == "inc-1"
    from app.repositories.tracking_link_repository import TrackingLinkRepository
    assert TrackingLinkRepository().resolve(db.tables["tracking_links"][0]["code"]) is not None


def test_incident_timeline_mirror_when_incident_set(env):
    db, _ = env
    from app.repositories.incident_repository import IncidentRepository
    from app.schemas.incident import IncidentCreate
    IncidentRepository().create_incident(ALICE, IncidentCreate(clientIncidentId="inc-9"))
    start()
    db.tables["journeys"][0]["incident_id"] = "inc-9"
    client.post(f"/api/v1/journeys/{JID}/events", json={"type": "JOURNEY_VOICE_DISTRESS", "severity": "CRITICAL"})
    assert any(t["event_type"] == "JOURNEY_VOICE_DISTRESS" for t in db.tables["incident_timeline_events"])


def test_list_journeys_mine_only(env):
    start()
    assert len(client.get("/api/v1/journeys").json()["journeys"]) == 1
    as_user(BOB)
    assert client.get("/api/v1/journeys").json()["journeys"] == []


def test_503_when_supabase_not_configured(monkeypatch):
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: None)
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    try:
        assert client.get("/api/v1/journeys").status_code == 503
    finally:
        app.dependency_overrides.clear()


def test_notify_circle_never_raises(monkeypatch):
    class Boom:
        def __init__(self, *a, **k):
            raise RuntimeError("fcm down")

    monkeypatch.setattr("app.services.notification.notification_service.NotificationService", Boom)
    monkeypatch.setattr("app.repositories.user_repository.UserRepository.get_by_firebase_uid",
                        lambda self, uid: {"id": "u1", "full_name": "Asha K"})
    assert js.notify_circle(ALICE, "JOURNEY_STARTED", "t", "b") == 0


def test_notify_circle_dispatches(monkeypatch):
    seen = {}

    class Svc:
        def dispatch_safety_event(self, **kw):
            seen.update(kw)
            return {"push": {"sent_count": 3}}

    monkeypatch.setattr("app.services.notification.notification_service.NotificationService", Svc)
    monkeypatch.setattr("app.repositories.user_repository.UserRepository.get_by_firebase_uid",
                        lambda self, uid: {"id": "u1", "full_name": "Asha K"})
    assert js.notify_circle(ALICE, "JOURNEY_NO_CONTACT", "No update from {name}", "b", {"x": 1}) == 3
    assert seen["user_id"] == "u1" and seen["title"] == "No update from Asha"


def test_new_event_types_allowed():
    from app.schemas.safety_circle import ALLOWED_SAFETY_EVENT_TYPES as A
    for t in ("JOURNEY_STARTED", "JOURNEY_ESCALATED", "JOURNEY_NO_CONTACT", "JOURNEY_OVERDUE", "ARRIVED_SAFE"):
        assert t in A


def test_env_override_of_defaults(monkeypatch):
    monkeypatch.setenv("JOURNEY_CORRIDOR_M", "300")
    assert js.merge_thresholds(None)["corridor_m"] == 300
    assert js.merge_thresholds({"corridor_m": 5})["corridor_m"] == 20


# ---------------------------------------------------------------- behavior (module 18)
def test_behavior_events_store_list_idempotent(env):
    start()
    ev = {"signal": "ROUTE_DEVIATION", "score": 0.8, "severity": "HIGH", "journey_id": JID,
          "client_event_id": "b1", "data": {"m": 150}}
    payload = {"events": [ev, {"signal": "RUNNING"}]}
    r = client.post("/api/v1/behavior/events", json=payload)
    assert r.status_code == 201 and r.json()["stored"] == 2
    assert client.post("/api/v1/behavior/events", json={"events": [ev]}).json()["stored"] == 0
    got = client.get(f"/api/v1/behavior/events?journey_id={JID}").json()["events"]
    assert len(got) == 1 and got[0]["signal"] == "ROUTE_DEVIATION"
    as_user(BOB)
    assert client.get("/api/v1/behavior/events").json()["events"] == []


def test_behavior_validation(env):
    assert client.post("/api/v1/behavior/events", json={"events": [{"signal": "bad signal"}]}).status_code == 422
    assert client.post("/api/v1/behavior/events", json={"events": []}).status_code == 422
    too_many = {"events": [{"signal": "RUNNING"}] * 101}
    assert client.post("/api/v1/behavior/events", json=too_many).status_code == 422
    foreign = {"events": [{"signal": "RUNNING", "journey_id": "nope-journey"}]}
    assert client.post("/api/v1/behavior/events", json=foreign).status_code == 404
