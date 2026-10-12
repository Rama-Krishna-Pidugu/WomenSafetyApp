"""Module 16 - Face recognition: quality gates, verify rate limit, logging, privacy, legacy Self enrolment."""
import io
import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.api.v1.face import router as face_mod
from app.core.security import get_current_firebase_uid
from app.main import app
from app.services.face import face_service as svc
import fake_supabase
from fake_supabase import FakeSupabase

client = TestClient(app)
UID = "uid-owner"
JPEG = b"\xff\xd8\xff" + b"SECRET-IMAGE-BYTES" * 8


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


def register(rel, name="Person"):
    return client.post("/api/v1/face/register", data={"name": name, "relationship": rel},
                       files={"image": ("a.jpg", io.BytesIO(JPEG), "image/jpeg")})


def verify():
    return client.post("/api/v1/face/verify", files={"image": ("a.jpg", io.BytesIO(JPEG), "image/jpeg")})


def events(db):
    return [l["event"] for l in db.tables.get("system_logs", [])]


# ---- quality gates (pure decision function) ----

def ok(**kw):
    args = dict(face_sizes=[(200.0, 220.0)], sharpness=120.0, brightness=130.0)
    args.update(kw)
    svc.assess_quality(**args)


def test_good_photo_passes():
    ok()


@pytest.mark.parametrize("kw,fragment", [
    (dict(face_sizes=[]), "No face detected"),
    (dict(face_sizes=[(200.0, 200.0), (180.0, 180.0)]), "More than one face"),
    (dict(face_sizes=[(60.0, 90.0)]), "too small"),
    (dict(brightness=20.0), "too dark"),
    (dict(brightness=240.0), "too bright"),
    (dict(sharpness=5.0), "blurry"),
])
def test_bad_photos_get_clear_messages(kw, fragment):
    with pytest.raises(svc.FaceQualityError, match=fragment):
        ok(**kw)


def test_a_small_background_face_does_not_block_the_main_face():
    ok(face_sizes=[(220.0, 240.0), (50.0, 55.0)])


def test_quality_error_is_a_400_with_the_message_and_counts_as_a_failure(db, monkeypatch):
    def boom(b):
        raise svc.FaceQualityError("The photo is blurry. Hold the phone steady and try again.")
    monkeypatch.setattr(face_mod.face_service, "get_embedding", boom)
    r = verify()
    assert r.status_code == 400 and "blurry" in r.json()["detail"]
    assert events(db) == ["FACE_VERIFY_REJECTED_QUALITY"]
    assert register("Self").status_code == 400
    assert "FACE_REGISTER_REJECTED" in events(db)
    assert not db.tables.get("trusted_faces")


# ---- verify rate limit ----

def test_eleventh_failed_verification_in_five_minutes_is_locked_out(db, monkeypatch):
    db.tables["trusted_faces"] = [{"id": "1", "user_id": UID, "name": "Me", "relationship": "Self", "embedding": [0.0, 1.0]}]
    monkeypatch.setattr(face_mod.face_service, "verify", lambda a, b: {"similarity": 0.1})
    for _ in range(10):
        assert verify().json()["verified"] is False
    r = verify()
    assert r.status_code == 429
    assert "Too many failed face checks" in r.json()["detail"]
    assert int(r.headers["Retry-After"]) > 0
    assert "FACE_VERIFY_LOCKED" in events(db)


def test_successful_checks_never_lock_the_owner_out(db):
    db.tables["trusted_faces"] = [{"id": "1", "user_id": UID, "name": "Me", "relationship": "Self", "embedding": [1.0, 0.0]}]
    for _ in range(15):
        assert verify().json()["verified"] is True


def test_failures_older_than_the_window_expire(db, monkeypatch):
    db.tables["trusted_faces"] = [{"id": "1", "user_id": UID, "name": "Me", "relationship": "Self", "embedding": [0.0, 1.0]}]
    monkeypatch.setattr(face_mod.face_service, "verify", lambda a, b: {"similarity": 0.1})
    for _ in range(10):
        verify()
    for l in db.tables["system_logs"]:
        l["created_at"] = (datetime.now(timezone.utc) - timedelta(minutes=6)).isoformat()
    assert verify().status_code == 200


def test_lockout_is_per_user(db, monkeypatch):
    db.tables["trusted_faces"] = [{"id": "1", "user_id": UID, "name": "Me", "relationship": "Self", "embedding": [0.0, 1.0]}]
    monkeypatch.setattr(face_mod.face_service, "verify", lambda a, b: {"similarity": 0.1})
    for _ in range(10):
        verify()
    assert verify().status_code == 429
    app.dependency_overrides[get_current_firebase_uid] = lambda: "someone-else"
    assert verify().status_code == 200


# ---- spec flows ----

def test_cancel_accepts_any_trusted_face_and_returns_who_matched(db):
    db.tables["trusted_faces"] = [
        {"id": "1", "user_id": UID, "name": "Me", "relationship": "Self", "embedding": [0.0, 1.0]},
        {"id": "2", "user_id": UID, "name": "Mum", "relationship": "Mother", "embedding": [1.0, 0.0]},
    ]
    face_mod.face_service.verify = lambda a, b: {"similarity": 0.9 if b == [1.0, 0.0] else 0.1}
    body = verify().json()
    assert body["verified"] is True and body["match"]["name"] == "Mum" and "embedding" not in body["match"]


def test_multiple_faces_can_be_registered_and_listed_without_embeddings(db):
    assert register("Self", "Me").status_code == 200
    assert verify().json()["verified"] is True
    assert register("Mother", "Mum").status_code == 200
    assert register("Sister", "Sis").status_code == 200
    faces = client.get("/api/v1/face/trusted").json()["faces"]
    assert [f["name"] for f in faces] == ["Me", "Mum", "Sis"]
    assert all("embedding" not in f for f in faces)


def test_delete_removes_the_row_and_cannot_touch_another_users_face(db):
    db.tables["trusted_faces"] = [
        {"id": "1", "user_id": UID, "name": "Mum", "relationship": "Mother", "embedding": [1.0, 0.0]},
        {"id": "2", "user_id": "other", "name": "X", "relationship": "Mother", "embedding": [1.0, 0.0]},
    ]
    assert client.delete("/api/v1/face/trusted/2").status_code == 404
    assert client.delete("/api/v1/face/trusted/1").status_code == 200
    assert [f["id"] for f in db.tables["trusted_faces"]] == ["2"]


def test_legacy_account_without_self_can_enrol_self_with_no_verification(db):
    db.tables["trusted_faces"] = [{"id": "1", "user_id": UID, "name": "Mum", "relationship": "Mother", "embedding": [1.0, 0.0]}]
    assert register("Self", "Me").status_code == 200
    assert register("Self", "Me again").status_code == 403
    assert register("Aunt").status_code == 403  # now that Self exists, adding needs verification


# ---- system_logs (module 22) ----

def test_every_outcome_is_logged_without_biometric_or_personal_data(db):
    assert register("Self", "Alice Secret").status_code == 200
    verify()
    assert register("Mother", "Bob Secret").status_code == 200
    face_id = db.tables["trusted_faces"][-1]["id"]
    assert client.delete(f"/api/v1/face/trusted/{face_id}").status_code == 200
    assert register("Self", "Dup").status_code == 403
    ev = events(db)
    for expected in ("FACE_REGISTERED", "FACE_VERIFY_MATCH", "FACE_DELETED", "FACE_REGISTER_REFUSED"):
        assert expected in ev
    blob = json.dumps(db.tables["system_logs"], default=str)
    assert all(l["module"] == 22 for l in db.tables["system_logs"])
    for secret in ("Alice", "Bob", "SECRET-IMAGE", "embedding", "1.0, 0.0"):
        assert secret not in blob


def test_no_match_is_logged(db, monkeypatch):
    db.tables["trusted_faces"] = [{"id": "1", "user_id": UID, "name": "Me", "relationship": "Self", "embedding": [0.0, 1.0]}]
    monkeypatch.setattr(face_mod.face_service, "verify", lambda a, b: {"similarity": 0.1})
    assert verify().json()["verified"] is False
    assert events(db) == ["FACE_VERIFY_NO_MATCH"]


# ---- privacy: image bytes are never persisted ----

def test_uploaded_bytes_never_reach_the_database(db):
    register("Self")
    verify()
    dump = json.dumps({k: v for k, v in db.tables.items()}, default=str)
    assert "SECRET-IMAGE-BYTES" not in dump and "SECRET" not in dump


def test_face_code_has_no_path_that_persists_or_logs_images():
    root = Path(__file__).resolve().parents[1] / "app"
    sources = {
        "router": (root / "api/v1/face/router.py").read_text(encoding="utf-8"),
        "service": (root / "services/face/face_service.py").read_text(encoding="utf-8"),
    }
    forbidden = [r"\bopen\(", r"imwrite", r"\.write\(", r"write_bytes", r"NamedTemporaryFile", r"mkstemp", r"boto3",
                 r"\.upload\w*\(", r"storage", r"put_object", r"logger\.", r"logging\.", r"print\(.*(image|bytes)"]
    for name, src in sources.items():
        code = "\n".join(l for l in src.splitlines() if not l.strip().startswith("#"))
        for pat in forbidden:
            assert not re.search(pat, code), f"{name}: forbidden pattern {pat}"
    # log helper only ever takes explicit scalar data, never the image / embedding
    assert "image_bytes" not in re.findall(r"_log\([^)]*\)", sources["router"], flags=re.S).__str__()
    assert "embedding" not in " ".join(re.findall(r"_log\([^)]*\)", sources["router"], flags=re.S))
