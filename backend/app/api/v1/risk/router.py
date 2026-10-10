"""Module 11 - risk zone prediction (aggregate, k-anonymous; see services/risk_zone_service.py)."""
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query

from app.core.security import get_current_firebase_uid
from app.services import risk_zone_service as risk

router = APIRouter(prefix="/risk", tags=["Risk Zone Prediction"])


def _bad(err: risk.RiskInputError) -> HTTPException:
    return HTTPException(status_code=400, detail=str(err))


@router.get("/zones")
async def get_zones(
    lat: float = Query(..., ge=-90, le=90),
    lng: float = Query(..., ge=-180, le=180),
    radius_km: float = Query(2.0, gt=0, le=risk.MAX_RADIUS_KM),
    at: Optional[str] = Query(None, max_length=40, description="ISO-8601 time to evaluate (default now)"),
    _uid: str = Depends(get_current_firebase_uid),
):
    try:
        return risk.zones(lat, lng, radius_km, at)
    except risk.RiskInputError as err:
        raise _bad(err)


@router.get("/score")
async def get_score(
    lat: float = Query(..., ge=-90, le=90),
    lng: float = Query(..., ge=-180, le=180),
    at: Optional[str] = Query(None, max_length=40),
    _uid: str = Depends(get_current_firebase_uid),
):
    try:
        return risk.score(lat, lng, at)
    except risk.RiskInputError as err:
        raise _bad(err)


@router.get("/route-score")
async def get_route_score(
    points: str = Query(..., max_length=4000, description="'lat,lng;lat,lng;...' (2-100 points)"),
    at: Optional[str] = Query(None, max_length=40),
    _uid: str = Depends(get_current_firebase_uid),
):
    try:
        return risk.route_score(risk.parse_polyline(points), at)
    except risk.RiskInputError as err:
        raise _bad(err)
