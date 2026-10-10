import json
import re
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
WEB = REPO / "web"
CONFIG = json.loads((WEB / "vercel.json").read_text(encoding="utf-8"))
REWRITES = {r["source"]: r["destination"] for r in CONFIG["rewrites"]}


def _csp_for(source: str) -> str:
    for h in CONFIG["headers"]:
        if h["source"] == source:
            return next(x["value"] for x in h["headers"] if x["key"] == "Content-Security-Policy")
    raise AssertionError(f"no headers for {source}")


def test_rewrites_well_formed():
    for src, dest in REWRITES.items():
        assert src.startswith("/")
        assert re.match(r"^(https://[a-zA-Z0-9.-]+(/|$)|/)", dest), dest
        if dest.startswith("/"):
            assert (WEB / dest.lstrip("/")).exists(), dest


def test_public_routes_present_and_unauthenticated():
    assert REWRITES["/api/:path*"].endswith("/api/:path*")
    assert REWRITES["/t/:code"].endswith("/t/:code")
    assert REWRITES["/track/:id"] == "/track.html"
    assert CONFIG.get("cleanUrls") is False  # cleanUrls would 308 /track.html and break SMS links
    assert "redirects" not in CONFIG
    assert not any(s in ("/(.*)", "/:path*") for s in REWRITES)
    for h in CONFIG["headers"]:
        keys = {x["key"].lower() for x in h["headers"]}
        assert "authorization" not in keys and "www-authenticate" not in keys


def test_admin_csp_strict():
    for src in ("/admin-console", "/admin-console/:path*"):
        csp = _csp_for(src)
        assert "unsafe-inline" not in csp and "unsafe-eval" not in csp
        assert "default-src 'none'" in csp and "frame-ancestors 'none'" in csp
        assert "browser.sentry-cdn.com" in csp and "ingest.us.sentry.io" in csp


def test_track_csp_scoped():
    csp = _csp_for("/track.html")
    assert "firebaseio.com" in csp and "frame-ancestors 'none'" in csp
    assert "unsafe-eval" not in csp
    assert csp == _csp_for("/track/:id")


def test_admin_bundle_in_sync():
    r = subprocess.run([sys.executable, str(REPO / "backend" / "scripts" / "sync_web.py"), "--check"],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + "\nRun: python backend/scripts/sync_web.py"


def test_admin_index_has_dsn_and_absolute_assets():
    html = (WEB / "admin-console" / "index.html").read_text(encoding="utf-8")
    assert "__SENTRY" not in html
    assert 'content="https://' in html and "ingest.us.sentry.io" in html
    assert "/admin-console/admin.js" in html and "/admin-console/admin.css" in html


def test_track_copies_identical():
    assert (WEB / "track.html").read_bytes() == (REPO / "backend" / "app" / "static" / "track.html").read_bytes()


def test_admin_timeline_assets_in_bundle():
    for name in ("admin-timeline.js", "admin-timeline.css"):
        assert (WEB / "admin-console" / name).read_bytes() == (REPO / "backend" / "app" / "static" / name).read_bytes()
