from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from contextlib import asynccontextmanager

from app.core.config import settings
from app.core.logging import logger
from app.core.firebase import initialize_firebase
from app.db.base import Base
from app.db.session import engine
from app.api import api_v1_router
from app.middleware import RequestLoggingMiddleware
import app.models  # noqa: F401  (registers every ORM model for create_all)

@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("Initializing Aegis Modular Monolith Backend...")
    try:
        Base.metadata.create_all(bind=engine)
        logger.info("Database ORM tables created/verified successfully.")
    except Exception as err:
        logger.warning(f"Database table creation warning: {err}")

    # Lightweight migration for databases created before the column existed
    # (create_all never alters existing tables).
    try:
        from sqlalchemy import text
        with engine.begin() as conn:
            conn.execute(
                text(
                    "ALTER TABLE tracking_sessions "
                    "ADD COLUMN is_sos BOOLEAN NOT NULL DEFAULT 0"
                )
            )
        logger.info("Migrated tracking_sessions: added is_sos column.")
    except Exception as err:  # column already present or table missing
        logger.info(f"is_sos migration skipped: {err}")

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

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(api_v1_router, prefix=settings.API_V1_STR)

from app.api.v1.gps.router import track_web_page

@app.get("/track/{session_id}")
async def external_track_page(session_id: str, request: Request):
    return await track_web_page(session_id, request)

@app.get("/track.html")
@app.get("/index.html")
@app.get("/web")
async def track_html_page(request: Request, sessionId: str | None = None):
    return await track_web_page(sessionId, request)

@app.get("/")
async def root(request: Request):
    return {
        "title": settings.PROJECT_NAME,
        "version": settings.VERSION,
        "status": "online",
        "docs": "/docs",
        "health": f"{settings.API_V1_STR}/health",
        "live_tracking": "/track/{session_id}",
    }

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("app.main:app", host="0.0.0.0", port=8000, reload=True)
