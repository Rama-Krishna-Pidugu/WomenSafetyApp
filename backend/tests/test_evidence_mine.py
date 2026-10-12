"""Recordings API: GET /evidence/mine, DELETE /evidence/{id}, intruder_face kind, face tagging."""
import hashlib

import pytest
from fastapi.testclient import TestClient

import importlib
ev_router = importlib.import_module("app.api.v1.evidence.router")
from app.api.v1.evidence.router import storage_dep
from app.core.security import get_current_firebase_uid
from app.main import app
from fake_supabase import FakeSupabase

client = TestClient(app)
ALICE, BOB = "uid-alice", "uid-bob"


class FakeStorage:
    bucket = "b"
    expires_in = 900

    def __init__(self):
        self.deleted = []
        self.ttls = []
        self.fail_delete = False
        self.blob = b"not-an-image"
        self.objects = {}

    def presign_put(self, key, ct, sha):
        return {"url": f"https://b.s3/{key}?put=1", "headers": {}}

    def head_object(self, key):
        return {"size_bytes": self.objects[key], "content_type": None}

    def presign_get(self, key, expires_in=None):
        self.ttls.append(expires_in)
        return f"https://b.s3/{key}?get=1"

    def delete_object(self, key):
        if self.fail_delete:
            raise RuntimeError("boom")
        self.deleted.append(key)

    def read_object(self, key, max_bytes):
        return self.blob


def row(i, uid, status="uploaded", incident="inc-1", kind="photo"):
    return {"id": f"00000000-0000-0000-0000-00000000000{i}", "user_id": uid, "incident_id": incident,
            "kind": kind, "status": status, "object_key": f"evidence/{uid}/{incident}/{i}",
            "content_type": "image/jpeg", "size_bytes": 1, "sha256": "a" * 64,
            "created_at": f"2030-01-01T00:00:0{i}+00:00"}


@pytest.fixture
def env(monkeypatch):
    fake = FakeSupabase()
    storage = FakeStorage()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: fake)
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    app.dependency_overrides[storage_dep] = lambda: storage
    fake.tables["incident_evidence"] = [
        row(1, ALICE), row(2, ALICE, incident="inc-2", kind="intruder_face"), row(3, BOB),
        row(4, ALICE, status="pending"),
    ]
    yield fake, storage
    app.dependency_overrides.clear()


def test_mine_only_own_uploaded_newest_first_with_3h_urls(env):
    _, storage = env
    data = client.get("/api/v1/evidence/mine").json()["items"]
    assert [r["id"][-1] for r in data] == ["2", "1"]
    for r in data:
        assert r["url"].endswith("?get=1") and r["expires_in"] == 10800 and r["expires_at"]
        assert r["faces_detected"] is None and r["duration_sec"] is None
    assert set(storage.ttls) == {10800}


def test_mine_filters_and_limit(env):
    assert [r["kind"] for r in client.get("/api/v1/evidence/mine?kind=intruder_face").json()["items"]] == ["intruder_face"]
    assert [r["id"][-1] for r in client.get("/api/v1/evidence/mine?incident_id=inc-1").json()["items"]] == ["1"]
    assert len(client.get("/api/v1/evidence/mine?limit=1").json()["items"]) == 1
    assert client.get("/api/v1/evidence/mine?limit=201").status_code == 422


def test_delete_removes_row_and_object(env):
    fake, storage = env
    res = client.delete("/api/v1/evidence/00000000-0000-0000-0000-000000000001")
    assert res.status_code == 200 and res.json()["deleted"] is True
    assert storage.deleted == [f"evidence/{ALICE}/inc-1/1"]
    assert all(not r["id"].endswith("1") for r in fake.tables["incident_evidence"])


def test_delete_non_owner_404(env):
    fake, storage = env
    assert client.delete("/api/v1/evidence/00000000-0000-0000-0000-000000000003").status_code == 404
    assert storage.deleted == [] and len(fake.tables["incident_evidence"]) == 4


def test_delete_s3_failure_keeps_row(env):
    fake, storage = env
    storage.fail_delete = True
    assert client.delete("/api/v1/evidence/00000000-0000-0000-0000-000000000001").status_code == 502
    assert len(fake.tables["incident_evidence"]) == 4


def _complete(storage, kind="intruder_face", content_type="image/jpeg"):
    assert client.post("/api/v1/incidents", json={"clientIncidentId": "inc-9"}).status_code == 201
    sha = hashlib.sha256(b"x").hexdigest()
    res = client.post("/api/v1/evidence/presign", json={
        "incident_id": "inc-9", "kind": kind, "content_type": content_type,
        "file_name": "f.jpg", "size_bytes": 5, "sha256": sha})
    assert res.status_code == 201
    d = res.json()
    storage.objects[d["object_key"]] = 5
    return client.post(f"/api/v1/evidence/{d['evidence_id']}/complete", json={"size_bytes": 5})


def test_intruder_face_accepted_and_tagged(env, monkeypatch):
    _, storage = env
    monkeypatch.setattr(ev_router, "count_faces", lambda data: 2)
    res = _complete(storage)
    assert res.status_code == 200 and res.json()["faces_detected"] == 2


def test_intruder_face_rejects_video_content_type(env):
    client.post("/api/v1/incidents", json={"clientIncidentId": "inc-9"})
    res = client.post("/api/v1/evidence/presign", json={
        "incident_id": "inc-9", "kind": "intruder_face", "content_type": "video/mp4",
        "file_name": "f", "size_bytes": 5, "sha256": "a" * 64})
    assert res.status_code == 400


def test_tagging_failure_does_not_break_confirm(env, monkeypatch):
    _, storage = env

    def boom(data):
        raise RuntimeError("cv2 exploded")

    monkeypatch.setattr(ev_router, "count_faces", boom)
    res = _complete(storage, kind="photo")
    assert res.status_code == 200 and res.json()["faces_detected"] is None
