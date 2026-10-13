
"""Any enrolled trusted face may stop an SOS."""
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
ME = [1.0, 0.0]
MUM = [0.0, 1.0]
PROBE = {"v": ME}


def _cos(x, y):
    dot = sum(i * j for i, j in zip(x, y))
    norm_x = sum(i * i for i in x) ** 0.5
    norm_y = sum(j * j for j in y) ** 0.5

    if norm_x == 0 or norm_y == 0:
        return 0.0

    return dot / (norm_x * norm_y)


@pytest.fixture
def db(monkeypatch):
    monkeypatch.setattr(
        fake_supabase,
        "UUID_PK",
        set(fake_supabase.UUID_PK) | {"trusted_faces"},
    )

    database = FakeSupabase()

    monkeypatch.setattr(
        "app.repositories.incident_repository.get_supabase",
        lambda: database,
    )
    monkeypatch.setattr(
        face_mod,
        "get_supabase",
        lambda: database,
    )

    PROBE["v"] = ME

    # Use fake embeddings so model files are not needed for these tests.
    monkeypatch.setattr(
        face_mod.face_service,
        "verify",
        lambda x, y: {"similarity": _cos(x, y)},
    )
    monkeypatch.setattr(
        face_mod.face_service,
        "get_embedding",
        lambda b, **kw: PROBE["v"],
    )

    app.dependency_overrides[get_current_firebase_uid] = lambda: UID

    yield database

    app.dependency_overrides.clear()


def enrol(db, self_emb=ME, mum_emb=MUM):
    rows = []

    if self_emb is not None:
        rows.append(
            {
                "id": "1",
                "user_id": UID,
                "name": "Me",
                "relationship": "Self",
                "embedding": self_emb,
            }
        )

    if mum_emb is not None:
        rows.append(
            {
                "id": "2",
                "user_id": UID,
                "name": "Mum",
                "relationship": "Mother",
                "embedding": mum_emb,
            }
        )

    db.tables["trusted_faces"] = rows


def verify(purpose=None, as_query=False):
    kwargs = {}
    url = "/api/v1/face/verify"

    if purpose and as_query:
        url += f"?purpose={purpose}"
    elif purpose:
        kwargs["data"] = {"purpose": purpose}

    return client.post(
        url,
        files={
            "image": (
                "a.jpg",
                io.BytesIO(JPEG),
                "image/jpeg",
            )
        },
        **kwargs,
    )


def events(db):
    return [
        entry["event"]
        for entry in db.tables.get("system_logs", [])
    ]


def test_sos_stop_accepts_the_owners_own_face(db):
    enrol(db)

    body = verify("sos_stop").json()

    assert body["verified"] is True
    assert body["match"]["relationship"] == "Self"
    assert body["mismatch_capture_requested"] is False
    assert "FACE_SOS_STOP_VERIFIED" in events(db)


def test_sos_stop_accepts_a_trusted_person_face(db):
    enrol(db)
    PROBE["v"] = MUM

    body = verify("sos_stop").json()

    assert body["verified"] is True
    assert body["match"]["relationship"] == "Mother"
    assert body["match"]["name"] == "Mum"
    assert body["mismatch_capture_requested"] is False
    assert "FACE_SOS_STOP_VERIFIED" in events(db)


def test_purpose_may_be_a_query_parameter_too(db):
    enrol(db)

    response = verify("sos_stop", as_query=True)

    assert response.status_code == 200
    assert response.json()["purpose"] == "sos_stop"


def test_sos_stop_accepts_trusted_person_without_self_face(db):
    enrol(db, self_emb=None)
    PROBE["v"] = MUM

    body = verify("sos_stop").json()

    assert body["verified"] is True
    assert body["match"]["relationship"] == "Mother"
    assert body["mismatch_capture_requested"] is False


def test_account_with_no_faces_at_all_is_rejected(db):
    enrol(db, self_emb=None, mum_emb=None)

    body = verify("sos_stop").json()

    assert body["verified"] is False
    assert body["match"] is None
    assert body["mismatch_capture_requested"] is True


def test_unmatched_face_is_rejected_and_requests_capture(db):
    enrol(db)
    PROBE["v"] = [0.3, -0.95]

    body = verify("sos_stop").json()

    assert body["verified"] is False
    assert body["match"] is None
    assert body["mismatch_capture_requested"] is True
    assert body["similarity"] < body["threshold"]
    assert body["threshold"] == face_mod.MATCH_THRESHOLD


def test_sos_stop_uses_the_general_matching_threshold(db):
    enrol(db, mum_emb=None)

    # Similarity is approximately 0.45: above the shared 0.40 threshold.
    PROBE["v"] = [0.45, (1 - 0.45**2) ** 0.5]

    general = verify().json()
    sos_stop = verify("sos_stop").json()

    assert general["verified"] is True
    assert sos_stop["verified"] is True
    assert sos_stop["threshold"] == general["threshold"]


def test_best_matching_trusted_face_is_returned(db):
    enrol(db, mum_emb=[0.98, 0.199])
    PROBE["v"] = ME

    body = verify("sos_stop").json()

    assert body["verified"] is True
    assert body["match"] is not None
    assert body["match"]["relationship"] == "Self"


def test_rejection_is_logged_without_image_and_counts_consecutive(db):
    enrol(db)
    PROBE["v"] = [0.3, -0.95]

    counts = [
        verify("sos_stop").json()["consecutive_rejections"]
        for _ in range(3)
    ]

    assert counts == [1, 2, 3]

    logs = [
        entry
        for entry in db.tables["system_logs"]
        if entry["event"] == "FACE_SOS_STOP_REJECTED"
    ]

    assert len(logs) == 3
    assert "similarity" in logs[0]["data"]
    assert "image" not in str(logs[0]).lower()

    # A successful verification resets the rejection count.
    PROBE["v"] = ME
    assert verify("sos_stop").json()["verified"] is True

    PROBE["v"] = [0.3, -0.95]
    assert (
        verify("sos_stop").json()["consecutive_rejections"]
        == 1
    )


def test_unknown_purpose_is_a_400(db):
    enrol(db)

    response = verify("whatever")

    assert response.status_code == 400


def test_poor_quality_probe_is_still_rejected(db, monkeypatch):
    enrol(db)

    def fail_embedding(image_bytes, **kwargs):
        raise ValueError(
            "The photo is blurry. Hold the phone steady and try again."
        )

    monkeypatch.setattr(
        face_mod.face_service,
        "get_embedding",
        fail_embedding,
    )

    response = verify("sos_stop")

    assert response.status_code == 400
    assert "blurry" in response.json()["detail"]


def test_sos_stop_does_not_request_strict_mode(db, monkeypatch):
    enrol(db)
    seen = {}

    def spy(image_bytes, **kwargs):
        seen.update(kwargs)
        return ME

    monkeypatch.setattr(
        face_mod.face_service,
        "get_embedding",
        spy,
    )

    verify("sos_stop")

    assert seen.get("strict") is not True
