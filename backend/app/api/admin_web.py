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
        "img-src 'self' data: https://*.amazonaws.com https://*.tile.openstreetmap.org",
        "connect-src 'self' https://*.ingest.sentry.io https://*.ingest.us.sentry.io https://*.firebaseio.com",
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


@router.get("/admin-console/admin-timeline.js")
async def admin_timeline_js() -> Response:
    return PlainTextResponse(
        (STATIC / "admin-timeline.js").read_text(encoding="utf-8"), media_type="application/javascript", headers=_HEADERS
    )


@router.get("/admin-console/admin-timeline.css")
async def admin_timeline_css() -> Response:
    return PlainTextResponse(
        (STATIC / "admin-timeline.css").read_text(encoding="utf-8"), media_type="text/css", headers=_HEADERS
    )
