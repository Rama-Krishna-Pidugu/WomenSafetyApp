import re
from pathlib import Path

from fastapi.testclient import TestClient

from app.main import app

REPO_ROOT = Path(__file__).resolve().parents[2]
STATIC_PAGE = REPO_ROOT / "backend" / "app" / "static" / "track.html"
WEB_PAGE = REPO_ROOT / "web" / "track.html"

client = TestClient(app)


def _assert_page(resp):
    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("text/html")
    assert resp.headers["cache-control"] == "no-store"
    assert resp.headers["x-content-type-options"] == "nosniff"
    assert resp.headers["referrer-policy"] == "no-referrer"
    assert "isSos" in resp.text


def test_track_html_route():
    _assert_page(client.get("/track.html?sessionId=abcdefghijklmnop1234"))


def test_track_path_route():
    _assert_page(client.get("/track/abcdefghijklmnop1234"))


def test_static_copy_matches_web_copy():
    assert STATIC_PAGE.read_bytes() == WEB_PAGE.read_bytes(), (
        "backend/app/static/track.html drifted from web/track.html; copy web/track.html over it"
    )


def test_page_has_no_secrets_or_dead_endpoints():
    html = STATIC_PAGE.read_text(encoding="utf-8")
    assert not re.search(r"AIza[0-9A-Za-z_-]{20,}", html)
    assert not re.search(r"(secret|private_key|service_account|password)", html, re.I)
    assert "/gps/session" not in html and "/gps/ping" not in html
