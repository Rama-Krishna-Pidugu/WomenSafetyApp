"""Privacy model: per-user activity log, time-boxed photo-only admin window, owner delete, data minimisation."""
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core.config import settings
from app.core.security import AdminSession, create_app_session_token, get_admin_session, get_current_firebase_uid
from app.main import app
from app.services import admin_access
from app.services import journey_service as js
from app.api.v1.evidence.router import storage_dep
from fake_supabase import FakeSupabase

client = TestClient(app)
ADMIN, ALICE, BOB = "uid-admin", "uid-alice", "uid-bob"
JID = "journey-alice-0001"
INC = "inc-1"


class FakeStorage:
    bucket = "b"
    expires_in = 900

    def __init__(self):
        self.deleted = []
        self.presign_ttls = []

    def presign_get(self, key, expires_in=None):
        self.presign_ttls.append(expires_in)
        return f"https://b.s3/{key}?get=1"

    def delete_object(self, key):
        self.deleted.append(key)


@pytest.fixture
def env(monkeypatch):
    db = FakeSupabase()
    storage = FakeStorage()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    monkeypatch.setattr(settings, "ADMIN_UIDS", ADMIN)
    monkeypatch.setattr(js, "notify_circle", lambda *a, **k: 1)
    monkeypatch.setattr(admin_access, "alert_admins", lambda **k: 0)
    monkeypatch.setattr("app.services.base_url.settings.PUBLIC_BASE_URL", "https://api.example.com")
    monkeypatch.setattr("app.api.v1.admin.router.get_evidence_storage", lambda: storage, raising=False)
    monkeypatch.setattr("app.services.evidence.s3_service.get_evidence_storage", lambda: storage)
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    app.dependency_overrides[storage_dep] = lambda: storage
    yield db, storage
    app.dependency_overrides.clear()


def as_user(uid):
    app.dependency_overrides[get_current_firebase_uid] = lambda: uid
    app.dependency_overrides[get_admin_session] = lambda: AdminSession(uid, 2**31)


def seed_photos(db, kinds=("photo", "photo", "video", "audio")):
    db.tables["incident_evidence"] = [
        {"id": f"00000000-0000-0000-0000-00000000000{i}", "user_id": ALICE, "incident_id": INC, "kind": k,
         "status": "uploaded", "object_key": f"evidence/{ALICE}/{INC}/{i}", "content_type": "x", "size_bytes": 1,
         "sha256": "a" * 64, "created_at": f"2030-01-01T00:00:0{i}+00:00"}
        for i, k in enumerate(kinds)
    ]


def start_journey():
    r = client.post("/api/v1/journeys", json={
        "id": JID, "destination": {"name": "Home", "lat": 12.97, "lng": 77.59},
        "origin": {"lat": 12.9, "lng": 77.5},
        "route": [[12.9, 77.5], [12.95, 77.55], [12.97, 77.59]], "planned_eta_at": "2030-01-01T10:00:00Z",
    })
    assert r.status_code == 201


def escalate(stage=3):
    return client.post(f"/api/v1/journeys/{JID}/escalate",
                       json={"stage": stage, "reason": "moving away", "incident_id": INC})


# ---------- the AI/monitor opens a photo-only window ----------

def test_only_stage3_opens_window_and_returns_it(env):
    db, _ = env
    start_journey()
    assert escalate(2).json()["photo_window"] is None
    assert db.tables.get("admin_access_grants", []) == []
    r = escalate(3).json()
    assert r["photo_window"]["incident_id"] == INC
    grant = db.tables["admin_access_grants"][0]
    assert grant["scope"] == "photos" and grant["user_id"] == ALICE
    opened = datetime.fromisoformat(grant["created_at"])
    assert datetime.fromisoformat(grant["expires_at"]) - opened == timedelta(minutes=15)


def test_admin_has_no_photo_access_without_window(env):
    db, _ = env
    seed_photos(db)
    as_user(ADMIN)
    assert client.get(f"/api/v1/admin/incidents/{INC}/photos").status_code == 403
    assert any(l["event"] == "ADMIN_PHOTO_DENIED" for l in db.tables["system_logs"])


def test_admin_sees_photos_only_during_window_and_view_is_logged_to_user(env):
    db, _ = env
    seed_photos(db)
    start_journey()
    escalate(3)
    as_user(ADMIN)
    r = client.get(f"/api/v1/admin/incidents/{INC}/photos")
    assert r.status_code == 200
    photos = r.json()["photos"]
    assert len(photos) == 2  # the video and the audio are never exposed
    assert all("?get=1" in p["url"] for p in photos)
    # the view is recorded against the user, so it shows up in THEIR log
    view = [l for l in db.tables["system_logs"] if l["event"] == "ADMIN_PHOTO_VIEWED"][0]
    assert view["user_id"] == ALICE and view["actor"] == ADMIN


def test_window_expires_by_itself(env):
    db, _ = env
    seed_photos(db)
    past = datetime.now(timezone.utc) - timedelta(minutes=16)
    admin_access.open_photo_window(incident_id=INC, user_id=ALICE, reason="test", now=past)
    as_user(ADMIN)
    assert client.get(f"/api/v1/admin/incidents/{INC}/photos").status_code == 403


def test_non_admin_cannot_use_admin_photos(env):
    db, _ = env
    seed_photos(db)
    admin_access.open_photo_window(incident_id=INC, user_id=ALICE, reason="test")
    as_user(ALICE)
    assert client.get(f"/api/v1/admin/incidents/{INC}/photos").status_code == 403  # caller is ALICE


# ---------- the user stays in control ----------

def test_user_can_revoke_admin_access(env):
    db, _ = env
    seed_photos(db)
    admin_access.open_photo_window(incident_id=INC, user_id=ALICE, reason="test")
    assert len(client.get("/api/v1/me/privacy").json()["admin_access"]) == 1
    assert client.post(f"/api/v1/me/privacy/revoke/{INC}").status_code == 200
    assert client.get("/api/v1/me/privacy").json()["admin_access"] == []
    as_user(ADMIN)
    assert client.get(f"/api/v1/admin/incidents/{INC}/photos").status_code == 403


def test_user_delete_removes_object_row_and_closes_window(env):
    db, storage = env
    seed_photos(db)
    admin_access.open_photo_window(incident_id=INC, user_id=ALICE, reason="test")
    eid = db.tables["incident_evidence"][0]["id"]
    assert client.delete(f"/api/v1/evidence/{eid}").status_code == 200
    assert storage.deleted == [f"evidence/{ALICE}/{INC}/0"]
    assert all(r["id"] != eid for r in db.tables["incident_evidence"])
    assert admin_access.find_open_grant(INC) is None
    assert any(l["event"] == "EVIDENCE_DELETED_BY_USER" and l["user_id"] == ALICE for l in db.tables["system_logs"])


def test_user_cannot_delete_someone_elses_evidence(env):
    db, storage = env
    seed_photos(db)
    as_user(BOB)
    eid = db.tables["incident_evidence"][0]["id"]
    assert client.delete(f"/api/v1/evidence/{eid}").status_code == 404
    assert storage.deleted == []


def test_delete_all_for_incident(env):
    db, storage = env
    seed_photos(db)
    r = client.delete(f"/api/v1/evidence?incident_id={INC}")
    assert r.json()["deleted"] == 4 and len(storage.deleted) == 4
    assert db.tables["incident_evidence"] == []


# ---------- activity log (user view) ----------

def test_activity_shows_only_own_rows_and_hides_admin_identity_and_ip(env):
    db, _ = env
    seed_photos(db)
    admin_access.open_photo_window(incident_id=INC, user_id=ALICE, reason="Journey escalated to SOS")
    as_user(ADMIN)
    client.get(f"/api/v1/admin/incidents/{INC}/photos")
    db.tables["system_logs"].append({"id": "x", "module": 3, "event": "API_POST", "user_id": BOB, "actor": BOB,
                                     "level": "INFO", "data": {"route": "/incidents"}, "created_at": "2030-01-01"})
    as_user(ALICE)
    rows = client.get("/api/v1/me/activity").json()["activity"]
    assert rows and all("ip" not in r and "actor" not in r for r in rows)
    titles = " | ".join(r["title"] for r in rows)
    assert "viewed a photo" in titles and "can view your photos" in titles
    assert {r["by"] for r in rows if "viewed a photo" in r["title"]} == {"safety_team"}
    assert ADMIN not in str(rows) and BOB not in str(rows)


def test_every_mutating_call_is_logged_per_module(env, monkeypatch):
    db, _ = env
    app.dependency_overrides.clear()  # use the real token path so the audit middleware sees the caller
    monkeypatch.setattr(settings, "APP_SESSION_SECRET", "test-secret")
    token = create_app_session_token(ALICE)
    h = {"Authorization": f"Bearer {token}"}
    client.get("/api/v1/me/privacy", headers=h)
    client.post("/api/v1/me/privacy/revoke/nope", headers=h)
    rows = [l for l in db.tables["system_logs"] if l["user_id"] == ALICE]
    events = {(l["module"], l["event"]) for l in rows}
    assert (24, "API_GET") in events and (24, "API_POST") in events
    assert all(l["data"]["route"].startswith("/me/") for l in rows)


# ---------- data minimisation for admins ----------

def test_admin_user_list_masks_phone_and_hides_medical(env):
    db, _ = env
    db.tables["users"] = [{"id": "u1", "firebase_uid": ALICE, "full_name": "Asha K", "phone": "+919876543210",
                           "blood_group": "O+", "is_active": True}]
    as_user(ADMIN)
    u = client.get("/api/v1/admin/users").json()["users"][0]
    assert u["phone"] == "••••10" and u["blood_group"] is None


def test_admin_incident_location_is_coarse_unless_live(env):
    db, _ = env
    db.tables["safety_incidents"] = [
        {"id": "live", "user_id": ALICE, "status": "ACTIVE", "latitude": 12.971599, "longitude": 77.594566,
         "destination_name": "Home", "created_at": "2030-01-01"},
        {"id": "done", "user_id": ALICE, "status": "RESOLVED", "latitude": 12.971599, "longitude": 77.594566,
         "destination_name": "Home", "created_at": "2030-01-02"},
    ]
    as_user(ADMIN)
    by_id = {i["id"]: i for i in client.get("/api/v1/admin/incidents").json()["incidents"]}
    assert by_id["live"]["lat"] == 12.971599 and by_id["live"]["address"] == "Home"
    assert by_id["done"]["lat"] == 12.97 and by_id["done"]["lng"] == 77.59 and by_id["done"]["address"] is None


# ---------- web admin console shell ----------

def test_admin_console_is_served_with_strict_csp_and_sentry_dsn(monkeypatch):
    monkeypatch.setattr(settings, "ADMIN_WEB_SENTRY_DSN", "https://k@o1.ingest.us.sentry.io/1")
    r = client.get("/admin-console")
    assert r.status_code == 200 and "https://k@o1.ingest.us.sentry.io/1" in r.text
    csp = r.headers["content-security-policy"]
    assert "default-src 'none'" in csp and "frame-ancestors 'none'" in csp and "'unsafe-inline'" not in csp
    assert "__SENTRY_DSN__" not in r.text
    assert client.get("/admin-console/admin.js").headers["content-type"].startswith("application/javascript")
    assert client.get("/admin-console/admin.css").status_code == 200


def test_admin_console_without_dsn_leaves_sentry_off(monkeypatch):
    monkeypatch.setattr(settings, "ADMIN_WEB_SENTRY_DSN", None)
    assert 'name="sentry-dsn" content=""' in client.get("/admin-console").text


def test_admin_console_js_never_writes_html_from_data():
    js = (Path(__file__).resolve().parent.parent / "app" / "static" / "admin.js").read_text(encoding="utf-8")
    assert "innerHTML" not in js and "document.write" not in js and "eval(" not in js


# ---------- review fixes: C1, I1, I2 ----------

def _bob_owns_incident():
    from app.repositories.incident_repository import IncidentRepository
    from app.schemas.incident import IncidentCreate

    IncidentRepository().create_incident(BOB, IncidentCreate(clientIncidentId=INC))


def test_escalate_with_another_users_incident_id_is_refused_and_opens_no_window(env):
    db, _ = env
    _bob_owns_incident()
    start_journey()
    r = escalate(3)
    assert r.status_code == 403
    assert db.tables.get("admin_access_grants", []) == []


def test_end_journey_with_another_users_incident_id_is_refused(env):
    _bob_owns_incident()
    start_journey()
    r = client.post(f"/api/v1/journeys/{JID}/end", json={"status": "SOS", "incident_id": INC})
    assert r.status_code == 403


def test_escalate_with_new_incident_id_creates_it_for_the_caller(env):
    db, _ = env
    start_journey()
    assert escalate(3).status_code == 200
    assert [i["user_id"] for i in db.tables["safety_incidents"] if i["id"] == INC] == [ALICE]


def test_admin_photos_never_include_another_users_evidence(env):
    db, _ = env
    seed_photos(db)  # owned by ALICE
    admin_access.open_photo_window(incident_id=INC, user_id=BOB, reason="test")
    as_user(ADMIN)
    r = client.get(f"/api/v1/admin/incidents/{INC}/photos")
    assert r.status_code == 200 and r.json()["photos"] == []


def test_delete_incident_evidence_cannot_close_another_users_window(env):
    db, _ = env
    admin_access.open_photo_window(incident_id=INC, user_id=BOB, reason="test")
    assert client.delete(f"/api/v1/evidence?incident_id={INC}").status_code == 200  # caller is ALICE
    assert admin_access.find_open_grant(INC) is not None
    assert not [l for l in db.tables.get("system_logs", []) if l["event"] == "ADMIN_PHOTO_WINDOW_CLOSED"]


def test_admin_photo_urls_expire_with_the_window_and_within_two_minutes(env):
    db, storage = env
    seed_photos(db)
    admin_access.open_photo_window(incident_id=INC, user_id=ALICE, reason="test")
    as_user(ADMIN)
    assert client.get(f"/api/v1/admin/incidents/{INC}/photos").status_code == 200
    assert storage.presign_ttls and all(1 <= t <= 120 for t in storage.presign_ttls)
    storage.presign_ttls.clear()
    db.tables["admin_access_grants"][0]["expires_at"] = (datetime.now(timezone.utc) + timedelta(seconds=30)).isoformat()
    assert client.get(f"/api/v1/admin/incidents/{INC}/photos").status_code == 200
    assert all(1 <= t <= 30 for t in storage.presign_ttls)


def test_suspending_a_user_is_logged_against_that_user(env):
    db, _ = env
    db.tables["users"] = [{"id": "row-1", "firebase_uid": BOB, "is_active": True}]
    as_user(ADMIN)
    r = client.patch("/api/v1/admin/users/row-1", json={"status": "suspended", "reason": "abuse report"})
    assert r.status_code == 200
    row = [l for l in db.tables["system_logs"] if l["event"] == "ADMIN_USER_STATUS_CHANGED"][0]
    assert row["user_id"] == BOB
