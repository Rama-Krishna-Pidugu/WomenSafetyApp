"""Modules 5 + 18: /ai/analyze rule-based threat scoring (auth, weights, caps, HIGH+ recording)."""
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app.core.security import get_current_firebase_uid
from app.main import app
from app.services import threat_service as ts
from fake_supabase import FakeSupabase

client = TestClient(app)
ALICE, BOB = "uid-alice", "uid-bob"
JID = "journey-ai-1"
HERE = (12.97, 77.59)


@pytest.fixture
def db(monkeypatch):
    fake = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: fake)
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    yield fake
    app.dependency_overrides.clear()


def analyze(**body):
    body.setdefault("local_hour", 14)
    return client.post("/api/v1/ai/analyze", json=body)


def seed_journey(db, route=None, eta=None, status="ACTIVE", user=ALICE):
    db.tables.setdefault("journeys", []).append({
        "id": JID, "user_id": user, "status": status,
        "route": route or [[12.97, 77.58], [12.97, 77.60]],
        "planned_eta_at": eta or (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat(),
    })


def codes(res):
    return {r["code"] for r in res.json()["reasons"]}


def test_requires_auth():
    app.dependency_overrides.clear()
    assert client.post("/api/v1/ai/analyze", json={}).status_code in (401, 403)


def test_quiet_daytime_is_low(db):
    r = analyze(latitude=HERE[0], longitude=HERE[1])
    assert r.status_code == 200
    j = r.json()
    assert j["threat_level"] == "LOW" and j["score"] == 0 and j["reasons"] == []
    assert j["recommendation"]["action"] == "none" and j["recommendation"]["auto_sos"] is False
    assert "rule-based" in j["method"]


def test_behavior_score_weighted_and_named(db):
    r = analyze(behavior={"score": 40, "signals": ["SUDDEN_STOP", "RUNNING"]})
    j = r.json()
    assert j["score"] == 20 and j["threat_level"] == "LOW"
    assert j["reasons"][0]["code"] == "BEHAVIOR" and "sudden stop" in j["reasons"][0]["label"]


def test_night_adds_points(db):
    assert codes(analyze(local_hour=23)) == {"NIGHT"}
    assert codes(analyze(local_hour=21)) == {"EVENING"}


def test_context_alone_cannot_reach_high(db):
    now = datetime.now(timezone.utc).isoformat()
    db.tables["crime_hotspots"] = [{"lat": HERE[0], "lng": HERE[1], "risk_level": "high"}]
    db.tables["crowd_reports"] = [{"lat": HERE[0], "lng": HERE[1], "created_at": now} for _ in range(4)]
    r = analyze(latitude=HERE[0], longitude=HERE[1], local_hour=23)
    j = r.json()
    assert {"HOTSPOT", "CROWD_REPORTS", "NIGHT"} <= codes(r)
    assert sum(x["points"] for x in j["reasons"] if x["code"] in ("HOTSPOT", "CROWD_REPORTS")) <= 25
    assert j["threat_level"] == "MEDIUM" and j["recommendation"]["action"] == "check_in"
    assert not db.tables.get("behavior_events")


def test_missing_tables_are_no_signal(db, monkeypatch):
    real = ts.get_client

    class Boom:
        def table(self, name):
            if name in ("crime_hotspots", "crowd_reports", "safety_incidents"):
                raise RuntimeError("relation does not exist")
            return real().table(name)

    monkeypatch.setattr(ts, "get_client", lambda: Boom())
    r = analyze(latitude=HERE[0], longitude=HERE[1])
    assert r.status_code == 200 and r.json()["threat_level"] == "LOW"


def test_high_records_event_and_log_never_auto_sos(db):
    seed_journey(db)
    r = analyze(behavior={"score": 80, "signals": ["POSSIBLE_FALL"]}, local_hour=23,
                latitude=12.99, longitude=77.59, journey_id=JID, client_event_id="c-1")
    j = r.json()
    assert j["threat_level"] in ("HIGH", "CRITICAL") and {"BEHAVIOR", "ROUTE_DEVIATION", "NIGHT"} <= codes(r)
    assert j["recommendation"] == {**j["recommendation"], "action": "prompt_sos_countdown", "auto_sos": False,
                                   "requires_user_confirmation": True}
    ev = db.tables["behavior_events"]
    assert len(ev) == 1 and ev[0]["signal"] == "AI_THREAT_ASSESSMENT" and ev[0]["journey_id"] == JID
    assert any(l["event"].startswith("AI_THREAT_") for l in db.tables["system_logs"])
    analyze(behavior={"score": 80}, local_hour=23, latitude=12.99, longitude=77.59, journey_id=JID, client_event_id="c-1")
    assert len(db.tables["behavior_events"]) == 1  # replay is idempotent


def test_journey_of_other_user_ignored(db):
    seed_journey(db, user=BOB)
    r = analyze(latitude=12.99, longitude=77.59, journey_id=JID)
    assert "ROUTE_DEVIATION" not in codes(r)


def test_overdue_journey(db):
    seed_journey(db, eta=(datetime.now(timezone.utc) - timedelta(minutes=30)).isoformat())
    assert "OVERDUE" in codes(analyze(journey_id=JID, latitude=12.97, longitude=77.59))


def test_client_reported_deviation_without_journey(db):
    r = analyze(route_deviation_m=350)
    assert [x["points"] for x in r.json()["reasons"] if x["code"] == "ROUTE_DEVIATION"] == [12]


def test_persistent_signals(db):
    now = datetime.now(timezone.utc).isoformat()
    db.tables["behavior_events"] = [
        {"id": str(i), "user_id": ALICE, "signal": "SUDDEN_STOP", "severity": "MEDIUM", "occurred_at": now}
        for i in range(3)
    ]
    assert "PERSISTENT_SIGNALS" in codes(analyze())


def test_distance_to_route():
    d = ts.distance_to_route_m(12.97, 77.59, [[12.97, 77.58], [12.97, 77.60]])
    assert d is not None and d < 1
    d = ts.distance_to_route_m(12.98, 77.59, [[12.97, 77.58], [12.97, 77.60]])
    assert 1050 < d < 1150
    assert ts.distance_to_route_m(1, 1, []) is None


def test_validation(db):
    assert analyze(behavior={"score": 150}).status_code == 422
    assert analyze(latitude=200).status_code == 422
