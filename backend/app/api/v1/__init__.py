from fastapi import APIRouter

from app.api.v1.auth import router as auth_router
from app.api.v1.users import router as users_router
from app.api.v1.emergency import router as emergency_router
from app.api.v1.guardians import router as guardians_router
from app.api.v1.safety_circle import router as safety_circle_router
from app.api.v1.gps import router as gps_router
from app.api.v1.notifications import router as notifications_router
from app.api.v1.evidence import router as evidence_router
from app.api.v1.incidents import router as incidents_router
from app.api.v1.devices import router as devices_router
from app.api.v1.health import router as health_router
from app.api.v1.reports import router as reports_router
from app.api.v1.face.router import router as face_router
from app.api.v1.places import router as places_router
from app.api.v1.ai import router as ai_router
from app.api.v1.journeys import router as journeys_router
from app.api.v1.behavior import router as behavior_router
from app.api.v1.tracking_links import router as tracking_links_router
from app.api.v1.tracking_live import router as tracking_live_router
from app.api.v1.admin import router as admin_router
from app.api.v1.privacy import router as privacy_router
from app.api.v1.admin.timeline import router as admin_timeline_router
from app.api.v1.fake_call import router as fake_call_router

from app.api.v1.risk import router as risk_router

api_v1_router = APIRouter()
api_v1_router.include_router(risk_router)

api_v1_router.include_router(auth_router)
api_v1_router.include_router(users_router)
api_v1_router.include_router(emergency_router)
api_v1_router.include_router(guardians_router)
api_v1_router.include_router(safety_circle_router)
api_v1_router.include_router(gps_router)
api_v1_router.include_router(notifications_router)
api_v1_router.include_router(evidence_router)
api_v1_router.include_router(incidents_router)
api_v1_router.include_router(devices_router)
api_v1_router.include_router(health_router)
api_v1_router.include_router(reports_router)
api_v1_router.include_router(face_router)
api_v1_router.include_router(places_router)
api_v1_router.include_router(ai_router)
api_v1_router.include_router(journeys_router)
api_v1_router.include_router(behavior_router)
api_v1_router.include_router(tracking_links_router)
api_v1_router.include_router(tracking_live_router)
api_v1_router.include_router(admin_router)
api_v1_router.include_router(privacy_router)
api_v1_router.include_router(admin_timeline_router)
api_v1_router.include_router(fake_call_router)

__all__ = ["api_v1_router"]

