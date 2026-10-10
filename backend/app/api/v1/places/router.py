from typing import Optional, List

from fastapi import APIRouter, Depends, Query

from app.core.security import get_current_firebase_uid

from app.schemas.places import NearbyPlacesResponse, SafeRoutesResponse
from app.services.places_service import find_nearby_places
from app.services.place_search_service import search_places
from app.services.safe_route_service import get_safe_routes

router = APIRouter(
    prefix="/places",
    tags=["Live Places & Safe Routes"],
    dependencies=[Depends(get_current_firebase_uid)],
)


@router.get("/nearby", response_model=NearbyPlacesResponse)
async def nearby_safe_places(
    lat: float = Query(..., ge=-90, le=90, description="Latitude of the user"),
    lng: float = Query(..., ge=-180, le=180, description="Longitude of the user"),
    radius_m: int = Query(8000, ge=100, le=25000),
    kinds: Optional[str] = Query(
        None,
        description="Comma separated: police,hospital,shelter,pharmacy,fire_station,atm,store,ambulance,women_support,ngo,transport",
    ),
    limit: int = Query(12, ge=1, le=200),
    per_kind_cap: Optional[int] = Query(None, ge=1, le=40, description="Max places returned per kind"),
) -> NearbyPlacesResponse:
    """Real-time nearest safe facilities from OpenStreetMap (live query)."""
    selected: Optional[List[str]] = None
    if kinds:
        selected = [kind.strip() for kind in kinds.split(",") if kind.strip()]
    return await find_nearby_places(lat, lng, radius_m, selected, limit, per_kind_cap)


@router.get("/safe-routes", response_model=SafeRoutesResponse)
async def safe_route_suggestions(
    origin_lat: float = Query(..., ge=-90, le=90),
    origin_lng: float = Query(..., ge=-180, le=180),
    dest_lat: float = Query(..., ge=-90, le=90),
    dest_lng: float = Query(..., ge=-180, le=180),
    max_routes: int = Query(3, ge=1, le=3),
    destination_name: Optional[str] = Query(None, max_length=120),
) -> SafeRoutesResponse:
    """Real road routes (OSRM) ranked by corridor safety score."""
    return await get_safe_routes(
        origin_lat,
        origin_lng,
        dest_lat,
        dest_lng,
        max_routes=max_routes,
        destination_name=destination_name,
    )


@router.get("/search")
async def search_destination(
    q: str = Query(..., min_length=2, max_length=120),
    lat: Optional[float] = Query(None, ge=-90, le=90),
    lng: Optional[float] = Query(None, ge=-180, le=180),
    limit: int = Query(8, ge=1, le=15),
) -> dict:
    """Destination search for Safe Journey (geocoding, biased towards the user's position)."""
    return {"places": await search_places(q, lat, lng, limit)}
