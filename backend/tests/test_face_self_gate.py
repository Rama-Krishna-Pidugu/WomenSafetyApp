"""'Self' is reserved for the enrolment face; adding/removing faces needs a recent own-face verification."""
import io
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app.api.v1.face import router as face_mod
from app.core.security import get_current_firebase_uid
from app.main import app
import fake_supabase
from fake_supabase import FakeSupabase

client = TestClient(app)
UID = "uid-owner"
JPEG = b"\xff\xd8\xff" + b"0" * 64


@pytest.fixture
def db(monkeypatch):
    monkeypatch.setattr(fake_supabase, "UUID_PK", set(fake_supabase.UUID_PK) | {"trusted_faces"})
    db = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    monkeypatch.setattr(face_mod, "get_supabase", lambda: db)
    monkeypatch.setattr(face_mod.face_service, "get_embedding", lambda b: [1.0, 0.0])
    monkeypatch.setattr(face_mod.face_service, "verify", lambda a, b: {"similarity": 0.9})
    app.dependency_overrides[get_current_firebase_uid] = lambda: UID
    yield db
    app.dependency_overrides.clear()


def register(rel, name="P"):
    return client.post("/api/v1/face/register", data={"name": name, "relationship": rel},
                       files={"image": ("a.jpg", io.BytesIO(JPEG), "image/jpeg")})


def verify():
    return client.post("/api/v1/face/verify", files={"image": ("a.jpg", io.BytesIO(JPEG), "image/jpeg")})


def test_first_face_may_be_self_but_a_second_self_is_refused(db):
    assert register("Self").status_code == 200
    for variant in ("Self", " self ", "SELF"):
        assert register(variant).status_code == 403
    assert len(db.tables["trusted_faces"]) == 1


def test_legacy_account_with_faces_but_no_self_may_enrol_self_once_without_verification(db):
    assert register("Mother").status_code == 200
    assert register("self").status_code == 200
    assert register("Self").status_code == 403


def test_adding_a_person_needs_recent_self_verification(db):
    assert register("Self").status_code == 200
    r = register("Mother")
    assert r.status_code == 403
    assert verify().json()["verified"] is True
    assert any(l["event"] == "FACE_SELF_VERIFIED" and l["user_id"] == UID for l in db.tables["system_logs"])
    assert register("Mother").status_code == 200


def test_old_self_verification_does_not_count(db):
    assert register("Self").status_code == 200
    verify()
    for l in db.tables["system_logs"]:
        if l["event"] == "FACE_SELF_VERIFIED":
            l["created_at"] = (datetime.now(timezone.utc) - timedelta(minutes=6)).isoformat()
    assert register("Mother").status_code == 403


def test_trusted_person_match_does_not_count_as_self_verification(db):
    db.tables["trusted_faces"] = [{"id": "1", "user_id": UID, "name": "Me", "relationship": "Self", "embedding": [0.0, 1.0]},
                                  {"id": "2", "user_id": UID, "name": "Mum", "relationship": "Mother", "embedding": [1.0, 0.0]}]
    sims = iter([0.1, 0.9])
    face_mod.face_service.verify = lambda a, b: {"similarity": next(sims)}
    assert verify().json()["match"]["relationship"] == "Mother"
    assert not any(l["event"] == "FACE_SELF_VERIFIED" for l in db.tables.get("system_logs", []))
    assert register("Aunt").status_code == 403


def test_removing_a_face_needs_recent_self_verification(db):
    db.tables["trusted_faces"] = [{"id": "1", "user_id": UID, "name": "Me", "relationship": "Self", "embedding": [1.0, 0.0]},
                                  {"id": "2", "user_id": UID, "name": "Mum", "relationship": "Mother", "embedding": [1.0, 0.0]}]
    assert client.delete("/api/v1/face/trusted/2").status_code == 403
    assert verify().json()["verified"] is True
    assert client.delete("/api/v1/face/trusted/2").status_code == 200
