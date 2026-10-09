"""Public base URL resolution for links sent to third parties (SMS / push)."""
from typing import Optional

from fastapi import Request

from app.core.config import settings


def configured_base_url() -> Optional[str]:
    raw = (settings.PUBLIC_BASE_URL or "").strip().rstrip("/")
    return raw or None


def resolve_base_url(request: Optional[Request]) -> str:
    """PUBLIC_BASE_URL if set, else the request origin honouring X-Forwarded-Proto/Host/Port."""
    configured = configured_base_url()
    if configured:
        return configured
    if request is None:
        return ""
    h = request.headers
    proto = (h.get("x-forwarded-proto") or request.url.scheme or "https").split(",")[0].strip()
    host = (h.get("x-forwarded-host") or h.get("host") or request.url.netloc).split(",")[0].strip()
    port = (h.get("x-forwarded-port") or "").split(",")[0].strip()
    if port and ":" not in host and not ((proto == "https" and port == "443") or (proto == "http" and port == "80")):
        host = f"{host}:{port}"
    return f"{proto}://{host}".rstrip("/")
