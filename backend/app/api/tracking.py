"""Public, unauthenticated live-tracking web page.

Serves the static shell at ``/track.html?sessionId=<id>`` and ``/track/<id>``. The page
itself reads the live location straight from Firebase Realtime Database
(``tracking_sessions/<id>``, publicly readable by unguessable id), so this route never
touches user data. The HTML is a copy of ``web/track.html`` (a pytest guards against drift).
"""
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import HTMLResponse, RedirectResponse

from app.api.admin_web import _TRACK_CSP

router = APIRouter(tags=["tracking"], include_in_schema=False)

TRACK_HTML_PATH = Path(__file__).resolve().parent.parent / "static" / "track.html"

_SECURITY_HEADERS = {
    "Content-Security-Policy": _TRACK_CSP,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
}


def _page() -> HTMLResponse:
    return HTMLResponse(TRACK_HTML_PATH.read_text(encoding="utf-8"), headers=_SECURITY_HEADERS)


@router.get("/track.html")
async def track_page() -> HTMLResponse:
    return _page()


@router.get("/track/{session_id}")
async def track_page_by_id(session_id: str) -> HTMLResponse:  # noqa: ARG001 - id is read client-side from the path
    return _page()


_NOT_FOUND_HTML = (
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">"
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
    "<title>Link expired</title></head><body style=\"font-family:sans-serif;padding:2rem\">"
    "<h1>This tracking link is not available</h1>"
    "<p>It may have expired or the journey has ended.</p></body></html>"
)


@router.get("/t/{code}")
async def short_link(code: str, request: Request):
    """Public stable short link -> 302 to the live tracking page on the CURRENT base URL."""
    from urllib.parse import quote

    from app.core.logging import logger
    from app.repositories.tracking_link_repository import TrackingLinkRepository
    from app.services.base_url import resolve_base_url

    try:
        row = TrackingLinkRepository().resolve(code)
    except Exception as err:  # noqa: BLE001 - store down: same page, no detail leaked
        logger.error(f"short link lookup failed: {err}")
        row = None
    if not row:
        return HTMLResponse(_NOT_FOUND_HTML, status_code=404, headers=_SECURITY_HEADERS)
    target = f"{resolve_base_url(request)}/track.html?sessionId={quote(row['session_id'], safe='')}"
    return RedirectResponse(target, status_code=302, headers=_SECURITY_HEADERS)
