"""Scheduled-Lambda entrypoint for the journey watchdog (EventBridge rate(1 minute)).

Deployed from the same container image as the API with CMD override
``app.workers.watchdog_lambda.handler``; see deployment/watchdog-lambda.md.
"""
import json
from typing import Any, Dict

import sentry_sdk

from app.core.logging import logger
from app.core.sentry_setup import init_sentry

# This entrypoint never imports app.main, so Sentry must be initialised here.
init_sentry()


def handler(event: Any = None, context: Any = None) -> Dict[str, Any]:
    from app.core.firebase import initialize_firebase
    from app.workers.journey_watchdog import run_watchdog

    try:
        initialize_firebase()
    except Exception as err:  # noqa: BLE001 - pushes degrade to dev/mock mode, sweep still runs
        logger.warning(f"watchdog: firebase init failed: {err}")
    try:
        summary = run_watchdog()
        # Close SOS incidents nobody has touched for SOS_STALE_MINUTES so a forgotten or crashed SOS does not
        # stay 'active' on the admin board forever. Best effort: it must never fail the journey sweep.
        try:
            from app.repositories.incident_repository import IncidentRepository

            summary["stale_incidents_closed"] = len(IncidentRepository().close_stale_incidents())
        except Exception as err:  # noqa: BLE001
            logger.warning(f"watchdog: stale incident cleanup failed: {err}")
        logger.info("watchdog summary " + json.dumps(summary))
        return {"ok": True, **summary}
    except Exception:
        sentry_sdk.capture_exception()
        raise
    finally:
        sentry_sdk.flush(timeout=2)
