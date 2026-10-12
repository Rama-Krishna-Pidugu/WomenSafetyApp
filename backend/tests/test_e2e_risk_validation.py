"""Comprehensive End-to-End Validation for Module 11 (Risk Zone Prediction).
Validates:
1. All 5 risk endpoints registration and HTTP responses.
2. Authentication enforcement (401/403 when unauthenticated).
3. Coordinate and parameter validation (400/422 on invalid inputs).
4. Threshold boundary values (25.0, 50.0, 75.0) and mutual exclusivity.
5. Real data vs. empty data vs. stale data vs. duplicate reports.
6. Data confidence, completeness, and non-guaranteed safety presentation.
"""
from datetime import datetime, timedelta, timezone
import pytest
from fastapi.testclient import TestClient

from app.core.security import get_current_firebase_uid
from app.main import app
from app.services import risk_zone_service as risk
from fake_supabase import FakeSupabase

client = TestClient(app)
LAT, LNG = 12.9716, 77.5946
NOW = datetime(2026, 10, 12, 12, 0, 0, tzinfo=timezone.utc)
NOON = "2026-10-12T12:00:00+00:00"


@pytest.fixture
def test_env(monkeypatch):
    db = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    risk.clear_cache()
    # Mock authentication for valid tests
    app.dependency_overrides[get_current_firebase_uid] = lambda: "uid-valid-test-user"
    yield db
    app.dependency_overrides.clear()
    risk.clear_cache()


# -------------------------------------------------------------------------
# 1 & 2. Authenticated endpoints response & registration
# -------------------------------------------------------------------------
def test_all_five_risk_endpoints_registered_and_respond(test_env):
    """Verify all 5 endpoints are mounted and respond with 200 when authenticated."""
    # 1. /api/v1/risk/predict
    r_pred = client.post("/api/v1/risk/predict", json={"lat": LAT, "lng": LNG, "radius_km": 2.0})
    assert r_pred.status_code == 200, r_pred.text
    assert "score" in r_pred.json()
    assert "category" in r_pred.json()

    # 2. /api/v1/risk/nearby-incidents
    r_inc = client.get(f"/api/v1/risk/nearby-incidents?lat={LAT}&lng={LNG}&radius_km=3.0&limit=10")
    assert r_inc.status_code == 200, r_inc.text
    assert "incidents" in r_inc.json()

    # 3. /api/v1/risk/zones
    r_zones = client.get(f"/api/v1/risk/zones?lat={LAT}&lng={LNG}&radius_km=2.0")
    assert r_zones.status_code == 200, r_zones.text
    assert "cells" in r_zones.json()

    # 4. /api/v1/risk/score
    r_score = client.get(f"/api/v1/risk/score?lat={LAT}&lng={LNG}")
    assert r_score.status_code == 200, r_score.text
    assert "score" in r_score.json()
    assert "level" in r_score.json()

    # 5. /api/v1/risk/route-score
    route_pts = f"{LAT},{LNG};{LAT + 0.005},{LNG + 0.005}"
    r_route = client.get(f"/api/v1/risk/route-score?points={route_pts}")
    assert r_route.status_code == 200, r_route.text
    assert "average" in r_route.json()
    assert "level" in r_route.json()


# -------------------------------------------------------------------------
# Unauthorized requests check
# -------------------------------------------------------------------------
def test_unauthorized_requests_rejected():
    """Without dependency override or Firebase token, all 5 endpoints reject."""
    app.dependency_overrides.clear()

    r1 = client.post("/api/v1/risk/predict", json={"lat": LAT, "lng": LNG})
    assert r1.status_code in (401, 403), f"Expected 401/403 but got {r1.status_code}"

    r2 = client.get(f"/api/v1/risk/nearby-incidents?lat={LAT}&lng={LNG}")
    assert r2.status_code in (401, 403), f"Expected 401/403 but got {r2.status_code}"

    r3 = client.get(f"/api/v1/risk/zones?lat={LAT}&lng={LNG}")
    assert r3.status_code in (401, 403), f"Expected 401/403 but got {r3.status_code}"

    r4 = client.get(f"/api/v1/risk/score?lat={LAT}&lng={LNG}")
    assert r4.status_code in (401, 403), f"Expected 401/403 but got {r4.status_code}"

    r5 = client.get(f"/api/v1/risk/route-score?points={LAT},{LNG};{LAT+0.01},{LNG+0.01}")
    assert r5.status_code in (401, 403), f"Expected 401/403 but got {r5.status_code}"


# -------------------------------------------------------------------------
# Invalid input validation
# -------------------------------------------------------------------------
def test_invalid_coordinates_and_parameters_rejected(test_env):
    """Server-side validation rejects out-of-range coordinates and malformed inputs."""
    # Latitude > 90
    r_lat = client.get(f"/api/v1/risk/zones?lat=95.0&lng={LNG}")
    assert r_lat.status_code == 422

    # Longitude < -180
    r_lng = client.get(f"/api/v1/risk/zones?lat={LAT}&lng=-185.0")
    assert r_lng.status_code == 422

    # Negative radius
    r_rad = client.get(f"/api/v1/risk/zones?lat={LAT}&lng={LNG}&radius_km=-5.0")
    assert r_rad.status_code == 422

    # Radius exceeding MAX_RADIUS_KM (e.g. 100km)
    r_max = client.get(f"/api/v1/risk/zones?lat={LAT}&lng={LNG}&radius_km=100.0")
    assert r_max.status_code == 422

    # Malformed route points
    r_route = client.get("/api/v1/risk/route-score?points=invalid_points_string")
    assert r_route.status_code in (400, 422)

    # Malformed predict payload
    r_pred = client.post("/api/v1/risk/predict", json={"lat": "not_a_number", "lng": LNG})
    assert r_pred.status_code in (400, 422)


# -------------------------------------------------------------------------
# 3. Real database records, empty database, stale data, duplicate spam
# -------------------------------------------------------------------------
def test_empty_database_prediction(test_env):
    """When no reports exist, baseline score is 0 and insufficient_data is True."""
    res = client.post("/api/v1/risk/predict", json={"lat": LAT, "lng": LNG, "radius_km": 2.0})
    assert res.status_code == 200
    data = res.json()
    assert data["score"] == 0.0
    assert data["category"] == "Safe Zone"
    assert data["level"] == "LOW"
    assert data["insufficient_data"] is True
    assert data["confidence"] <= 20  # Very low data completeness
    assert "does not guarantee that the area is safe" in data["explanation"].lower()


def test_verified_reports_receive_higher_weight_than_unverified(test_env):
    """Verified reports should exert higher impact than unverified reports."""
    # Seed 3 verified reports in cell A
    lat_a, lng_a = 12.971, 77.594
    for i in range(3):
        test_env.tables.setdefault("crowd_reports", []).append({
            "id": f"ver-{i}", "user_id": f"u-ver-{i}", "report_type": "harassment",
            "lat": lat_a, "lng": lng_a, "status": "reviewed", "created_at": NOW.isoformat(),
        })

    # Seed 3 unverified (pending) reports in cell B
    lat_b, lng_b = 13.050, 77.650
    for i in range(3):
        test_env.tables["crowd_reports"].append({
            "id": f"unver-{i}", "user_id": f"u-unver-{i}", "report_type": "harassment",
            "lat": lat_b, "lng": lng_b, "status": "pending", "created_at": NOW.isoformat(),
        })

    pred_a = risk.predict(lat_a, lng_a, radius_km=1.0, at=NOON, now=NOW)
    pred_b = risk.predict(lat_b, lng_b, radius_km=1.0, at=NOON, now=NOW)

    assert pred_a["score"] > pred_b["score"], "Verified reports must produce a higher risk score"


def test_stale_reports_decay_over_time(test_env):
    """Reports from 90 days ago should exert much less weight than reports from today."""
    lat_fresh, lng_fresh = 12.971, 77.594
    lat_stale, lng_stale = 13.050, 77.650

    # 3 reports from today
    for i in range(3):
        test_env.tables.setdefault("crowd_reports", []).append({
            "id": f"fresh-{i}", "user_id": f"u-f-{i}", "report_type": "theft",
            "lat": lat_fresh, "lng": lng_fresh, "status": "reviewed", "created_at": NOW.isoformat(),
        })

    # 3 identical reports from 90 days ago
    stale_time = (NOW - timedelta(days=90)).isoformat()
    for i in range(3):
        test_env.tables["crowd_reports"].append({
            "id": f"stale-{i}", "user_id": f"u-s-{i}", "report_type": "theft",
            "lat": lat_stale, "lng": lng_stale, "status": "reviewed", "created_at": stale_time,
        })

    pred_fresh = risk.predict(lat_fresh, lng_fresh, radius_km=1.0, at=NOON, now=NOW)
    pred_stale = risk.predict(lat_stale, lng_stale, radius_km=1.0, at=NOON, now=NOW)

    assert pred_fresh["score"] > pred_stale["score"] * 5, "Fresh reports should have vastly higher weight than 90-day stale reports"


def test_duplicate_user_report_spam_capped(test_env):
    """A single user submitting 40 reports cannot artificially blow up score to Crime Hotspot."""
    lat_spam, lng_spam = 12.971, 77.594
    # 40 reports by the exact same user
    for i in range(40):
        test_env.tables.setdefault("crowd_reports", []).append({
            "id": f"spam-{i}", "user_id": "malicious-spammer", "report_type": "assault",
            "lat": lat_spam, "lng": lng_spam, "status": "reviewed", "created_at": NOW.isoformat(),
        })
    # Add 2 distinct users with minor reports so k-anonymity (>=3 users) is satisfied
    test_env.tables["crowd_reports"].append({
        "id": "legit-1", "user_id": "user-other-1", "report_type": "lighting",
        "lat": lat_spam, "lng": lng_spam, "status": "pending", "created_at": NOW.isoformat(),
    })
    test_env.tables["crowd_reports"].append({
        "id": "legit-2", "user_id": "user-other-2", "report_type": "lighting",
        "lat": lat_spam, "lng": lng_spam, "status": "pending", "created_at": NOW.isoformat(),
    })

    pred = risk.predict(lat_spam, lng_spam, radius_km=1.0, at=NOON, now=NOW)
    # Because user contribution is capped at MAX_USER_CELL_WEIGHT = 8.0,
    # 40 reports from 1 user do not push the area into Crime Hotspot (> 75)
    assert pred["score"] < 75.0, f"Expected score < 75 due to duplicate dampening, got {pred['score']}"


# -------------------------------------------------------------------------
# 4. Exact threshold matching on boundaries (25, 50, 75)
# -------------------------------------------------------------------------
def test_threshold_exact_boundaries():
    """Ensure boundary transitions at 25.0, 50.0, and 75.0 match exactly."""
    # 0 to 24.999 is Safe Zone
    assert risk.category_for(0.0) == "Safe Zone"
    assert risk.category_for(24.999) == "Safe Zone"

    # Exactly 25.0 transitions to Moderate Risk
    assert risk.category_for(25.0) == "Moderate Risk"
    assert risk.category_for(49.999) == "Moderate Risk"

    # Exactly 50.0 transitions to High Risk
    assert risk.category_for(50.0) == "High Risk"
    assert risk.category_for(74.999) == "High Risk"

    # Exactly 75.0 transitions to Crime Hotspot
    assert risk.category_for(75.0) == "Crime Hotspot"
    assert risk.category_for(100.0) == "Crime Hotspot"


# -------------------------------------------------------------------------
# 5. Data confidence, completeness, and non-guaranteed safety presentation
# -------------------------------------------------------------------------
def test_confidence_and_unavailable_data_handling(test_env):
    """Confirm confidence accurately reflects completeness and does not invent weather."""
    pred = risk.predict(LAT, LNG, radius_km=2.0, at=NOON, now=NOW)

    # Weather is not configured; must be marked available: False
    weather = pred["factors"]["weather_conditions"]
    assert weather["available"] is False
    assert "unavailable" in weather["status"].lower()

    # Because weather is unavailable, confidence can never reach 100%
    assert pred["confidence"] <= 85

    # Prediction must contain an honest explanation
    assert "explanation" in pred
    assert len(pred["explanation"]) > 10
