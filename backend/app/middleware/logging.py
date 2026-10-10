import re
import time

from fastapi import Request
from starlette.background import BackgroundTask, BackgroundTasks
from starlette.middleware.base import BaseHTTPMiddleware

from app.core.config import settings
from app.core.logging import logger
from app.services.system_log import PATH_MODULES, client_ip, log_event

MUTATING = {"POST", "PUT", "PATCH", "DELETE"}
# Reads that touch sensitive data are audited too (who looked at what, and when).
AUDITED_READ_MODULES = {"face", "evidence", "me", "risk"}
_ID = re.compile(r"^(?:[0-9a-fA-F]{8}-[0-9a-fA-F-]{27}|[0-9]{3,}|[A-Za-z0-9_-]{20,})$")


def _audit_target(request: Request):
    """(module, event, data) for requests that belong in the activity log, else None."""
    prefix = settings.API_V1_STR.rstrip("/") + "/"
    path = request.url.path
    if not path.startswith(prefix):
        return None
    segments = [s for s in path[len(prefix):].split("/") if s]
    if not segments or segments[0] not in PATH_MODULES:
        return None
    first = segments[0]
    if request.method not in MUTATING and first not in AUDITED_READ_MODULES:
        return None
    # Never log ids/tokens from the path: normalise them.
    shown = "/".join("{id}" if _ID.match(s) else s for s in segments)
    return PATH_MODULES[first], f"API_{request.method}", {"route": f"/{shown}"}


class RequestLoggingMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        start_time = time.time()
        response = await call_next(request)
        process_time = (time.time() - start_time) * 1000
        logger.info(
            f"HTTP {request.method} {request.url.path} -> Status {response.status_code} ({process_time:.2f}ms)"
        )

        uid = getattr(request.state, "uid", None)
        target = _audit_target(request) if uid else None
        if target:
            module, event, data = target
            level = "INFO" if response.status_code < 400 else "WARN"
            data = {**data, "status": response.status_code}
            # Written after the response is sent so logging never slows the SOS path.
            task = BackgroundTask(
                log_event, module, event, user_id=uid, actor=uid, level=level, data=data, ip=client_ip(request)
            )
            if response.background is None:
                response.background = task
            else:
                tasks = BackgroundTasks()
                tasks.tasks.append(response.background)
                tasks.tasks.append(task)
                response.background = tasks
        return response
