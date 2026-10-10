from pydantic import BaseModel, Field
from typing import Optional, List


class NearbyPlace(BaseModel):
    id: str
    kind: str
    name: str
    lat: float
    lng: float
    distance_m: int
    address: Optional[str] = None
    phone: Optional[str] = None
    open_24h: Optional[bool] = None
    emergency: Optional[bool] = None
    opening_hours: Optional[str] = None
    website: Optional[str] = None
    operator: Optional[str] = None


class NearbyPlacesResponse(BaseModel):
    source: str
    kinds: List[str]
    radius_m: int
    fetched_at: str
    places: List[NearbyPlace]


class SafeRouteOption(BaseModel):
    id: str
    label: str
    detail: str
    risk: str = Field(..., description="low | medium | high")
    score: float = Field(..., ge=0, le=100)
    distance_m: int
    duration_s: int
    poi_count: int
    detour_ratio: float
    reasons: List[str]
    points: List[List[float]] = Field(..., description="[lat, lng] polyline")


class SafeRoutesResponse(BaseModel):
    source: str
    fetched_at: str
    straight_distance_m: int
    routes: List[SafeRouteOption]
    poi_source_count: Optional[int] = None
    note: Optional[str] = None
