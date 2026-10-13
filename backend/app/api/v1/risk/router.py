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
    include_simulated: bool = Query(False, description="Optionally include separate simulated benchmark zones"),
    _uid: str = Depends(get_current_firebase_uid),
):
    try:
        return risk.zones(lat, lng, radius_km, at, include_simulated=include_simulated)
    except risk.RiskInputError as err:
        raise _bad(err)


@router.get("/simulated-zones")
async def get_simulated_zones(
    lat: float = Query(..., ge=-90, le=90),
    lng: float = Query(..., ge=-180, le=180),
    radius_km: float = Query(50.0, gt=0, le=500.0, description="Search radius in km for regional benchmark zones"),
    _uid: str = Depends(get_current_firebase_uid),
):
    """Retrieve simulated benchmark regional risk zones (completely separated from verified reports)."""
    try:
        return risk.simulated_zones(lat, lng, radius_km)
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


@router.get("/nearby-incidents")
async def get_nearby_incidents(
    lat: float = Query(..., ge=-90, le=90),
    lng: float = Query(..., ge=-180, le=180),
    radius_km: float = Query(3.0, gt=0, le=risk.MAX_RADIUS_KM),
    limit: int = Query(20, ge=1, le=100),
    _uid: str = Depends(get_current_firebase_uid),
):
    """Retrieve anonymized, privacy-preserved nearby safety incidents and community reports."""
    try:
        items = risk.nearby_incidents(lat, lng, radius_km, limit)
        return {
            "incidents": items,
            "count": len(items),
            "lat": lat,
            "lng": lng,
            "radius_km": radius_km,
        }
    except risk.RiskInputError as err:
        raise _bad(err)


@router.post("/predict")
async def post_predict(
    payload: dict,
    _uid: str = Depends(get_current_firebase_uid),
):
    """Calculate AI-assisted risk prediction with multi-factor breakdown and data confidence."""
    try:
        lat = float(payload.get("lat"))
        lng = float(payload.get("lng"))
        radius_km = float(payload.get("radius_km", 2.0))
        at = payload.get("at")
        return risk.predict(lat, lng, radius_km, at)
    except (TypeError, ValueError) as err:
        raise HTTPException(status_code=400, detail=f"Invalid prediction request parameters: {err}")
    except risk.RiskInputError as err:
        raise _bad(err)

