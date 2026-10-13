import os
from pathlib import Path
from typing import Optional

try:
    from pydantic_settings import BaseSettings
    from pydantic import field_validator
except ImportError:
    try:
        from pydantic import BaseSettings  # Fallback for Pydantic v1
        from pydantic import validator

        def field_validator(*fields, mode=None, **kwargs):
            return validator(*fields, pre=(mode == "before"), **kwargs)
    except ImportError:
        from pydantic import BaseModel as BaseSettings  # Fallback for standard Pydantic

        def field_validator(*fields, mode=None, **kwargs):
            def decorator(func):
                return func
            return decorator

BASE_DIR = Path(__file__).resolve().parent.parent.parent

class Settings(BaseSettings):
    PROJECT_NAME: str = "Aegis AI Women Safety Backend"
    VERSION: str = "1.0.0"
    API_V1_STR: str = "/api/v1"
    DEBUG: bool = False
    APP_SESSION_SECRET: Optional[str] = None
    
    # Firebase
    FIREBASE_PROJECT_ID: Optional[str] = "women-safety-3d446"
    FIREBASE_STORAGE_BUCKET: Optional[str] = "women-safety-3d446.appspot.com"
    FIREBASE_SERVICE_ACCOUNT_PATH: str = "credentials/firebase-service-account.json"
    # Set in serverless environments (e.g. Lambda) instead of shipping a credentials file in the
    # deployment package: the raw service-account JSON content, as a single-line string.
    FIREBASE_SERVICE_ACCOUNT_JSON: Optional[str] = None
    
    # Database
    DATABASE_URL: str = "sqlite:///./women_safety.db"
    SUPABASE_URL: Optional[str] = None
    SUPABASE_KEY: Optional[str] = None
    # S3 evidence storage. All optional: without AWS keys boto3 uses its default credential chain
    # (env, shared config, IAM role). Evidence endpoints return 503 while S3_BUCKET is unset.
    S3_BUCKET: Optional[str] = None
    AWS_REGION: Optional[str] = None
    AWS_ACCESS_KEY_ID: Optional[str] = None
    AWS_SECRET_ACCESS_KEY: Optional[str] = None
    AWS_SESSION_TOKEN: Optional[str] = None
    S3_PRESIGN_EXPIRES_SECONDS: int = 900
    # Optional SSE-KMS: when set, uploads use ServerSideEncryption=aws:kms with this CMK (id/ARN/alias).
    S3_KMS_KEY_ID: Optional[str] = None
    # Stable public origin used to build tracking links (e.g. https://api.example.com). Changeable
    # via env without an app rebuild; falls back to the request origin when unset.
    PUBLIC_BASE_URL: Optional[str] = None
    # Gemini proxy (POST /ai/chat). The key stays server-side and is never logged or returned.
    GEMINI_API_KEY: Optional[str] = None
    GEMINI_MODEL: str = "gemini-2.0-flash"
    # Comma-separated Firebase UIDs treated as admins (in addition to the admin_users table).
    ADMIN_UIDS: Optional[str] = None
    # Sentry Error Tracking
    SENTRY_DSN: Optional[str] = None
    SENTRY_TRACES_SAMPLE_RATE: float = 0.1
    # Browser-side Sentry project for the web admin console (public by design; errors only).
    ADMIN_WEB_SENTRY_DSN: Optional[str] = None
    ADMIN_WEB_ENV: str = "production"

    model_config = {
        "env_file": ".env",
        "env_file_encoding": "utf-8",
        "extra": "ignore"
    }

    @property
    def absolute_firebase_credentials_path(self) -> Path:
        path = Path(self.FIREBASE_SERVICE_ACCOUNT_PATH)
        if not path.is_absolute():
            return BASE_DIR / path
        return path

    @field_validator("DEBUG", mode="before")
    @classmethod
    def parse_debug(cls, value):
        if isinstance(value, str):
            normalized = value.strip().lower()
            if normalized in {"release", "prod", "production", "false", "0", "no", "off"}:
                return False
            if normalized in {"debug", "dev", "development", "true", "1", "yes", "on"}:
                return True
        return value

settings = Settings()


# Safe Journey default thresholds (see docs/superpowers/specs/2026-10-09-safe-journey-design.md).
# Each can be overridden server-wide with env JOURNEY_<KEY upper> (e.g. JOURNEY_CORRIDOR_M=150) and
# per journey via the request's `thresholds` (validated and clamped in app/services/journey_service.py).
JOURNEY_DEFAULTS = {
    "corridor_m": 120,
    "off_route_hold_s": 45,
    "regress_m": 150,
    "regress_window_s": 90,
    "stationary_min": 5,
    "stationary_far_m": 200,
    "eta_grace_min": 10,
    "prompt_timeout_s": 45,
    "sos_countdown_s": 5,
    "min_accuracy_m": 50,
    "ping_interval_s": 15,
    "watchdog_no_contact_min": 5,
    "watchdog_overdue_min": 10,
    "arrival_radius_m": 60,
}


def get_journey_defaults() -> dict:
    """JOURNEY_DEFAULTS with optional env overrides."""
    out = dict(JOURNEY_DEFAULTS)
    for key in JOURNEY_DEFAULTS:
        raw = os.environ.get(f"JOURNEY_{key.upper()}")
        if raw is None or not raw.strip():
            continue
        try:
            out[key] = int(float(raw))
        except (TypeError, ValueError):
            continue
    return out
