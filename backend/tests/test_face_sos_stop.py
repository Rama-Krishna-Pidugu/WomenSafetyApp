"""purpose=sos_stop: only the account owner's 'Self' face may stop an SOS (never trusted people)."""
import io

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
ME = [1.0, 0.0]          # the owner's enrolled face
MUM = [0.0, 1.0]         # a trusted person's enrolled face
PROBE = {"v": ME}


def _cos(x, y):
    dot = sum(i * j for i, j in zip(x, y))
    return dot / ((sum(i * i for i in x) ** 0.5) * (sum(j * j for j in y) ** 0.5))


@pytest.fixture
def db(monkeypatch):
    monkeypatch.setattr(fake_supabase, "UUID_PK", set(fake_supabase.UUID_PK) | {"trusted_faces"})
    db = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    monkeypatch.setattr(face_mod, "get_supabase", lambda: db)
    PROBE["v"] = ME
    # pure-python cosine similarity on tiny fake embeddings; no model files needed
    monkeypatch.setattr(face_mod.face_service, "verify", lambda x, y: {"similarity": _cos(x, y)})
    monkeypatch.setattr(face_mod.face_service, "get_embedding", lambda b, **kw: PROBE["v"])
    app.dependency_overrides[get_current_firebase_uid] = lambda: UID
    yield db
    app.dependency_overrides.clear()


def enrol(db, self_emb=ME, mum_emb=MUM):
    rows = []
    if self_emb is not None:
        rows.append({"id": "1", "user_id": UID, "name": "Me", "relationship": "Self", "embedding": self_emb})
    if mum_emb is not None:
        rows.append({"id": "2", "user_id": UID, "name": "Mum", "relationship": "Mother", "embedding": mum_emb})
    db.tables["trusted_faces"] = rows


def verify(purpose=None, as_query=False):
    kw = {}
    url = "/api/v1/face/verify"
    if purpose and as_query:
        url += f"?purpose={purpose}"
    elif purpose:
        kw["data"] = {"purpose": purpose}
    return client.post(url, files={"image": ("a.jpg", io.BytesIO(JPEG), "image/jpeg")}, **kw)


def events(db):
    return [l["event"] for l in db.tables.get("system_logs", [])]


def test_sos_stop_accepts_the_owners_own_face(db):
    enrol(db)
    body = verify("sos_stop").json()
    assert body["verified"] is True and body["match"]["relationship"] == "Self"
    assert body["mismatch_capture_requested"] is False
    assert "FACE_SOS_STOP_VERIFIED" in events(db)


def test_purpose_may_be_a_query_parameter_too(db):
    enrol(db)
    assert verify("sos_stop", as_query=True).json()["purpose"] == "sos_stop"


def test_sos_stop_ignores_trusted_person_faces(db):
    enrol(db)
    PROBE["v"] = MUM  # a trusted person's face is shown
    body = verify("sos_stop").json()
    assert body["verified"] is False and body["match"] is None
    assert body["mismatch_capture_requested"] is True
    # ...whereas the general check still accepts that trusted person (backward compatible)
    general = verify().json()
    assert general["verified"] is True and general["match"]["relationship"] == "Mother"


def test_no_self_face_is_rejected_and_never_falls_back_to_trusted_people(db):
    enrol(db, self_emb=None)
    PROBE["v"] = MUM  # would match the trusted person perfectly
    body = verify("sos_stop").json()
    assert body["verified"] is False
    assert body["mismatch_capture_requested"] is True
    assert "own face" in body["message"].lower()
    assert verify().json()["verified"] is True  # general purpose unchanged


def test_account_with_no_faces_at_all_is_rejected(db):
    body = verify("sos_stop").json()
    assert body["verified"] is False and body["mismatch_capture_requested"] is True


def test_other_accounts_face_is_rejected_and_flags_capture(db):
    enrol(db)
    PROBE["v"] = [0.3, -0.95]  # a stranger: cosine to Self well below the threshold
    body = verify("sos_stop").json()
    assert body["verified"] is False
    assert body["mismatch_capture_requested"] is True
    assert body["similarity"] < body["threshold"]
    assert body["threshold"] > face_mod.MATCH_THRESHOLD


def test_threshold_is_stricter_than_general(db):
    enrol(db, mum_emb=None)
    PROBE["v"] = [0.45, 0.893]  # cosine to Self = 0.45: passes general (0.40), fails sos_stop
    assert verify().json()["verified"] is True
    assert verify("sos_stop").json()["verified"] is False


def test_ambiguous_match_with_a_trusted_face_is_rejected(db):
    enrol(db, mum_emb=[0.98, 0.199])  # a trusted face almost identical to Self
    PROBE["v"] = [1.0, 0.0]
    assert verify("sos_stop").json()["verified"] is False


def test_rejection_is_logged_without_image_and_counts_consecutive(db):
    enrol(db)
    PROBE["v"] = MUM
    counts = [verify("sos_stop").json()["consecutive_rejections"] for _ in range(3)]
    assert counts == [1, 2, 3]
    logs = [l for l in db.tables["system_logs"] if l["event"] == "FACE_SOS_STOP_REJECTED"]
    assert len(logs) == 3
    assert "similarity" in logs[0]["data"] and "image" not in str(logs[0]).lower()
    PROBE["v"] = ME
    assert verify("sos_stop").json()["verified"] is True
    PROBE["v"] = MUM
    assert verify("sos_stop").json()["consecutive_rejections"] == 1  # reset by the success


def test_unknown_purpose_is_a_400(db):
    enrol(db)
    assert verify("whatever").status_code == 400


def test_poor_quality_probe_is_still_rejected_by_the_quality_gate(db, monkeypatch):
    enrol(db)

    def boom(b, **kw):
        raise ValueError("The photo is blurry. Hold the phone steady and try again.")

    monkeypatch.setattr(face_mod.face_service, "get_embedding", boom)
    r = verify("sos_stop")
    assert r.status_code == 400 and "blurry" in r.json()["detail"]


def test_sos_stop_requests_the_strict_one_face_gate(db, monkeypatch):
    enrol(db)
    seen = {}

    def spy(b, **kw):
        seen.update(kw)
        return ME

    monkeypatch.setattr(face_mod.face_service, "get_embedding", spy)
    verify("sos_stop")
    assert seen.get("strict") is True


def test_strict_gate_refuses_a_small_second_face():
    from app.services.face import face_service as svc

    faces = [(200.0, 200.0), (80.0, 80.0)]  # area ratio 0.16: fine normally, refused for sos_stop
    svc.assess_quality(faces, 120.0, 130.0)
    with pytest.raises(svc.FaceQualityError, match="More than one face"):
        svc.assess_quality(faces, 120.0, 130.0, second_face_ratio=svc.STRICT_SECOND_FACE_RATIO)
