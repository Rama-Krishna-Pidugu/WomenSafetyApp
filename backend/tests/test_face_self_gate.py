
"""Registration and deletion must not require owner-face verification."""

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
OTHER_UID = "uid-other"
JPEG = b"\xff\xd8\xff" + b"0" * 64
EMBEDDING = [1.0, 0.0]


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

    # Registration extracts an embedding without requiring model inference.
    monkeypatch.setattr(
        face_mod.face_service,
        "get_embedding",
        lambda image_bytes, **kwargs: EMBEDDING,
    )

    app.dependency_overrides[get_current_firebase_uid] = lambda: UID

    yield database

    app.dependency_overrides.clear()


def register(name="Mum", relationship="Mother"):
    return client.post(
        "/api/v1/face/register",
        data={
            "name": name,
            "relationship": relationship,
        },
        files={
            "image": (
                "face.jpg",
                io.BytesIO(JPEG),
                "image/jpeg",
            )
        },
    )


def delete_face(face_id):
    return client.delete(f"/api/v1/face/trusted/{face_id}")


def seed_faces(db, rows):
    db.tables["trusted_faces"] = rows


def test_can_register_trusted_face_without_owner_verification(db):
    seed_faces(db, [])

    response = register("Mum", "Mother")

    assert response.status_code == 200, response.text
    assert response.json()["success"] is True

    faces = db.tables["trusted_faces"]
    assert len(faces) == 1
    assert faces[0]["name"] == "Mum"
    assert faces[0]["relationship"] == "Mother"


def test_can_register_multiple_self_relationship_faces(db):
    seed_faces(db, [])

    first = register("Person One", "Self")
    second = register("Person Two", "Self")

    assert first.status_code == 200, first.text
    assert second.status_code == 200, second.text

    faces = db.tables["trusted_faces"]
    assert len(faces) == 2
    assert all(face["relationship"] == "Self" for face in faces)


def test_can_register_another_face_after_self_without_verification(db):
    seed_faces(
        db,
        [
            {
                "id": "1",
                "user_id": UID,
                "name": "Me",
                "relationship": "Self",
                "embedding": EMBEDDING,
            }
        ],
    )

    response = register("Friend", "Friend")

    assert response.status_code == 200, response.text

    faces = db.tables["trusted_faces"]
    assert len(faces) == 2
    assert any(face["name"] == "Friend" for face in faces)


def test_can_delete_trusted_face_without_owner_verification(db):
    seed_faces(
        db,
        [
            {
                "id": "1",
                "user_id": UID,
                "name": "Me",
                "relationship": "Self",
                "embedding": EMBEDDING,
            },
            {
                "id": "2",
                "user_id": UID,
                "name": "Mum",
                "relationship": "Mother",
                "embedding": [0.0, 1.0],
            },
        ],
    )

    response = delete_face("2")

    assert response.status_code == 200, response.text
    assert response.json()["success"] is True

    remaining = db.tables["trusted_faces"]
    assert len(remaining) == 1
    assert remaining[0]["id"] == "1"


def test_cannot_delete_another_users_face(db):
    seed_faces(
        db,
        [
            {
                "id": "other-face",
                "user_id": OTHER_UID,
                "name": "Other User",
                "relationship": "Self",
                "embedding": EMBEDDING,
            }
        ],
    )

    response = delete_face("other-face")

    assert response.status_code == 404

    # The other user's record must remain untouched.
    remaining = db.tables["trusted_faces"]
    assert len(remaining) == 1
    assert remaining[0]["user_id"] == OTHER_UID


def test_cannot_register_with_an_empty_name(db):
    seed_faces(db, [])

    response = register("", "Mother")

    assert response.status_code == 400
    assert db.tables["trusted_faces"] == []


def test_cannot_register_with_an_empty_relationship(db):
    seed_faces(db, [])

    response = register("Mum", "")

    assert response.status_code == 400
    assert db.tables["trusted_faces"] == []
