"""Evidence API tests: fake Supabase + fake storage; plus S3EvidenceStorage against botocore (offline)."""
import base64
import hashlib
from urllib.parse import parse_qs, urlparse

import boto3
import pytest
from botocore.stub import Stubber
from fastapi.testclient import TestClient

from app.api.v1.evidence.router import storage_dep
from app.core.security import get_current_firebase_uid
from app.main import app
from app.services.evidence.s3_service import ObjectNotFound, S3EvidenceStorage
from fake_supabase import FakeSupabase

client = TestClient(app)
ALICE, BOB = "uid-alice", "uid-bob"
SHA = hashlib.sha256(b"hello").hexdigest()


class FakeStorage:
    bucket = "test-bucket"
    expires_in = 900

    def __init__(self):
        self.objects = {}

    def presign_put(self, object_key, content_type, sha256_hex):
        b64 = base64.b64encode(bytes.fromhex(sha256_hex)).decode()
        return {
            "url": f"https://{self.bucket}.s3.amazonaws.com/{object_key}?sig=1",
            "headers": {
                "Content-Type": content_type,
                "x-amz-server-side-encryption": "AES256",
                "x-amz-checksum-sha256": b64,
            },
        }

    def head_object(self, object_key):
        if object_key not in self.objects:
            raise ObjectNotFound(object_key)
        return {"size_bytes": self.objects[object_key], "content_type": None}

    def presign_get(self, object_key, expires_in=None):
        return f"https://{self.bucket}.s3.amazonaws.com/{object_key}?get=1"


@pytest.fixture
def env(monkeypatch):
    db = FakeSupabase()
    storage = FakeStorage()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    app.dependency_overrides[storage_dep] = lambda: storage
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    yield db, storage
    app.dependency_overrides.clear()


def as_user(uid):
    app.dependency_overrides[get_current_firebase_uid] = lambda: uid


def body(**over):
    b = {"incident_id": "inc-1", "kind": "audio", "content_type": "audio/mp4",
         "file_name": "rec.m4a", "size_bytes": 5, "sha256": SHA}
    b.update(over)
    return b


def make_incident(inc="inc-1"):
    assert client.post("/api/v1/incidents", json={"clientIncidentId": inc}).status_code == 201


def presign(**over):
    return client.post("/api/v1/evidence/presign", json=body(**over))


def event_types(inc="inc-1"):
    return [e["eventType"] for e in client.get(f"/api/v1/incidents/{inc}/timeline").json()]


def test_presign_contract(env):
    _, storage = env
    make_incident()
    res = presign()
    assert res.status_code == 201
    d = res.json()
    assert d["method"] == "PUT" and d["expires_in"] == 900
    assert d["object_key"] == f"evidence/{ALICE}/inc-1/{d['evidence_id']}.m4a"
    assert d["upload_url"].startswith("https://test-bucket.")
    assert d["headers"]["x-amz-server-side-encryption"] == "AES256"
    assert d["headers"]["x-amz-checksum-sha256"] == base64.b64encode(bytes.fromhex(SHA)).decode()
    assert d["headers"]["Content-Type"] == "audio/mp4"
    # no timeline event until completion
    assert not any(t.endswith("_UPLOADED") for t in event_types())
    assert client.get(f"/api/v1/evidence/{d['evidence_id']}").json()["status"] == "pending"


@pytest.mark.parametrize("over,code", [
    ({"content_type": "video/mp4"}, 400),
    ({"content_type": "application/x-sh"}, 400),
    ({"kind": "audio", "size_bytes": 50 * 1024 * 1024 + 1}, 413),
    ({"kind": "photo", "content_type": "image/jpeg", "size_bytes": 15 * 1024 * 1024 + 1}, 413),
    ({"kind": "video", "content_type": "video/mp4", "size_bytes": 300 * 1024 * 1024 + 1}, 413),
    ({"size_bytes": 0}, 422),
    ({"sha256": "xyz"}, 422),
    ({"kind": "doc"}, 422),
])
def test_presign_validation(env, over, code):
    make_incident()
    assert presign(**over).status_code == code


def test_presign_limits_ok_at_boundary(env):
    make_incident()
    assert presign(kind="video", content_type="video/mp4", size_bytes=300 * 1024 * 1024).status_code == 201


def test_presign_registers_unknown_incident_but_404s_on_foreign(env):
    # An unsynced client incident id is registered for the caller (offline-queue race)...
    assert presign(incident_id="not-synced-yet").status_code == 201
    # ...but another user's incident id is never usable.
    make_incident()
    as_user(BOB)
    assert presign().status_code == 404


def test_complete_success_and_events(env):
    _, storage = env
    make_incident()
    d = presign().json()
    storage.objects[d["object_key"]] = 5
    res = client.post(f"/api/v1/evidence/{d['evidence_id']}/complete", json={"size_bytes": 5, "duration_sec": 3.5})
    assert res.status_code == 200
    r = res.json()
    assert r["status"] == "uploaded" and r["duration_sec"] == 3.5 and r["uploaded_at"]
    assert r["download_url"].endswith("?get=1") and r["expires_in"] == 900
    assert event_types().count("AUDIO_UPLOADED") == 1
    # idempotent
    assert client.post(f"/api/v1/evidence/{d['evidence_id']}/complete", json={"size_bytes": 5}).status_code == 200
    assert event_types().count("AUDIO_UPLOADED") == 1


@pytest.mark.parametrize("kind,ct,event", [
    ("video", "video/mp4", "VIDEO_UPLOADED"), ("photo", "image/jpeg", "PHOTO_CAPTURED"),
])
def test_complete_event_per_kind(env, kind, ct, event):
    _, storage = env
    make_incident()
    d = presign(kind=kind, content_type=ct).json()
    storage.objects[d["object_key"]] = 5
    assert client.post(f"/api/v1/evidence/{d['evidence_id']}/complete", json={"size_bytes": 5}).status_code == 200
    assert event in event_types()


def test_complete_size_mismatch(env):
    _, storage = env
    make_incident()
    d = presign().json()
    storage.objects[d["object_key"]] = 7  # object on S3 differs
    res = client.post(f"/api/v1/evidence/{d['evidence_id']}/complete", json={"size_bytes": 5})
    assert res.status_code == 422
    # body size differs from presigned size
    assert client.post(f"/api/v1/evidence/{d['evidence_id']}/complete", json={"size_bytes": 7}).status_code == 422
    assert client.get(f"/api/v1/evidence/{d['evidence_id']}").json()["status"] == "pending"
    assert "AUDIO_UPLOADED" not in event_types()


def test_complete_missing_object(env):
    make_incident()
    d = presign().json()
    assert client.post(f"/api/v1/evidence/{d['evidence_id']}/complete", json={"size_bytes": 5}).status_code == 409


def test_fail_path(env):
    make_incident()
    d = presign().json()
    res = client.post(f"/api/v1/evidence/{d['evidence_id']}/fail", json={"reason": "network lost"})
    assert res.status_code == 200 and res.json()["status"] == "failed"
    assert event_types().count("EVIDENCE_UPLOAD_FAILED") == 1
    ev = [e for e in client.get("/api/v1/incidents/inc-1/timeline").json() if e["eventType"] == "EVIDENCE_UPLOAD_FAILED"][0]
    assert ev["metadata"]["reason"] == "network lost"
    # repeated fail is idempotent; complete after fail is refused
    assert client.post(f"/api/v1/evidence/{d['evidence_id']}/fail", json={"reason": "again"}).status_code == 200
    assert event_types().count("EVIDENCE_UPLOAD_FAILED") == 1
    assert client.post(f"/api/v1/evidence/{d['evidence_id']}/complete", json={"size_bytes": 5}).status_code == 409


def test_scoping_between_users(env):
    _, storage = env
    make_incident()
    d = presign().json()
    storage.objects[d["object_key"]] = 5
    client.post(f"/api/v1/evidence/{d['evidence_id']}/complete", json={"size_bytes": 5})
    eid = d["evidence_id"]

    as_user(BOB)
    assert client.get(f"/api/v1/evidence/{eid}").status_code == 404
    assert client.post(f"/api/v1/evidence/{eid}/complete", json={"size_bytes": 5}).status_code == 404
    assert client.post(f"/api/v1/evidence/{eid}/fail", json={"reason": "x"}).status_code == 404
    assert client.get("/api/v1/evidence", params={"incident_id": "inc-1"}).json() == []
    assert client.get("/api/v1/evidence/not-a-uuid").status_code == 404

    as_user(ALICE)
    lst = client.get("/api/v1/evidence", params={"incident_id": "inc-1"}).json()
    assert [r["evidence_id"] for r in lst] == [eid]
    assert lst[0]["download_url"]


def test_list_pending_has_no_download_url(env):
    make_incident()
    presign()
    lst = client.get("/api/v1/evidence", params={"incident_id": "inc-1"}).json()
    assert lst[0]["status"] == "pending" and lst[0]["download_url"] is None


def test_legacy_upload_gone(env):
    assert client.post("/api/v1/evidence/upload").status_code == 410


def test_requires_auth():
    app.dependency_overrides.clear()
    assert client.post("/api/v1/evidence/presign", json=body()).status_code in (401, 403)


def test_503_when_s3_not_configured(monkeypatch):
    monkeypatch.setattr("app.services.evidence.s3_service.settings.S3_BUCKET", None)
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    try:
        assert client.post("/api/v1/evidence/presign", json=body()).status_code == 503
        assert client.get("/api/v1/evidence", params={"incident_id": "x"}).status_code == 503
    finally:
        app.dependency_overrides.clear()


def test_503_when_supabase_not_configured(monkeypatch):
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: None)
    app.dependency_overrides[storage_dep] = lambda: FakeStorage()
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    try:
        assert presign().status_code == 503
    finally:
        app.dependency_overrides.clear()


# ---- real S3EvidenceStorage against botocore (offline) ----

def _s3():
    return boto3.client("s3", region_name="ap-south-1", aws_access_key_id="AKIATEST", aws_secret_access_key="secret")


def test_s3_presign_put_signs_required_headers():
    st = S3EvidenceStorage("bkt", "ap-south-1", 900, client=_s3())
    out = st.presign_put("evidence/u/i/e.m4a", "audio/mp4", SHA)
    q = parse_qs(urlparse(out["url"]).query)
    signed = q["X-Amz-SignedHeaders"][0].split(";")
    assert "x-amz-server-side-encryption" in signed
    assert "x-amz-checksum-sha256" in signed
    assert "content-type" in signed
    assert q["X-Amz-Expires"] == ["900"]
    assert out["headers"]["x-amz-server-side-encryption"] == "AES256"
    assert out["headers"]["x-amz-checksum-sha256"] == base64.b64encode(bytes.fromhex(SHA)).decode()


def test_s3_head_object_and_not_found():
    s3 = _s3()
    st = S3EvidenceStorage("bkt", "ap-south-1", 900, client=s3)
    with Stubber(s3) as stub:
        stub.add_response("head_object", {"ContentLength": 42, "ContentType": "audio/mp4"},
                          {"Bucket": "bkt", "Key": "k1"})
        assert st.head_object("k1")["size_bytes"] == 42
        stub.add_client_error("head_object", service_error_code="404", http_status_code=404,
                              expected_params={"Bucket": "bkt", "Key": "k2"})
        with pytest.raises(ObjectNotFound):
            st.head_object("k2")
    assert "X-Amz-Signature" in st.presign_get("k1")
