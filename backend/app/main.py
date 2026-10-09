import os

import sentry_sdk
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from contextlib import asynccontextmanager

from app.core.config import settings
from app.core.logging import logger
from app.core.firebase import initialize_firebase
from app.db.base import Base
from app.db.session import engine
from app.api import api_v1_router
from app.api.tracking import router as tracking_router
from app.middleware import RequestLoggingMiddleware

if settings.SENTRY_DSN:
    sentry_sdk.init(
        dsn=settings.SENTRY_DSN,
        send_default_pii=False,
        traces_sample_rate=settings.SENTRY_TRACES_SAMPLE_RATE,
    )
    logger.info("Sentry SDK initialized successfully.")

@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("Initializing Aegis Modular Monolith Backend...")
    try:
        Base.metadata.create_all(bind=engine)
        logger.info("Database ORM tables created/verified successfully.")
    except Exception as err:
        logger.warning(f"Database table creation warning: {err}")

    initialize_firebase()
    yield
    logger.info("Shutting down Aegis Modular Monolith Backend...")

app = FastAPI(
    title=settings.PROJECT_NAME,
    version=settings.VERSION,
    description="Production-Ready Modular Monolith FastAPI Backend for AI Women Safety App.",
    openapi_url=f"{settings.API_V1_STR}/openapi.json",
    docs_url="/docs",
    redoc_url="/redoc",
    lifespan=lifespan
)

app.add_middleware(RequestLoggingMiddleware)

DEFAULT_CORS_ORIGINS = [
    "http://localhost:8081",
    "http://localhost:19006",
    "http://localhost:3000",
    "http://127.0.0.1:8081",
]


def get_cors_origins() -> list:
    """CORS_ORIGINS env var: comma-separated explicit origins. Defaults to localhost dev origins."""
    raw = os.environ.get("CORS_ORIGINS", "")
    origins = [o.strip().rstrip("/") for o in raw.split(",") if o.strip()]
    return origins or list(DEFAULT_CORS_ORIGINS)


_cors_origins = get_cors_origins()
# A wildcard origin must never be combined with credentials.
_cors_allow_credentials = "*" not in _cors_origins

app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins,
    allow_credentials=_cors_allow_credentials,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "Accept"],
)

app.include_router(api_v1_router, prefix=settings.API_V1_STR)
app.include_router(tracking_router)

if settings.DEBUG:
    @app.get("/sentry-debug")
    async def trigger_error():
        zero = int("0")
        division_by_zero = 1 / zero
        return {"result": division_by_zero}

@app.get("/")
async def root():
    return {
        "title": settings.PROJECT_NAME,
        "version": settings.VERSION,
        "status": "online",
        "docs": "/docs",
        "health": f"{settings.API_V1_STR}/health"
    }

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("app.main:app", host="0.0.0.0", port=8000, reload=True)
