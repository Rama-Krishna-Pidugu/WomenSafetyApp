from fastapi import APIRouter

from app.core.firebase import get_firebase_app
from app.core.logging import logger
from app.schemas.health import HealthCheckResponse

router = APIRouter(prefix="/health", tags=["Health & Status Checks"])


def _database_status() -> str:
    """Real reachability check (one tiny read), not a hardcoded 'online'."""
    try:
        from app.repositories.incident_repository import get_client

        get_client().table("users").select("id").limit(1).execute()
        return "online"
    except Exception as err:  # noqa: BLE001 - report, never raise from a health probe
        logger.warning(f"health: database check failed: {err}")
        return "unreachable"


@router.get("", response_model=HealthCheckResponse)
def health_check():
    firebase_app = get_firebase_app()
    database = _database_status()
    return HealthCheckResponse(
        status="healthy" if database == "online" else "degraded",
        service="Aegis AI Women Safety Modular Monolith",
        version="1.0.0",
        firebase_connected=bool(firebase_app),
        details={
            "database": database,
            "firebase_admin": "initialized" if firebase_app else "not_configured",
        },
    )
