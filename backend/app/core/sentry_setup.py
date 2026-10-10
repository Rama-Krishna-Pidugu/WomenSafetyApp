import os

import sentry_sdk

from app.core.config import settings


def init_sentry() -> None:
    """Initialise Sentry once per process; shared by the API and the scheduled Lambdas."""
    if not settings.SENTRY_DSN:
        return
    sentry_sdk.init(
        dsn=settings.SENTRY_DSN,
        send_default_pii=False,
        traces_sample_rate=settings.SENTRY_TRACES_SAMPLE_RATE,
        environment="production" if os.environ.get("AWS_LAMBDA_FUNCTION_NAME") else "development",
        server_name=os.environ.get("AWS_LAMBDA_FUNCTION_NAME") or None,
    )
