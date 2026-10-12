"""Security tests: CORS, face upload validation, safety-circle allow-list, gps auth, error leaks."""
import io
import json
from pathlib import Path
from unittest.mock import patch, MagicMock

import pytest
from fastapi.testclient import TestClient

from app.main import app, get_cors_origins
from app.core.security import get_current_firebase_uid
from app.api.v1.face import router as face_mod

client = TestClient(app)
JPEG = b"\xff\xd8\xff\xe0" + b"0" * 64
PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 64


@pytest.fixture
def auth():
    app.dependency_overrides[get_current_firebase_uid] = lambda: "uid-1"
    yield
    app.dependency_overrides.clear()


def test_cors_no_wildcard_by_default(monkeypatch):
    monkeypatch.delenv("CORS_ORIGINS", raising=False)
    assert "*" not in get_cors_origins()
    monkeypatch.setenv("CORS_ORIGINS", "https://a.example, https://b.example/")
    assert get_cors_origins() == ["https://a.example", "https://b.example"]


def test_cors_evil_origin_not_reflected():
    r = client.options(
        "/api/v1/health", headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "GET"}
    )
    assert r.headers.get("access-control-allow-origin") not in ("https://evil.example", "*")


@pytest.mark.parametrize("data,ctype,name", [
    (b"GIF89a" + b"0" * 50, "image/jpeg", "a.jpg"),
    (b"<html>x</html>", "application/octet-stream", "a.png"),
    (b"RIFFxxxxWEBP", "image/webp", "a.webp"),
])
def test_face_rejects_non_jpeg_png(auth, data, ctype, name):
    r = client.post("/api/v1/face/verify", files={"image": (name, io.BytesIO(data), ctype)})
    assert r.status_code == 400


def test_face_rejects_oversize(auth):
    big = JPEG + b"0" * (face_mod.MAX_IMAGE_BYTES + 10)
    r = client.post("/api/v1/face/verify", files={"image": ("a.jpg", io.BytesIO(big), "image/jpeg")})
    assert r.status_code == 413


def test_face_accepts_magic_bytes_regardless_of_name(auth):
    with patch.object(face_mod.face_service, "get_embedding", side_effect=RuntimeError("boom secret")):
        for data in (JPEG, PNG):
            r = client.post(
                "/api/v1/face/verify", files={"image": ("x.bin", io.BytesIO(data), "application/octet-stream")}
            )
            assert r.status_code == 500
            assert "boom" not in r.text and "secret" not in r.text


def test_safety_event_unknown_type_422(auth):
    r = client.post("/api/v1/safety-circle/events", json={"event_type": "NOT_A_REAL_EVENT"})
    assert r.status_code == 422


def test_preference_unknown_type_422(auth):
    r = client.patch("/api/v1/safety-circle/preferences/c1/BOGUS", json={"enabled": True})
    assert r.status_code == 422


@patch("app.api.v1.safety_circle.router.NotificationService")
@patch("app.api.v1.safety_circle.router.UserRepository")
def test_safety_event_not_completed_without_row(user_repo, notif, auth):
    user_repo.return_value.get_by_firebase_uid.return_value = {"id": "u1"}
    notif.return_value.dispatch_safety_event.return_value = {"event_id": None}
    r = client.post("/api/v1/safety-circle/events", json={"event_type": "ARRIVED_SAFE"})
    assert r.status_code == 201
    assert r.json()["status"] != "COMPLETED"


@patch("app.api.v1.safety_circle.router.NotificationService")
@patch("app.api.v1.safety_circle.router.UserRepository")
def test_safety_event_error_not_leaked(user_repo, notif, auth):
    user_repo.return_value.get_by_firebase_uid.return_value = {"id": "u1"}
    notif.return_value.dispatch_safety_event.side_effect = Exception("db password=hunter2")
    r = client.post("/api/v1/safety-circle/events", json={"event_type": "SOS_ACTIVATED"})
    assert r.status_code == 500
    assert "hunter2" not in r.text


@patch("app.api.v1.safety_circle.router.UserRepository")
def test_supabase_unconfigured_is_503(user_repo, auth):
    user_repo.return_value.get_by_firebase_uid.side_effect = RuntimeError("Supabase is not configured.")
    r = client.get("/api/v1/safety-circle/contacts")
    assert r.status_code == 503
    assert "Supabase" not in r.text


def test_safety_circle_fcm_requires_exact_phone():
    from app.services.safety_circle.safety_circle_service import SafetyCircleService

    s = SafetyCircleService()
    s.contact_repo, s.preference_repo, s.user_repo, s.device_repo = (MagicMock() for _ in range(4))
    contact = {"id": "c1", "phone": "+911234567890"}
    s.contact_repo.get_active_contacts.return_value = [contact]
    s.preference_repo.get_enabled_contacts_for_event.return_value = [contact]
    # repo returns a user whose phone is only a suffix match -> must be rejected
    s.user_repo.get_by_identifier.return_value = {"id": "other", "phone": "1234567890"}
    assert s.resolve_fcm_tokens_for_event("u", "SOS_ACTIVATED") == []
    s.device_repo.get_tokens_by_user_ids.assert_not_called()


def test_gps_requires_auth_and_uses_request_zone():
    body = {
        "current_lat": 0, "current_lng": 0, "center_lat": 0, "center_lng": 0,
        "radius_meters": 100, "zone_name": "Home",
    }
    assert client.post("/api/v1/gps/geofence/check", json=body).status_code == 401
    app.dependency_overrides[get_current_firebase_uid] = lambda: "uid-1"
    try:
        r = client.post("/api/v1/gps/geofence/check", json=body)
    finally:
        app.dependency_overrides.clear()
    assert r.status_code == 200
    assert r.json()["zone_name"] == "Home" and r.json()["is_inside"] is True


def test_ai_guardian_stubs_not_exposed():
    assert client.post("/api/v1/ai/analyze", json={}).status_code in (401, 403)  # now real, but authenticated
    assert client.post("/api/v1/guardians/invite", json={}).status_code in (401, 403)  # real route, authenticated


def test_dead_routers_removed_and_gitignore():
    root = Path(__file__).resolve().parents[1]
    assert not (root / "app" / "routers").exists()
    assert ".env.example" not in (root / ".gitignore").read_text().splitlines()


def test_firebase_rules_shape():
    rules = json.loads((Path(__file__).resolve().parents[2] / "firebase-database-rules.json").read_text())["rules"]
    ts = rules["tracking_sessions"]
    assert ts[".read"] is False
    sess = ts["$sessionId"]
    assert "auth != null" in sess[".write"] and "ownerUid" in sess[".write"]
