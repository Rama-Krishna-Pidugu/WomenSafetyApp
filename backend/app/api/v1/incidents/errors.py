from fastapi import HTTPException, status

from app.core.logging import logger
from app.repositories.incident_repository import StoreNotConfigured


def to_http_error(err: Exception, action: str) -> HTTPException:
    """Map a persistence failure to an HTTP error without leaking internals.

    503 when Supabase is not configured, otherwise a generic 500 (details only go to the log).
    """
    if isinstance(err, StoreNotConfigured):
        return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Supabase not configured")
    logger.error(f"{action} failed: {err}", exc_info=True)
    return HTTPException(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=f"Failed to {action}"
    )
