"""Web admin console shell, served at ``/admin-console``.

The page is static and holds no data: it signs in through ``/api/v1/auth/login`` and then calls
the admin-only ``/api/v1/admin/*`` API, which enforces admin access and writes the audit log.
Served with a strict CSP (no inline script, only this origin + the Sentry CDN/ingest + S3 images).
"""
from html import escape
from pathlib import Path

from fastapi import APIRouter
from fastapi.responses import HTMLResponse, PlainTextResponse, Response

from app.core.config import settings

router = APIRouter(tags=["admin-web"], include_in_schema=False)

STATIC = Path(__file__).resolve().parent.parent / "static"

_CSP = "; ".join(
    [
        "default-src 'none'",
        "script-src 'self' https://browser.sentry-cdn.com https://unpkg.com",
        "style-src 'self' https://unpkg.com",
        "img-src 'self' data: https://*.amazonaws.com https://tile.openstreetmap.org https://*.tile.openstreetmap.org",
        "connect-src 'self' https://*.ingest.sentry.io https://*.ingest.us.sentry.io",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
    ]
)
_HEADERS = {
    "Cache-Control": "no-store",
    "Content-Security-Policy": _CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
}


def _html() -> HTMLResponse:
    page = (STATIC / "admin.html").read_text(encoding="utf-8")
    page = page.replace("__SENTRY_DSN__", escape(settings.ADMIN_WEB_SENTRY_DSN or "", quote=True))
    page = page.replace("__SENTRY_ENV__", escape(settings.ADMIN_WEB_ENV, quote=True))
    return HTMLResponse(page, headers=_HEADERS)


@router.get("/admin-console")
@router.get("/admin-console/")
async def admin_console() -> HTMLResponse:
    return _html()


@router.get("/admin-console/admin.js")
async def admin_js() -> Response:
    return PlainTextResponse(
        (STATIC / "admin.js").read_text(encoding="utf-8"), media_type="application/javascript", headers=_HEADERS
    )


@router.get("/admin-console/admin.css")
async def admin_css() -> Response:
    return PlainTextResponse(
        (STATIC / "admin.css").read_text(encoding="utf-8"), media_type="text/css", headers=_HEADERS
    )


def _asset(name: str, media_type: str, headers: dict) -> Response:
    return PlainTextResponse((STATIC / name).read_text(encoding="utf-8"), media_type=media_type, headers=headers)


# Admin panel scripts / styles (name -> media type). Each is served at /admin-console/<name>.
_ADMIN_ASSETS = {
    "admin-timeline.js": "application/javascript",
    "admin-timeline.css": "text/css",
    "admin-charts.js": "application/javascript",
    "admin-analytics.js": "application/javascript",
    "admin-hotspots.js": "application/javascript",
    "admin-response.js": "application/javascript",
    "admin-contacts.js": "application/javascript",
    "admin-health.js": "application/javascript",
}


def _register_admin_asset(name: str, media_type: str) -> None:
    async def _serve() -> Response:
        return _asset(name, media_type, _HEADERS)

    router.add_api_route(f"/admin-console/{name}", _serve, methods=["GET"], name=f"admin_asset_{name}")


for _name, _type in _ADMIN_ASSETS.items():
    _register_admin_asset(_name, _type)

# Public tracking page assets (no auth). Same CSP as vercel.json for /track.html.
_TRACK_CSP = "; ".join(
    [
        "default-src 'none'",
        "script-src 'self' https://unpkg.com",
        "style-src 'self' https://unpkg.com",
        "img-src 'self' data: blob: https://unpkg.com https://tile.openstreetmap.org https://*.tile.openstreetmap.org",
        "connect-src 'self'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
    ]
)
_TRACK_HEADERS = {**_HEADERS, "Content-Security-Policy": _TRACK_CSP}


@router.get("/track.css")
async def track_css() -> Response:
    return _asset("track.css", "text/css", _TRACK_HEADERS)


@router.get("/track.js")
async def track_js() -> Response:
    return _asset("track.js", "application/javascript", _TRACK_HEADERS)
