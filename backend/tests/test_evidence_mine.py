"""GET /api/v1/evidence/mine: the caller's own evidence across incidents, newest first."""
import pytest
from fastapi.testclient import TestClient

from app.api.v1.evidence.router import storage_dep
from app.core.security import get_current_firebase_uid
from app.main import app
from fake_supabase import FakeSupabase

client = TestClient(app)
ALICE, BOB = "uid-alice", "uid-bob"


class FakeStorage:
    bucket = "b"
    expires_in = 900

    def presign_get(self, key, expires_in=None):
        return f"https://b.s3/{key}?get=1"


def row(i, uid, status="uploaded", incident="inc-1"):
    return {"id": f"00000000-0000-0000-0000-00000000000{i}", "user_id": uid, "incident_id": incident,
            "kind": "photo", "status": status, "object_key": f"evidence/{uid}/{incident}/{i}",
            "content_type": "image/jpeg", "size_bytes": 1, "sha256": "a" * 64,
            "created_at": f"2030-01-01T00:00:0{i}+00:00"}


@pytest.fixture
def db(monkeypatch):
    fake = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: fake)
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    app.dependency_overrides[storage_dep] = lambda: FakeStorage()
    fake.tables["incident_evidence"] = [
        row(1, ALICE), row(2, ALICE, incident="inc-2"), row(3, BOB), row(4, ALICE, status="pending"),
    ]
    yield fake
    app.dependency_overrides.clear()


def test_mine_returns_only_own_rows_newest_first_with_download_urls(db):
    data = client.get("/api/v1/evidence/mine").json()
    assert [r["id"][-1] for r in data] == ["4", "2", "1"]
    assert [bool(r["download_url"]) for r in data] == [False, True, True]  # pending has no url


def test_mine_paginates(db):
    page = client.get("/api/v1/evidence/mine?limit=1&offset=1").json()
    assert [r["id"][-1] for r in page] == ["2"]
