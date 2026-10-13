"""Unit and integration tests for evidence upload service, S3 presigning, and deduplication."""
import os
import boto3
from botocore.config import Config
import pytest
from fastapi.testclient import TestClient

from app.api.v1.evidence.router import storage_dep
from app.core.config import settings
from app.core.security import get_current_firebase_uid
from app.main import app
from app.services.evidence.s3_service import (
    ObjectNotFound,
    S3EvidenceStorage,
    sha256_hex_to_b64,
)
from fake_supabase import FakeSupabase

client = TestClient(app)
ALICE = "uid-alice-123"
BOB = "uid-bob-456"
SAMPLE_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"


class FakeEvidenceStorage:
    def __init__(self, bucket: str = "aegis-test-bucket", expires_in: int = 900):
        self.bucket = bucket
        self.expires_in = expires_in
        self.objects = {}

    def presign_put(self, object_key: str, content_type: str, sha256_hex: str, size_bytes=None):
        return {
            "url": f"https://{self.bucket}.s3.ap-south-1.amazonaws.com/{object_key}?mock-sig=1",
            "headers": {
                "Content-Type": content_type,
                "x-amz-server-side-encryption": "AES256",
                "x-amz-checksum-sha256": sha256_hex_to_b64(sha256_hex),
            },
        }

    def head_object(self, object_key: str):
        if object_key not in self.objects:
            raise ObjectNotFound(object_key)
        return self.objects[object_key]

    def presign_get(self, object_key: str, expires_in=None):
        return f"https://{self.bucket}.s3.ap-south-1.amazonaws.com/{object_key}?download=1"

    def delete_object(self, object_key: str):
        self.objects.pop(object_key, None)

    def read_object(self, object_key: str, max_bytes: int):
        return self.objects.get(object_key, {}).get("data", b"")[:max_bytes]


@pytest.fixture
def evidence_env(monkeypatch):
    db = FakeSupabase()
    fake_storage = FakeEvidenceStorage()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    app.dependency_overrides[storage_dep] = lambda: fake_storage
    yield db, fake_storage
    app.dependency_overrides.clear()


# ──────────────────────────────────────────────────────────────
# S3 Presigning Unit Tests
# ──────────────────────────────────────────────────────────────

def test_s3_presign_omits_content_length_from_signed_headers():
    """ContentLength must not be signed to avoid SignatureDoesNotMatch on mobile chunked PUTs."""
    boto_client = boto3.client(
        "s3",
        region_name="ap-south-1",
        aws_access_key_id="mock_key",
        aws_secret_access_key="mock_secret",
        config=Config(signature_version="s3v4", s3={"addressing_style": "virtual"}),
    )
    storage = S3EvidenceStorage("test-bucket", "ap-south-1", expires_in=900, client=boto_client)
    res = storage.presign_put("evidence/k.m4a", "audio/mp4", SAMPLE_SHA256, size_bytes=1024)
    url = res["url"]
    assert "content-length" not in url.lower().split("x-amz-signedheaders=")[1].split("&")[0]
    assert "x-amz-checksum-sha256" in url.lower().split("x-amz-signedheaders=")[1].split("&")[0]


def test_s3_presign_includes_security_token_when_temporary_credentials_used(monkeypatch):
    """When AWS_SESSION_TOKEN is present, presigned URLs must include X-Amz-Security-Token."""
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "ASIA_MOCK_KEY")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "mock_secret")
    monkeypatch.setenv("AWS_SESSION_TOKEN", "mock_session_token")
    monkeypatch.setattr(settings, "AWS_ACCESS_KEY_ID", "ASIA_MOCK_KEY")
    monkeypatch.setattr(settings, "AWS_SECRET_ACCESS_KEY", "mock_secret")
    monkeypatch.setattr(settings, "AWS_SESSION_TOKEN", "mock_session_token")

    storage = S3EvidenceStorage("test-bucket", "ap-south-1", expires_in=900)
    res = storage.presign_put("evidence/k.m4a", "audio/mp4", SAMPLE_SHA256, size_bytes=1024)
    url = res["url"]
    assert "X-Amz-Security-Token=mock_session_token" in url


# ──────────────────────────────────────────────────────────────
# API Deduplication & Completion Tests
# ──────────────────────────────────────────────────────────────

def test_presign_deduplication_reuses_pending_record(evidence_env):
    """Calling presign twice with the same (user, incident, sha256) returns the same evidence_id without duplicating."""
    db, _ = evidence_env
    payload = {
        "incident_id": "sos-incident-001",
        "kind": "audio",
        "content_type": "audio/mp4",
        "file_name": "sos_audio.m4a",
        "size_bytes": 1024,
        "sha256": SAMPLE_SHA256,
    }

    # First presign call
    resp1 = client.post("/api/v1/evidence/presign", json=payload)
    assert resp1.status_code == 201, resp1.text
    data1 = resp1.json()
    evidence_id1 = data1["evidence_id"]

    # Verify 1 record in DB
    rows = db.tables.get("incident_evidence", [])
    assert len(rows) == 1
    assert rows[0]["id"] == evidence_id1
    assert rows[0]["status"] == "pending"

    # Second presign call (simulating client retry)
    resp2 = client.post("/api/v1/evidence/presign", json=payload)
    assert resp2.status_code == 201, resp2.text
    data2 = resp2.json()

    # Must reuse the same evidence_id and not insert a second row
    assert data2["evidence_id"] == evidence_id1
    assert data2["object_key"] == data1["object_key"]
    assert len(db.tables.get("incident_evidence", [])) == 1


def test_presign_explicit_evidence_id_reuse(evidence_env):
    """When client passes existing evidence_id in payload, presign reuses that pending row."""
    db, _ = evidence_env
    payload = {
        "incident_id": "sos-incident-002",
        "kind": "video",
        "content_type": "video/mp4",
        "file_name": "sos_video.mp4",
        "size_bytes": 2048,
        "sha256": SAMPLE_SHA256,
    }

    resp1 = client.post("/api/v1/evidence/presign", json=payload)
    assert resp1.status_code == 201
    evidence_id = resp1.json()["evidence_id"]

    # Retry sending evidence_id explicitly
    payload_retry = {**payload, "evidence_id": evidence_id}
    resp2 = client.post("/api/v1/evidence/presign", json=payload_retry)
    assert resp2.status_code == 201
    assert resp2.json()["evidence_id"] == evidence_id
    assert len(db.tables.get("incident_evidence", [])) == 1


def test_complete_upload_success(evidence_env):
    """Completing an upload verifies size with head_object and updates status to uploaded."""
    db, fake_storage = evidence_env
    payload = {
        "incident_id": "sos-incident-003",
        "kind": "audio",
        "content_type": "audio/mp4",
        "file_name": "audio.m4a",
        "size_bytes": 500,
        "sha256": SAMPLE_SHA256,
    }
    resp = client.post("/api/v1/evidence/presign", json=payload)
    assert resp.status_code == 201
    evidence_id = resp.json()["evidence_id"]
    object_key = resp.json()["object_key"]

    # Populate fake storage with uploaded object
    fake_storage.objects[object_key] = {"size_bytes": 500, "content_type": "audio/mp4", "data": b"x" * 500}

    # Complete upload
    comp_resp = client.post(
        f"/api/v1/evidence/{evidence_id}/complete",
        json={"size_bytes": 500, "duration_sec": 5.5},
    )
    assert comp_resp.status_code == 200, comp_resp.text
    record = comp_resp.json()
    assert record["status"] == "uploaded"
    assert record["size_bytes"] == 500
    assert record["duration_sec"] == 5.5
    assert record["download_url"] is not None

    # Check DB record updated
    row = db.tables["incident_evidence"][0]
    assert row["status"] == "uploaded"


def test_complete_upload_size_mismatch_rejected(evidence_env):
    """If head_object size does not match declared size, /complete returns 422."""
    db, fake_storage = evidence_env
    payload = {
        "incident_id": "sos-incident-004",
        "kind": "audio",
        "content_type": "audio/mp4",
        "file_name": "audio.m4a",
        "size_bytes": 500,
        "sha256": SAMPLE_SHA256,
    }
    resp = client.post("/api/v1/evidence/presign", json=payload)
    evidence_id = resp.json()["evidence_id"]
    object_key = resp.json()["object_key"]

    # Storage has different size
    fake_storage.objects[object_key] = {"size_bytes": 999, "content_type": "audio/mp4"}

    comp_resp = client.post(
        f"/api/v1/evidence/{evidence_id}/complete",
        json={"size_bytes": 500},
    )
    assert comp_resp.status_code == 422


def test_complete_upload_missing_object_rejected(evidence_env):
    """If object has not been uploaded to S3, /complete returns 409."""
    payload = {
        "incident_id": "sos-incident-005",
        "kind": "audio",
        "content_type": "audio/mp4",
        "file_name": "audio.m4a",
        "size_bytes": 500,
        "sha256": SAMPLE_SHA256,
    }
    resp = client.post("/api/v1/evidence/presign", json=payload)
    evidence_id = resp.json()["evidence_id"]

    comp_resp = client.post(
        f"/api/v1/evidence/{evidence_id}/complete",
        json={"size_bytes": 500},
    )
    assert comp_resp.status_code == 409
