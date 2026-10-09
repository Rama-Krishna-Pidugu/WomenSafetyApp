"""Scheduled-Lambda entrypoint for the journey watchdog (EventBridge rate(1 minute)).

Deployed from the same container image as the API with CMD override
``app.workers.watchdog_lambda.handler``; see deployment/watchdog-lambda.md.
"""
import json
from typing import Any, Dict

from app.core.logging import logger


def handler(event: Any = None, context: Any = None) -> Dict[str, Any]:
    from app.core.firebase import initialize_firebase
    from app.workers.journey_watchdog import run_watchdog

    try:
        initialize_firebase()
    except Exception as err:  # noqa: BLE001 - pushes degrade to dev/mock mode, sweep still runs
        logger.warning(f"watchdog: firebase init failed: {err}")
    summary = run_watchdog()
    logger.info("watchdog summary " + json.dumps(summary))
    return {"ok": True, **summary}
