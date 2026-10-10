"""Modules 6 / 7 / 17: hash chain, access log, retention, SSE-KMS, purge worker."""
import hashlib
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlparse

import boto3
import pytest
from fastapi.testclient import TestClient

from app.api.v1.evidence.router import storage_dep
from app.core.security import get_current_firebase_uid
from app.main import app
from app.services.evidence.chain import GENESIS, compute_chain_hash, verify_chain
from app.services.evidence.s3_service import S3EvidenceStorage
from app.workers.evidence_retention import handler, run_retention
from fake_supabase import FakeSupabase

client = TestClient(app)
ALICE, BOB = "uid-alice", "uid-bob"


class FakeStorage:
    bucket = "test-bucket"
    expires_in = 900

    def __init__(self):
        self.objects = {}
        self.deleted = []
        self.fail_delete = False

    def presign_put(self, key, ct, sha):
        return {"url": f"https://x/{key}", "headers": {"Content-Type": ct}}

    def head_object(self, key):
        return {"size_bytes": self.objects[key], "content_type": None}

    def presign_get(self, key, expires_in=None):
        return f"https://x/{key}?get=1"

    def delete_object(self, key):
        if self.fail_delete:
            raise RuntimeError("boom")
        self.deleted.append(key)
        self.objects.pop(key, None)


@pytest.fixture
def env(monkeypatch):
    db = FakeSupabase()
    storage = FakeStorage()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    app.dependency_overrides[storage_dep] = lambda: storage
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    yield db, storage
    app.dependency_overrides.clear()


def upload(storage, inc="inc-1", data=b"hello", kind="audio", ct="audio/mp4"):
    client.post("/api/v1/incidents", json={"clientIncidentId": inc})
    sha = hashlib.sha256(data).hexdigest()
    d = client.post("/api/v1/evidence/presign", json={
        "incident_id": inc, "kind": kind, "content_type": ct, "file_name": "f",
        "size_bytes": len(data), "sha256": sha,
    }).json()
    storage.objects[d["object_key"]] = len(data)
    r = client.post(f"/api/v1/evidence/{d['evidence_id']}/complete", json={"size_bytes": len(data)})
    assert r.status_code == 200
    return d["evidence_id"]


def chain(inc="inc-1"):
    return client.get("/api/v1/evidence/chain", params={"incident_id": inc})


def test_chain_links_and_verifies(env):
    db, storage = env
    ids = [upload(storage, data=b"one"), upload(storage, data=b"two!"), upload(storage, data=b"three")]
    rows = {r["id"]: r for r in db.table("incident_evidence").rows}
    assert [rows[i]["chain_seq"] for i in ids] == [1, 2, 3]
    assert rows[ids[0]]["prev_hash"] == GENESIS
    assert rows[ids[1]]["prev_hash"] == rows[ids[0]]["chain_hash"]
    assert rows[ids[1]]["chain_hash"] == compute_chain_hash(
        rows[ids[0]]["chain_hash"], rows[ids[1]]["sha256"], rows[ids[1]]["size_bytes"], rows[ids[1]]["created_at"])
    res = chain().json()
    assert res["valid"] is True and res["checked"] == 3 and res["head"] == rows[ids[2]]["chain_hash"]
    assert res["first_broken"] is None and res["unchained"] == 0


def test_repeated_complete_does_not_relink(env):
    db, storage = env
    eid = upload(storage)
    before = dict(db.table("incident_evidence").rows[0])
    client.post(f"/api/v1/evidence/{eid}/complete", json={"size_bytes": 5})
    assert db.table("incident_evidence").rows[0]["chain_hash"] == before["chain_hash"]


def test_tamper_hash_detected_first_broken_link(env):
    db, storage = env
    ids = [upload(storage, data=b"aa"), upload(storage, data=b"bb"), upload(storage, data=b"cc")]
    for r in db.table("incident_evidence").rows:
        if r["id"] == ids[1]:
            r["sha256"] = "f" * 64
    res = chain().json()
    assert res["valid"] is False
    assert res["first_broken"]["evidence_id"] == ids[1] and res["first_broken"]["seq"] == 2


def test_tamper_size_and_timestamp_detected(env):
    db, storage = env
    ids = [upload(storage, data=b"aa"), upload(storage, data=b"bb")]
    rows = {r["id"]: r for r in db.table("incident_evidence").rows}
    rows[ids[0]]["size_bytes"] = 999
    assert chain().json()["first_broken"]["evidence_id"] == ids[0]
    rows[ids[0]]["size_bytes"] = 2
    assert chain().json()["valid"] is True
    rows[ids[1]]["created_at"] = "2001-01-01T00:00:00+00:00"
    assert chain().json()["first_broken"]["evidence_id"] == ids[1]


def test_deleted_middle_item_detected(env):
    _, storage = env
    ids = [upload(storage, data=b"aa"), upload(storage, data=b"bb"), upload(storage, data=b"cc")]
    assert client.delete(f"/api/v1/evidence/{ids[1]}").status_code == 200
    res = chain().json()
    assert res["valid"] is False and res["first_broken"]["evidence_id"] == ids[2]
    assert "missing" in res["first_broken"]["reason"]


def test_relinked_row_detected_even_with_valid_own_hash(env):
    db, storage = env
    ids = [upload(storage, data=b"aa"), upload(storage, data=b"bb")]
    rows = {r["id"]: r for r in db.table("incident_evidence").rows}
    rows[ids[1]]["prev_hash"] = "1" * 64
    assert chain().json()["first_broken"]["evidence_id"] == ids[1]


def test_timestamp_format_variants_are_equivalent():
    a = compute_chain_hash(GENESIS, "a" * 64, 5, "2026-10-10T10:00:00+00:00")
    b = compute_chain_hash(GENESIS, "a" * 64, 5, "2026-10-10T10:00:00.000000Z")
    c = compute_chain_hash(GENESIS, "A" * 64, 5, "2026-10-10T15:30:00+05:30")
    assert a == b == c


def test_empty_chain_valid():
    assert verify_chain([]) == {"valid": True, "checked": 0, "first_broken": None, "head": None}


def test_chain_is_owner_only_and_per_incident(env):
    _, storage = env
    upload(storage, inc="inc-1")
    upload(storage, inc="inc-2", data=b"zz")
    assert chain("inc-1").json()["checked"] == 1
    app.dependency_overrides[get_current_firebase_uid] = lambda: BOB
    assert chain("inc-1").json()["checked"] == 0  # Bob sees nothing of Alice's


def test_unchained_legacy_rows_reported(env):
    db, storage = env
    eid = upload(storage)
    for r in db.table("incident_evidence").rows:
        r["chain_seq"] = r["prev_hash"] = r["chain_hash"] = None
    res = chain().json()
    assert res["checked"] == 0 and res["unchained"] == 1
    client.post(f"/api/v1/evidence/{eid}/complete", json={"size_bytes": 5})  # re-complete links it
    assert chain().json()["checked"] == 1


def test_access_log_owner_only_without_ip(env):
    _, storage = env
    eid = upload(storage)
    client.get(f"/api/v1/evidence/{eid}")
    log = client.get(f"/api/v1/evidence/{eid}/access-log")
    assert log.status_code == 200
    actions = [e["action"] for e in log.json()]
    assert {"presign", "complete", "view"} <= set(actions)
    assert all("ip" not in e and "user_agent" not in e for e in log.json())
    app.dependency_overrides[get_current_firebase_uid] = lambda: BOB
    assert client.get(f"/api/v1/evidence/{eid}/access-log").json() == []
    assert client.get("/api/v1/evidence/not-a-uuid/access-log").status_code == 404


def test_retention_setting_default_and_bounds(env):
    assert client.get("/api/v1/evidence/retention").json()["retention_days"] == 365
    assert client.put("/api/v1/evidence/retention", json={"retention_days": 90}).json()["retention_days"] == 90
    assert client.get("/api/v1/evidence/retention").json()["retention_days"] == 90
    assert client.put("/api/v1/evidence/retention", json={"retention_days": 29}).status_code == 422
    assert client.put("/api/v1/evidence/retention", json={"retention_days": 731}).status_code == 422


def _close(db, inc, days_ago, status="CLOSED"):
    for r in db.table("safety_incidents").rows:
        if r["id"] == inc:
            r["status"] = status
            r["ended_at"] = (datetime.now(timezone.utc) - timedelta(days=days_ago)).isoformat()


def test_purge_due_only_and_logs_activity(env):
    db, storage = env
    old = upload(storage, inc="old")
    fresh = upload(storage, inc="fresh", data=b"b")
    open_ = upload(storage, inc="open", data=b"c")
    _close(db, "old", 400)
    _close(db, "fresh", 100)
    summary = run_retention(storage=storage)
    assert summary["purged"] == 1
    ids = {r["id"] for r in db.table("incident_evidence").rows}
    assert old not in ids and fresh in ids and open_ in ids
    assert len(storage.deleted) == 1
    logs = [r for r in db.table("system_logs").rows if r["event"] == "EVIDENCE_PURGED"]
    assert len(logs) == 1 and logs[0]["user_id"] == ALICE and logs[0]["data"]["evidence_id"] == old
    assert run_retention(storage=storage)["purged"] == 0  # idempotent


def test_purge_respects_user_retention(env):
    db, storage = env
    eid = upload(storage, inc="i")
    _close(db, "i", 100)
    client.put("/api/v1/evidence/retention", json={"retention_days": 60})
    assert run_retention(storage=storage)["purged"] == 1
    assert eid not in {r["id"] for r in db.table("incident_evidence").rows}


def test_purge_keeps_row_when_s3_delete_fails_then_retries(env):
    db, storage = env
    upload(storage, inc="i")
    _close(db, "i", 500, "RESOLVED")
    storage.fail_delete = True
    s = run_retention(storage=storage)
    assert s["purged"] == 0 and s["failed"] == 1 and len(db.table("incident_evidence").rows) == 1
    storage.fail_delete = False
    assert run_retention(storage=storage)["purged"] == 1


def test_handler_uses_configured_storage(env, monkeypatch):
    _, storage = env
    monkeypatch.setattr("app.workers.evidence_retention.get_evidence_storage", lambda: storage)
    assert handler()["ok"] is True


def _s3():
    return boto3.client("s3", region_name="ap-south-1", aws_access_key_id="AKIATEST", aws_secret_access_key="secret")


def test_kms_presign_when_key_set():
    sha = hashlib.sha256(b"x").hexdigest()
    st = S3EvidenceStorage("bkt", "ap-south-1", 900, client=_s3(), kms_key_id="arn:aws:kms:ap-south-1:1:key/abc")
    out = st.presign_put("k", "audio/mp4", sha)
    assert out["headers"]["x-amz-server-side-encryption"] == "aws:kms"
    assert out["headers"]["x-amz-server-side-encryption-aws-kms-key-id"].endswith("key/abc")
    signed = parse_qs(urlparse(out["url"]).query)["X-Amz-SignedHeaders"][0].split(";")
    assert "x-amz-server-side-encryption-aws-kms-key-id" in signed
    plain = S3EvidenceStorage("bkt", "ap-south-1", 900, client=_s3()).presign_put("k", "audio/mp4", sha)
    assert plain["headers"]["x-amz-server-side-encryption"] == "AES256"
    assert "x-amz-server-side-encryption-aws-kms-key-id" not in plain["headers"]
