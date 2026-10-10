"""Module 19 completion: user summary / paginated GPS trail / acknowledgement, and the redacted admin view."""
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.api.v1.admin.router import require_admin
from app.core.config import settings
from app.core.security import AdminSession, get_admin_session, get_current_firebase_uid
from app.main import app
from app.services.timeline_categories import categorize
from fake_supabase import FakeSupabase

client = TestClient(app)
ADMIN, ALICE, BOB = "uid-admin", "uid-alice", "uid-bob"
INC = "inc-complete"


@pytest.fixture
def db(monkeypatch):
    fake = FakeSupabase()
    for mod in ("incident_repository", "user_repository", "emergency_contact_repository"):
        monkeypatch.setattr(f"app.repositories.{mod}.get_supabase", lambda: fake, raising=False)
    monkeypatch.setattr(settings, "ADMIN_UIDS", ADMIN)
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    yield fake
    app.dependency_overrides.clear()


def as_user(uid):
    app.dependency_overrides[get_current_firebase_uid] = lambda: uid


def as_admin():
    app.dependency_overrides[require_admin] = lambda: ADMIN
    app.dependency_overrides[get_admin_session] = lambda: AdminSession(ADMIN, 2**31)


def ev(event_type, **kw):
    return client.post(f"/api/v1/incidents/{INC}/timeline", json={"eventType": event_type, **kw})


def seed(lat=12.971599, lon=77.594566):
    client.post("/api/v1/incidents", json={"clientIncidentId": INC, "latitude": lat, "longitude": lon,
                                           "destinationName": "Secret Place", "notes": "private note"})
    ev("SOS_ACTIVATED", clientEventId="a")
    ev("CALL_INITIATED", clientEventId="b", metadata={"phone": "+919876543210"}, title="Called Mom 9876543210")
    ev("SMS_SENT", clientEventId="c", metadata={"numbers": ["+919876543210"], "body": "help me at X"})
    ev("CONTACTS_NOTIFIED", clientEventId="d")
    ev("AUDIO_RECORDING_STARTED", clientEventId="e")
    ev("AUDIO_RECORDING_STOPPED", clientEventId="f")
    ev("AUDIO_UPLOADED", clientEventId="g", metadata={"object_key": "evidence/uid-alice/x", "kind": "audio"})
    ev("PHOTO_CAPTURED", clientEventId="h", metadata={"object_key": "evidence/uid-alice/p"})
    for i in range(5):
        client.post(f"/api/v1/incidents/{INC}/locations",
                    json={"latitude": 12.97 + i / 1000, "longitude": 77.59, "timestamp": f"2030-01-01T00:00:0{i}Z"})


def test_category_mapping_is_single_source():
    assert categorize("SOS_ACTIVATED") == "sos"
    assert categorize("CALL_INITIATED") == "call" and categorize("EMERGENCY_CALL_INITIATED") == "call"
    assert categorize("SMS_SENT") == "message" and categorize("CONTACTS_NOTIFIED") == "message"
    assert categorize("AUDIO_UPLOADED") == categorize("PHOTO_CAPTURED") == "recording"
    assert categorize("LIVE_SHARING_STARTED") == "location"
    assert categorize("INCIDENT_RESOLVED") == categorize("TEAM_DISPATCHED") == "response"
    assert categorize("JOURNEY_GPS_LOST") == "journey"
    assert categorize("SOMETHING_NEW", "JOURNEY") == "journey" and categorize("SOMETHING_NEW") == "other"


def test_summary_counts_and_response_status(db):
    seed()
    s = client.get(f"/api/v1/incidents/{INC}/summary").json()
    assert s["counts"]["calls"] == 1 and s["counts"]["messages"] == 2
    assert s["counts"]["recordings"] == {"audio": 1, "video": 0, "photo": 1}
    assert s["counts"]["gps_points"] == 5 or s["gps"]["points"] >= 5
    assert s["categories"]["CALL_INITIATED"] == "call" and s["categories"]["INCIDENT_CREATED"] == "sos"
    assert s["response_status"] == "contacts_notified"
    assert s["sos_time"] and s["first_event_at"] and s["last_event_at"] and s["duration_seconds"] >= 0
    r = client.patch(f"/api/v1/incidents/{INC}/status", json={"status": "RESOLVED"})
    assert r.status_code == 200
    s = client.get(f"/api/v1/incidents/{INC}/summary").json()
    assert s["response_status"] == "resolved" and s["status"] == "RESOLVED"
    types = [e["eventType"] for e in client.get(f"/api/v1/incidents/{INC}/timeline").json()]
    assert "INCIDENT_RESOLVED" in types  # status changes are timeline events


def test_locations_paginated_and_sos_fix_is_in_trail(db):
    seed()
    allp = client.get(f"/api/v1/incidents/{INC}/locations").json()
    assert len(allp) >= 6  # the SOS activation fix + 5 breadcrumbs
    page = client.get(f"/api/v1/incidents/{INC}/locations?limit=2&offset=1").json()
    assert page == allp[1:3]
    newest = client.get(f"/api/v1/incidents/{INC}/locations?limit=1&newest_first=true").json()
    assert newest[0] == allp[-1]
    assert client.get(f"/api/v1/incidents/{INC}/locations?limit=0").status_code == 422


def test_sos_sync_location_feeds_gps_history(db):
    client.post("/api/v1/incidents", json={"clientIncidentId": "i2"})
    client.post("/api/v1/incidents/i2/timeline", json={
        "eventType": "SOS_TRIGGERED", "metadata": {"location": {"lat": 10.5, "lon": 76.2}}})
    pts = client.get("/api/v1/incidents/i2/locations").json()
    assert [(p["latitude"], p["longitude"]) for p in pts] == [(10.5, 76.2)]


def test_owner_only(db):
    seed()
    as_user(BOB)
    assert client.get(f"/api/v1/incidents/{INC}/summary").status_code == 403
    assert client.get(f"/api/v1/incidents/{INC}/locations").status_code == 403
    as_user(ALICE)
    assert client.get("/api/v1/incidents/nope/summary").status_code == 404
    assert client.get("/api/v1/incidents/nope/locations").status_code == 404


def test_contact_acknowledgement_sets_response_status(db):
    seed()
    db.tables["users"] = [
        {"id": "u-alice", "firebase_uid": ALICE, "phone": "+911111111111"},
        {"id": "u-bob", "firebase_uid": BOB, "phone": "+91 98765 43210"},
    ]
    db.tables["emergency_contacts"] = [
        {"id": "c1", "user_id": "u-alice", "name": "Bob", "phone": "9876543210", "is_active": True,
         "notification_enabled": True, "priority": 1},
    ]
    as_user("uid-stranger")
    assert client.post(f"/api/v1/incidents/{INC}/acknowledge").status_code == 403
    as_user(BOB)
    assert client.post(f"/api/v1/incidents/{INC}/acknowledge").status_code == 201
    assert client.post(f"/api/v1/incidents/{INC}/acknowledge").status_code == 201  # idempotent
    as_user(ALICE)
    events = client.get(f"/api/v1/incidents/{INC}/timeline").json()
    assert [e["eventType"] for e in events].count("EMERGENCY_CONTACT_ACKNOWLEDGED") == 1
    assert client.get(f"/api/v1/incidents/{INC}/summary").json()["response_status"] == "contact_acknowledged"


# ---------------------------------------------------------------- admin

def test_admin_timeline_is_redacted_and_logged_to_user(db):
    seed()
    client.patch(f"/api/v1/incidents/{INC}/status", json={"status": "RESOLVED"})  # not live -> coarse
    as_admin()
    r = client.get(f"/api/v1/admin/incidents/{INC}/timeline")
    assert r.status_code == 200
    body = r.json()
    text = r.text
    for secret in ("9876543210", "help me at X", "object_key", "evidence/uid-alice", "Secret Place",
                   "private note", "Called Mom", "12.971599", "77.594566", "metadata", "description"):
        assert secret not in text, secret
    assert body["live"] is False and body["gps"]["precision"] == "coarse"
    assert all(len(str(p["lat"]).split(".")[-1]) <= 2 for p in body["gps"]["trail"])
    assert body["recordings"] == {"audio": 1, "video": 0, "photo": 1}
    assert body["counts"]["calls"] == 1 and body["response_status"] == "resolved"
    assert {"event_type", "category", "title", "severity", "at"} <= set(body["events"][0])
    view = [l for l in db.tables["system_logs"] if l["event"] == "ADMIN_TIMELINE_VIEWED"]
    assert view and view[0]["user_id"] == ALICE and view[0]["actor"] == ADMIN
    assert view[0]["data"]["incident_id"] == INC


def test_admin_timeline_exact_coordinates_only_while_live(db):
    seed()
    as_admin()
    body = client.get(f"/api/v1/admin/incidents/{INC}/timeline").json()
    assert body["live"] is True and body["gps"]["precision"] == "exact"
    assert any(abs(p["lat"] - 12.971) < 1e-9 for p in body["gps"]["trail"])


def test_admin_timeline_404_and_non_admin_denied(db):
    as_admin()
    assert client.get("/api/v1/admin/incidents/missing/timeline").status_code == 404
    app.dependency_overrides.clear()
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    assert client.get(f"/api/v1/admin/incidents/{INC}/timeline").status_code in (401, 403)


def test_admin_team_response_updates_status_and_is_logged(db):
    seed()
    as_admin()
    assert client.post(f"/api/v1/admin/incidents/{INC}/response", json={"status": "DISPATCHED"}).status_code == 201
    assert client.post(f"/api/v1/admin/incidents/{INC}/response", json={"status": "BOGUS"}).status_code == 422
    body = client.get(f"/api/v1/admin/incidents/{INC}/timeline").json()
    assert body["response_status"] == "team_dispatched"
    assert any(l["event"] == "ADMIN_INCIDENT_RESPONSE" and l["user_id"] == ALICE for l in db.tables["system_logs"])
    as_user(ALICE)
    assert client.get(f"/api/v1/incidents/{INC}/summary").json()["response_status"] == "team_dispatched"


def test_admin_timeline_js_never_writes_html_from_data():
    js = (Path(__file__).resolve().parent.parent / "app" / "static" / "admin-timeline.js").read_text(encoding="utf-8")
    assert "innerHTML" not in js and "outerHTML" not in js and "insertAdjacentHTML" not in js
    assert "document.write" not in js and "eval(" not in js and "new Function" not in js
    assert "AegisAdminTimeline" in js


def test_admin_timeline_assets_served_with_csp():
    for name, ctype in (("admin-timeline.js", "application/javascript"), ("admin-timeline.css", "text/css")):
        r = client.get(f"/admin-console/{name}")
        assert r.status_code == 200 and r.headers["content-type"].startswith(ctype)
        assert "'unsafe-inline'" not in r.headers["content-security-policy"]
