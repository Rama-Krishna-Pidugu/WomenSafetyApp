"""Tests for Module 11 Option A: Dedicated Synthetic Benchmark Layer.

Verifies:
1. Aggregation and import of women_safety_india.csv into regional zones.
2. Complete source separation (zero synthetic records in verified tables).
3. FastAPI /risk/simulated-zones endpoint functionality and disclaimers.
4. Backward-compatible /risk/zones behavior with include_simulated.
5. Absolute isolation of real-data scoring, route recommendations, and k-anonymity.
"""
from datetime import datetime, timezone
from pathlib import Path
import pytest
from fastapi.testclient import TestClient

from app.core.security import get_current_firebase_uid
from app.main import app
from app.services import risk_zone_service as risk
from fake_supabase import FakeSupabase
from scripts.import_synthetic_risk_dataset import (
    aggregate_synthetic_records,
    import_to_database,
    APPROXIMATE_REGIONAL_GEOMETRIES,
    SIMULATION_DISCLAIMER,
    SOURCE_ATTRIBUTION,
)

client = TestClient(app)
CSV_PATH = str(Path(__file__).resolve().parent.parent / "data" / "women_safety_india.csv")
BLR_LAT, BLR_LNG = 12.9716, 77.6412
DELHI_LAT, DELHI_LNG = 28.6139, 77.2090


@pytest.fixture
def db(monkeypatch):
    db = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    risk.clear_cache()
    app.dependency_overrides[get_current_firebase_uid] = lambda: "uid-tester"
    yield db
    app.dependency_overrides.clear()
    risk.clear_cache()


def test_import_synthetic_dataset_aggregates():
    """Verify women_safety_india.csv aggregates into 10 regional benchmark zones."""
    zones = aggregate_synthetic_records(CSV_PATH)
    assert len(zones) == 10

    blr_zone = next(z for z in zones if z["region_name"] == "Bengaluru East")
    assert blr_zone["id"] == "sim-bengaluru-east"
    assert blr_zone["is_simulated"] is True
    assert blr_zone["source"] == SOURCE_ATTRIBUTION
    assert blr_zone["boundary_type"] == "APPROXIMATE_BOUNDING_BOX"
    assert blr_zone["is_approximate_boundary"] is True
    assert blr_zone["disclaimer"] == SIMULATION_DISCLAIMER
    assert "approximate" in blr_zone["boundary_limitation_note"].lower()

    # Verify statistical aggregations
    assert blr_zone["total_incidents"] == 476
    assert 2.0 <= blr_zone["avg_severity"] <= 5.0
    assert blr_zone["dominant_crime_type"] == "Harassment"
    assert "Harassment" in blr_zone["crime_breakdown"]
    assert "Police_Report" in blr_zone["source_breakdown"]
    assert blr_zone["mean_population_density"] > 5000
    assert blr_zone["mean_socio_econ_index"] > 20
    assert 0 <= blr_zone["risk_score"] <= 100
    assert blr_zone["risk_level"] in ("LOW", "MEDIUM", "HIGH", "CRITICAL")


def test_source_separation_no_synthetic_in_verified_tables(db):
    """Verify synthetic records NEVER contaminate verified incidents or crowd reports."""
    zones = aggregate_synthetic_records(CSV_PATH)
    count = import_to_database(zones, db_client=db)
    assert count == 10

    # 1. Dedicated table has exactly 10 simulated zones
    assert len(db.tables.get("simulated_risk_zones", [])) == 10

    # 2. Verified tables MUST BE 100% EMPTY
    assert db.tables.get("safety_incidents", []) == []
    assert db.tables.get("crowd_reports", []) == []
    assert db.tables.get("behavior_events", []) == []

    # 3. Every inserted zone must have is_simulated = True
    for row in db.tables["simulated_risk_zones"]:
        assert row["is_simulated"] is True
        assert row["is_approximate_boundary"] is True
        assert row["source"] == SOURCE_ATTRIBUTION


def test_api_get_simulated_zones_endpoint(db):
    """Verify GET /api/v1/risk/simulated-zones returns benchmark zones with attribution and disclaimer."""
    zones = aggregate_synthetic_records(CSV_PATH)
    import_to_database(zones, db_client=db)

    # Query near Bengaluru
    res = client.get(f"/api/v1/risk/simulated-zones?lat={BLR_LAT}&lng={BLR_LNG}&radius_km=30.0")
    assert res.status_code == 200
    data = res.json()

    assert data["is_simulated"] is True
    assert data["disclaimer"] == "SIMULATION DATA — NOT VERIFIED CRIME STATISTICS"
    assert "approximate" in data["boundary_source_limitation"].lower()
    assert data["count"] >= 1

    zone = data["zones"][0]
    assert zone["region_name"] == "Bengaluru East"
    assert zone["is_simulated"] is True
    assert zone["is_approximate_boundary"] is True
    assert zone["boundary_type"] == "APPROXIMATE_BOUNDING_BOX"
    assert any("SIMULATION DATA" in r for r in zone["reasons"])


def test_api_zones_backward_compatibility_and_separation(db):
    """Verify GET /api/v1/risk/zones is backward compatible and keeps cells strictly verified."""
    zones = aggregate_synthetic_records(CSV_PATH)
    import_to_database(zones, db_client=db)

    # 1. Standard call to /zones returns insufficient_data because verified tables are empty
    res_default = client.get(f"/api/v1/risk/zones?lat={BLR_LAT}&lng={BLR_LNG}&radius_km=2.0")
    assert res_default.status_code == 200
    data_default = res_default.json()
    assert data_default["insufficient_data"] is True
    assert data_default["cells"] == []
    assert "simulated_zones" not in data_default

    # 2. Call with include_simulated=true provides simulated_zones in separate key without touching cells
    res_sim = client.get(f"/api/v1/risk/zones?lat={BLR_LAT}&lng={BLR_LNG}&radius_km=5.0&include_simulated=true")
    assert res_sim.status_code == 200
    data_sim = res_sim.json()
    assert data_sim["cells"] == []  # Real verified cells remain empty
    assert len(data_sim.get("simulated_zones", [])) >= 1
    assert data_sim["simulated_zones"][0]["is_simulated"] is True


def test_real_scoring_and_routing_unaffected_by_simulated_data(db):
    """Verify real-world scoring, route evaluation, and predictions ignore simulated benchmark records."""
    zones = aggregate_synthetic_records(CSV_PATH)
    import_to_database(zones, db_client=db)

    # Point score: MUST report insufficient_data
    s = risk.score(BLR_LAT, BLR_LNG)
    assert s["insufficient_data"] is True
    assert s["score"] == 0.0

    # Prediction endpoint: MUST report insufficient_data
    pred = risk.predict(BLR_LAT, BLR_LNG)
    assert pred["insufficient_data"] is True
    assert pred["score"] == 0.0
    assert "insufficient community safety data" in pred["summary"].lower()

    # Route score: MUST report insufficient_data
    route = risk.route_score([(BLR_LAT, BLR_LNG), (BLR_LAT + 0.01, BLR_LNG + 0.01)])
    assert route["insufficient_data"] is True
    assert route["average"] == 0.0
