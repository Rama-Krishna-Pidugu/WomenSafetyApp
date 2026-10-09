"""Public, unauthenticated live-tracking web page.

Serves the static shell at ``/track.html?sessionId=<id>`` and ``/track/<id>``. The page
itself reads the live location straight from Firebase Realtime Database
(``tracking_sessions/<id>``, publicly readable by unguessable id), so this route never
touches user data. The HTML is a copy of ``web/track.html`` (a pytest guards against drift).
"""
from pathlib import Path

from fastapi import APIRouter
from fastapi.responses import HTMLResponse

router = APIRouter(tags=["tracking"], include_in_schema=False)

TRACK_HTML_PATH = Path(__file__).resolve().parent.parent / "static" / "track.html"

_SECURITY_HEADERS = {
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
