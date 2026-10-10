"""Module 11 - risk zones: scoring maths, time factors, k-anonymity, validation, caching, honesty."""
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app.core.security import get_current_firebase_uid
from app.main import app
from app.services import risk_zone_service as risk
from fake_supabase import FakeSupabase

client = TestClient(app)
LAT, LNG = 12.9716, 77.5946
NOW = datetime(2026, 10, 7, 12, 0, tzinfo=timezone.utc)  # Wednesday noon
NIGHT = "2026-10-07T23:00:00+00:00"
NOON = "2026-10-07T12:00:00+00:00"


def iso(days_ago=1.0):
    return (NOW - timedelta(days=days_ago)).isoformat()


@pytest.fixture
def db(monkeypatch):
    db = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    risk.clear_cache()
    app.dependency_overrides[get_current_firebase_uid] = lambda: "uid-a"
    yield db
    app.dependency_overrides.clear()
    risk.clear_cache()


def add_reports(db, n, users=None, kind="harassment", days_ago=1.0, lat=LAT, lng=LNG, status="pending"):
    for i in range(n):
        db.tables.setdefault("crowd_reports", []).append({
            "user_id": f"user-{(users or n) and i % (users or n)}", "report_type": kind, "lat": lat, "lng": lng,
            "status": status, "created_at": iso(days_ago),
        })


def zones(**kw):
    return risk.zones(LAT, LNG, kw.pop("radius", 2.0), kw.pop("at", NOON), now=NOW)


def test_empty_tables_report_insufficient_data_never_invented_risk(db):
    out = zones()
    assert out["insufficient_data"] is True and out["cells"] == []
    assert out["message"] == "Not enough community data in this area yet"
    s = risk.score(LAT, LNG, NOON, now=NOW)
    assert s["insufficient_data"] is True and s["level"] == "LOW" and s["score"] == 0


def test_missing_tables_degrade_without_error(monkeypatch):
    def boom():
        raise RuntimeError("relation does not exist")
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", boom)
    risk.clear_cache()
    out = risk.zones(LAT, LNG, 1, NOON, now=NOW)
    assert out["insufficient_data"] and set(out["sources_unavailable"]) == {"incidents", "reports", "behavior"}


def test_k_anonymity_drops_cells_with_fewer_than_three_users(db):
    add_reports(db, 6, users=2)          # lots of reports but only 2 people
    assert zones()["cells"] == []
    assert risk.score(LAT, LNG, NOON, now=NOW)["insufficient_data"] is True
    risk.clear_cache()
    add_reports(db, 1)                    # still... add 3 distinct users worth
    db.tables["crowd_reports"].append({"user_id": "x1", "report_type": "theft", "lat": LAT, "lng": LNG,
                                       "status": "pending", "created_at": iso()})
    assert len(zones()["cells"]) == 1


def test_output_contains_no_user_data(db):
    add_reports(db, 4, users=4)
    out = zones()
    blob = str(out)
    assert "user-" not in blob and "user_id" not in blob
    cell = out["cells"][0]
    assert set(cell) == {"id", "lat", "lng", "bounds", "score", "level", "reasons", "signals"}


def test_score_is_bounded_and_level_follows_score(db):
    add_reports(db, 60, users=20, kind="assault", days_ago=0.1)
    cell = zones(at=NIGHT)["cells"][0]
    assert 0 <= cell["score"] <= 100 and cell["level"] == "CRITICAL"
    assert risk.level_for(0) == "LOW" and risk.level_for(30) == "MEDIUM" and risk.level_for(60) == "HIGH"


def test_night_scores_higher_than_noon_with_reason(db):
    add_reports(db, 4, users=4, kind="theft")
    day = zones(at=NOON)["cells"][0]
    night = zones(at=NIGHT)["cells"][0]
    assert night["score"] > day["score"]
    assert any("Night-time" in r for r in night["reasons"]) and not any("Night-time" in r for r in day["reasons"])


def test_friday_factor():
    tod, dow, notes = risk.time_factors(datetime(2026, 10, 9, 12, tzinfo=timezone.utc))  # Friday
    assert dow == 1.1 and any("Friday" in n for n in notes)
    assert risk.time_factors(datetime(2026, 10, 7, 12, tzinfo=timezone.utc))[1] == 1.0


def test_recency_half_life(db):
    add_reports(db, 4, users=4, kind="theft", days_ago=0)
    fresh = zones()["cells"][0]["score"]
    db.tables["crowd_reports"].clear()
    risk.clear_cache()
    add_reports(db, 4, users=4, kind="theft", days_ago=30)
    old = zones()["cells"][0]["score"]
    # raw halves at 30 days; 1-exp(-x) is concave so old is a bit more than half
    assert old < fresh and abs(old - 100 * (1 - 2.718281828 ** (-(4 * 3 * 0.5) / 10))) < 0.2


def test_category_severity_and_reviewed_boost(db):
    add_reports(db, 4, users=4, kind="unsafe_location")
    low = zones()["cells"][0]["score"]
    db.tables["crowd_reports"].clear(); risk.clear_cache()
    add_reports(db, 4, users=4, kind="assault")
    assert zones()["cells"][0]["score"] > low
    db.tables["crowd_reports"].clear(); risk.clear_cache()
    add_reports(db, 4, users=4, kind="assault", status="reviewed")
    assert zones()["cells"][0]["score"] > 0


def test_incidents_and_behavior_contribute(db):
    for i in range(3):
        db.tables.setdefault("safety_incidents", []).append({
            "id": f"inc{i}", "user_id": f"u{i}", "latitude": LAT, "longitude": LNG, "status": "RESOLVED",
            "danger_score": 80, "started_at": iso(2)})
        db.tables.setdefault("behavior_events", []).append({
            "user_id": f"u{i}", "incident_id": f"inc{i}", "severity": "HIGH", "data": {}, "occurred_at": iso(2)})
    db.tables["behavior_events"].append({"user_id": "u9", "incident_id": "inc0", "severity": "INFO", "data": {}, "occurred_at": iso(2)})
    cell = zones()["cells"][0]
    assert cell["signals"] == {"incidents": 3, "reports": 0, "behavior": 3}
    assert any("SOS incident" in r for r in cell["reasons"])


def test_cancelled_incidents_ignored(db):
    for i in range(3):
        db.tables.setdefault("safety_incidents", []).append({
            "id": f"c{i}", "user_id": f"u{i}", "latitude": LAT, "longitude": LNG, "status": "CANCELLED",
            "danger_score": 0, "started_at": iso(1)})
    assert zones()["insufficient_data"] is True


def test_point_score_and_route_score(db):
    add_reports(db, 5, users=5, kind="assault", lat=LAT, lng=LNG)
    s = risk.score(LAT, LNG, NIGHT, now=NOW)
    assert s["insufficient_data"] is False and s["score"] > 0 and s["reasons"]
    far = risk.score(LAT + 0.05, LNG, NIGHT, now=NOW)
    assert far["insufficient_data"] and far["score"] == 0
    route = risk.route_score([(LAT - 0.001, LNG), (LAT + 0.001, LNG)], NIGHT, now=NOW)
    assert route["max"] >= route["average"] > 0 and route["coverage"] > 0 and route["hotspots"]
    none = risk.route_score([(LAT + 0.1, LNG), (LAT + 0.11, LNG)], NIGHT, now=NOW)
    assert none["insufficient_data"] and none["coverage"] == 0


def test_cache_avoids_second_query(db, monkeypatch):
    add_reports(db, 4, users=4)
    calls = []
    real = risk.load_signals
    monkeypatch.setattr(risk, "load_signals", lambda *a, **k: calls.append(1) or real(*a, **k))
    zones(); zones(at=NIGHT)
    assert len(calls) == 1
    risk.clear_cache()
    zones()
    assert len(calls) == 2


def test_cell_cap(db, monkeypatch):
    monkeypatch.setattr(risk, "MAX_CELLS", 3)
    for k in range(6):
        add_reports(db, 3, users=3, lat=LAT + k * 0.003)
    out = zones()
    assert out["count"] == 3 and out["truncated"] is True


# ---------- HTTP ----------
def test_http_validation(db):
    g = lambda path: client.get("/api/v1/risk" + path)
    assert g("/zones?lat=12.9&lng=77.5&radius_km=11").status_code == 422
    assert g("/zones?lat=12.9&lng=77.5&radius_km=0").status_code == 422
    assert g("/zones?lat=95&lng=77.5").status_code == 422
    assert g("/zones?lat=12.9&lng=77.5&at=garbage").status_code == 400
    assert g("/zones?lat=12.9&lng=77.5&at=2020-01-01T00:00:00Z").status_code == 400
    assert g("/score?lat=12.9").status_code == 422
    assert g("/route-score?points=1,2").status_code == 400
    assert g("/route-score?points=a,b;c,d").status_code == 400
    many = ";".join(f"12.{i:03d},77.5" for i in range(101))
    assert g(f"/route-score?points={many}").status_code == 400
    assert g("/route-score?points=12.9,77.5;40.0,77.5").status_code == 400  # span too large


def test_http_happy_path_and_auth(db):
    add_reports(db, 4, users=4, kind="stalking", days_ago=0.0)
    now = datetime.now(timezone.utc)
    for r in db.tables["crowd_reports"]:
        r["created_at"] = now.isoformat()
    r = client.get(f"/api/v1/risk/zones?lat={LAT}&lng={LNG}&radius_km=1")
    assert r.status_code == 200 and r.json()["cells"] and r.json()["k_anonymity"] == 3
    r = client.get(f"/api/v1/risk/score?lat={LAT}&lng={LNG}")
    assert r.status_code == 200 and r.json()["reasons"]
    r = client.get(f"/api/v1/risk/route-score?points={LAT},{LNG};{LAT + 0.001},{LNG}")
    assert r.status_code == 200 and "average" in r.json()
    app.dependency_overrides.clear()
    assert client.get(f"/api/v1/risk/score?lat={LAT}&lng={LNG}").status_code in (401, 403)


def test_risk_requests_are_audited():
    from app.services.system_log import MODULE_RISK, PATH_MODULES
    from app.middleware.logging import AUDITED_READ_MODULES
    assert PATH_MODULES["risk"] == MODULE_RISK == 11 and "risk" in AUDITED_READ_MODULES
