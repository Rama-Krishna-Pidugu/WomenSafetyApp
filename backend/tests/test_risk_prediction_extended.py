"""Extended unit & integration tests for Module 11 (Risk Zone Prediction)."""
from datetime import datetime, timedelta, timezone
import pytest
from fastapi.testclient import TestClient

from app.core.security import get_current_firebase_uid
from app.main import app
from app.services import risk_zone_service as risk
from fake_supabase import FakeSupabase

client = TestClient(app)
LAT, LNG = 12.9716, 77.5946
NOW = datetime(2026, 10, 7, 12, 0, tzinfo=timezone.utc)
NIGHT = "2026-10-07T23:00:00+00:00"
NOON = "2026-10-07T12:00:00+00:00"


@pytest.fixture
def db(monkeypatch):
    db = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    risk.clear_cache()
    app.dependency_overrides[get_current_firebase_uid] = lambda: "uid-test-user"
    yield db
    app.dependency_overrides.clear()
    risk.clear_cache()


def test_four_mutually_exclusive_categories():
    assert risk.category_for(0.0) == "Safe Zone"
    assert risk.category_for(15.5) == "Safe Zone"
    assert risk.category_for(24.9) == "Safe Zone"
    assert risk.category_for(25.0) == "Moderate Risk"
    assert risk.category_for(49.9) == "Moderate Risk"
    assert risk.category_for(50.0) == "High Risk"
    assert risk.category_for(74.9) == "High Risk"
    assert risk.category_for(75.0) == "Crime Hotspot"
    assert risk.category_for(100.0) == "Crime Hotspot"


def test_predict_comprehensive_payload(db):
    # Add reports from 4 distinct users
    for i in range(4):
        db.tables.setdefault("crowd_reports", []).append({
            "id": f"rep-{i}",
            "user_id": f"user-{i}",
            "report_type": "harassment",
            "description": "Harassment reported near corner",
            "lat": LAT,
            "lng": LNG,
            "status": "reviewed",
            "created_at": (NOW - timedelta(days=2)).isoformat(),
        })

    pred = risk.predict(LAT, LNG, radius_km=2.0, at=NOON, now=NOW)
    assert pred["lat"] == LAT
    assert pred["lng"] == LNG
    assert 0 <= pred["score"] <= 100
    assert pred["category"] in ("Safe Zone", "Moderate Risk", "High Risk", "Crime Hotspot")
    assert pred["level"] in ("LOW", "MEDIUM", "HIGH", "CRITICAL")
    assert pred["confidence"] > 0
    assert pred["insufficient_data"] is False
    assert "summary" in pred
    assert "factors" in pred
    assert "historical_crime" in pred["factors"]
    assert "community_reports" in pred["factors"]
    assert "time_of_day" in pred["factors"]
    assert "street_lighting" in pred["factors"]
    assert "weather_conditions" in pred["factors"]
    assert pred["factors"]["weather_conditions"]["available"] is False
    assert "data_freshness" in pred


def test_duplicate_reports_from_same_user_are_dampened(db):
    # One user spams 20 reports in the same cell
    for i in range(20):
        db.tables.setdefault("crowd_reports", []).append({
            "id": f"spam-{i}",
            "user_id": "spammer-1",
            "report_type": "assault",
            "lat": LAT,
            "lng": LNG,
            "status": "pending",
            "created_at": NOW.isoformat(),
        })
    # Add 2 other users to satisfy k-anonymity (total 3 users)
    db.tables["crowd_reports"].append({
        "id": "legit-1", "user_id": "user-a", "report_type": "unsafe_location",
        "lat": LAT, "lng": LNG, "status": "pending", "created_at": NOW.isoformat(),
    })
    db.tables["crowd_reports"].append({
        "id": "legit-2", "user_id": "user-b", "report_type": "unsafe_location",
        "lat": LAT, "lng": LNG, "status": "pending", "created_at": NOW.isoformat(),
    })

    pred = risk.predict(LAT, LNG, radius_km=1.0, at=NOON, now=NOW)
    # The score should NOT saturate to 100 because the spammer's repeat reports were dampened
    assert pred["score"] < 80


def test_nearby_incidents_anonymization(db):
    db.tables.setdefault("crowd_reports", []).append({
        "id": "inc-secret-1",
        "user_id": "sensitive-user-uid-secret",
        "report_type": "unsafe_location",
        "description": "Broken street lamps and pitch black alleyway",
        "lat": LAT + 0.001,
        "lng": LNG + 0.001,
        "status": "reviewed",
        "created_at": NOW.isoformat(),
    })

    incidents = risk.nearby_incidents(LAT, LNG, radius_km=2.0)
    assert len(incidents) == 1
    item = incidents[0]
    assert item["id"] == "inc-secret-1"
    assert item["report_type"] == "unsafe_location"
    assert "user_id" not in item
    assert "sensitive-user" not in str(item)
    # Coordinates rounded to 3 decimals (~110m accuracy) for privacy
    assert item["approx_lat"] == round(LAT + 0.001, 3)
    assert item["approx_lng"] == round(LNG + 0.001, 3)
    assert item["distance_km"] >= 0


def test_http_predict_and_nearby_endpoints(db):
    # Seed a couple of reports
    for i in range(3):
        db.tables.setdefault("crowd_reports", []).append({
            "id": f"rep-{i}", "user_id": f"user-{i}", "report_type": "theft",
            "description": "Bag snatching reported", "lat": LAT, "lng": LNG,
            "status": "pending", "created_at": NOW.isoformat(),
        })

    # Test POST /api/v1/risk/predict
    res_pred = client.post("/api/v1/risk/predict", json={"lat": LAT, "lng": LNG, "radius_km": 2.0})
    assert res_pred.status_code == 200, res_pred.text
    pred_data = res_pred.json()
    assert "category" in pred_data
    assert "confidence" in pred_data
    assert "factors" in pred_data

    # Test GET /api/v1/risk/nearby-incidents
    res_inc = client.get(f"/api/v1/risk/nearby-incidents?lat={LAT}&lng={LNG}&radius_km=3.0")
    assert res_inc.status_code == 200, res_inc.text
    inc_data = res_inc.json()
    assert "incidents" in inc_data
    assert inc_data["count"] == 3
    assert all("user_id" not in inc for inc in inc_data["incidents"])
