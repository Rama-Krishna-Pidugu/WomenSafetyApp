"""Stable short links, /ai/chat Gemini proxy and evidence access log / system log tests."""
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app.core.security import get_current_firebase_uid
from app.main import app
from app.repositories.tracking_link_repository import TrackingLinkRepository
from app.services import ai_chat_service
from app.services.system_log import log_event
from fake_supabase import FakeSupabase

client = TestClient(app, follow_redirects=False)
ALICE = "uid-alice"
SESSION = "session-abcdef123456"


@pytest.fixture
def env(monkeypatch):
    db = FakeSupabase()
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: db)
    monkeypatch.setattr("app.services.base_url.settings.PUBLIC_BASE_URL", None)
    ai_chat_service.reset_rate_limit()
    app.dependency_overrides[get_current_firebase_uid] = lambda: ALICE
    yield db
    app.dependency_overrides.clear()


# ---------------------------------------------------------------- tracking links
def test_create_link_idempotent_and_redirect(env):
    h = {"x-forwarded-proto": "https", "x-forwarded-host": "abc.execute-api.example.com"}
    a = client.post("/api/v1/tracking/links", json={"session_id": SESSION}, headers=h)
    b = client.post("/api/v1/tracking/links", json={"session_id": SESSION}, headers=h)
    assert a.status_code == 201 and a.json()["code"] == b.json()["code"]
    code = a.json()["code"]
    assert a.json()["url"] == f"https://abc.execute-api.example.com/t/{code}"
    # public resolve (no auth): the host that serves the request is used, so old codes survive host changes
    app.dependency_overrides.clear()
    r = client.get(f"/t/{code}", headers={"host": "new-host.example.com"})
    assert r.status_code == 302
    assert r.headers["location"] == f"http://new-host.example.com/track.html?sessionId={SESSION}"
    assert r.headers["cache-control"] == "no-store"


def test_public_base_url_wins(env, monkeypatch):
    monkeypatch.setattr("app.services.base_url.settings.PUBLIC_BASE_URL", "https://safe.example.org/")
    r = client.post("/api/v1/tracking/links", json={"session_id": SESSION})
    assert r.json()["url"].startswith("https://safe.example.org/t/")
    assert client.get("/api/v1/tracking/base-url").json() == {"base_url": "https://safe.example.org"}
    app.dependency_overrides.clear()
    loc = client.get(f"/t/{r.json()['code']}").headers["location"]
    assert loc.startswith("https://safe.example.org/track.html?sessionId=")


def test_base_url_from_forwarded_headers(env):
    r = client.get("/api/v1/tracking/base-url", headers={"x-forwarded-proto": "https", "x-forwarded-host": "t.example.com"})
    assert r.json()["base_url"] == "https://t.example.com"


def test_unknown_expired_and_invalid_codes_404(env):
    app.dependency_overrides.clear()
    assert client.get("/t/doesnotexist").status_code == 404
    assert client.get("/t/a b").status_code == 404
    repo = TrackingLinkRepository()
    old = datetime.now(timezone.utc) - timedelta(hours=48)
    row = repo.create_or_get(ALICE, SESSION, ttl_hours=1, now=old)
    assert client.get(f"/t/{row['code']}").status_code == 404
    # an expired link is replaced by a fresh code
    assert repo.create_or_get(ALICE, SESSION)["code"] != row["code"]


def test_link_ttl_validation(env):
    assert client.post("/api/v1/tracking/links", json={"session_id": SESSION, "ttl_hours": 999}).status_code == 422
    assert client.post("/api/v1/tracking/links", json={"session_id": "x"}).status_code == 422


def test_existing_track_routes_still_work(env):
    assert client.get("/track.html?sessionId=abcdefghijklmnop1234").status_code == 200
    assert client.get("/track/abcdefghijklmnop1234").status_code == 200


# ---------------------------------------------------------------- ai chat
def test_chat_fallback_without_key(env, monkeypatch):
    monkeypatch.setattr(ai_chat_service.settings, "GEMINI_API_KEY", None)
    r = client.post("/api/v1/ai/chat", json={"message": "hi"})
    assert r.status_code == 200 and r.json()["source"] == "fallback" and "112" in r.json()["reply"]


def test_chat_gemini_success_and_no_leak(env, monkeypatch):
    monkeypatch.setattr(ai_chat_service.settings, "GEMINI_API_KEY", "SECRET-KEY-123")
    seen = {}

    def fake_post(key, model, body):
        seen.update(key=key, model=model, body=body)
        return {"candidates": [{"content": {"parts": [{"text": "Stay calm. Head to a lit area."}]}}]}

    monkeypatch.setattr(ai_chat_service, "_post_gemini", fake_post)
    r = client.post("/api/v1/ai/chat", json={
        "message": "I feel unsafe", "context": {"lat": 12.9, "lng": 77.5, "address": "MG Road"},
        "history": [{"role": "user", "text": "hello"}, {"role": "assistant", "text": "hi"}],
    })
    assert r.status_code == 200
    assert r.json() == {"reply": "Stay calm. Head to a lit area.", "model": ai_chat_service.settings.GEMINI_MODEL, "source": "gemini"}
    assert "SECRET-KEY-123" not in r.text
    assert [c["role"] for c in seen["body"]["contents"]] == ["user", "model", "user"]
    assert "MG Road" in seen["body"]["system_instruction"]["parts"][0]["text"]
    logs = env.tables["system_logs"]
    chat_log = [l for l in logs if l["event"] == "AI_CHAT"][0]
    assert chat_log["module"] == 9 and chat_log["data"]["message_length"] == len("I feel unsafe")
    assert "I feel unsafe" not in str(logs) and "SECRET-KEY-123" not in str(logs)


def test_chat_upstream_failure_falls_back_without_leaking_key(env, monkeypatch, caplog):
    monkeypatch.setattr(ai_chat_service.settings, "GEMINI_API_KEY", "SECRET-KEY-123")

    def boom(key, model, body):
        raise RuntimeError("https://x?key=SECRET-KEY-123 timed out")

    monkeypatch.setattr(ai_chat_service, "_post_gemini", boom)
    with caplog.at_level("DEBUG"):
        r = client.post("/api/v1/ai/chat", json={"message": "hi"})
    assert r.json()["source"] == "fallback"
    assert "SECRET-KEY-123" not in caplog.text and "SECRET-KEY-123" not in r.text


def test_chat_rate_limit_and_validation(env, monkeypatch):
    monkeypatch.setattr(ai_chat_service.settings, "GEMINI_API_KEY", None)
    assert client.post("/api/v1/ai/chat", json={"message": ""}).status_code == 422
    assert client.post("/api/v1/ai/chat", json={"message": "x" * 2001}).status_code == 422
    assert client.post("/api/v1/ai/chat", json={"message": "a", "history": [{"role": "user", "text": "t"}] * 11}).status_code == 422
    for _ in range(20):
        assert client.post("/api/v1/ai/chat", json={"message": "a"}).status_code == 200
    assert client.post("/api/v1/ai/chat", json={"message": "a"}).status_code == 429


def test_chat_requires_auth():
    app.dependency_overrides.clear()
    assert client.post("/api/v1/ai/chat", json={"message": "hi"}).status_code in (401, 403)


# ---------------------------------------------------------------- system log
def test_log_event_never_raises(monkeypatch):
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: None)
    log_event(20, "X", data={"a": 1})  # store not configured: swallowed

    class Bad:
        def table(self, _):
            raise RuntimeError("db down")

    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: Bad())
    log_event(20, "X")


# ---------------------------------------------------------------- evidence access log
def test_evidence_router_writes_access_log(env, monkeypatch):
    from app.api.v1.evidence.router import storage_dep
    from test_evidence_s3 import FakeStorage, SHA

    storage = FakeStorage()
    app.dependency_overrides[storage_dep] = lambda: storage
    h = {"user-agent": "pytest-agent", "x-forwarded-for": "203.0.113.9"}
    pre = client.post("/api/v1/evidence/presign", headers=h, json={
        "incident_id": "inc-1", "kind": "audio", "content_type": "audio/mpeg",
        "file_name": "a.mp3", "size_bytes": 5, "sha256": SHA,
    })
    assert pre.status_code == 201
    eid = pre.json()["evidence_id"]
    storage.objects[pre.json()["object_key"]] = 5
    assert client.post(f"/api/v1/evidence/{eid}/complete", headers=h, json={"size_bytes": 5}).status_code == 200
    assert client.get("/api/v1/evidence?incident_id=inc-1", headers=h).status_code == 200
    assert client.get(f"/api/v1/evidence/{eid}", headers=h).status_code == 200
    rows = env.tables["incident_evidence_access_log"]
    assert [r["action"] for r in rows] == ["presign", "complete", "list", "view"]
    assert all(r["ip"] == "203.0.113.9" and r["user_agent"] == "pytest-agent" and r["user_id"] == ALICE for r in rows)
    assert rows[0]["evidence_id"] == eid and rows[2]["evidence_id"] is None


def test_evidence_fail_logged(env):
    from app.api.v1.evidence.router import storage_dep
    from test_evidence_s3 import FakeStorage, SHA

    app.dependency_overrides[storage_dep] = lambda: FakeStorage()
    pre = client.post("/api/v1/evidence/presign", json={
        "incident_id": "inc-2", "kind": "photo", "content_type": "image/jpeg",
        "file_name": "a.jpg", "size_bytes": 5, "sha256": SHA,
    })
    eid = pre.json()["evidence_id"]
    assert client.post(f"/api/v1/evidence/{eid}/fail", json={"reason": "network"}).status_code == 200
    assert "fail" in [r["action"] for r in env.tables["incident_evidence_access_log"]]
