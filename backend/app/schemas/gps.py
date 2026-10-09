from pydantic import BaseModel, Field
from typing import Optional

class GeofenceCheckRequest(BaseModel):
    current_lat: float
    current_lng: float
    center_lat: float
    center_lng: float
    radius_meters: float = Field(500.0, gt=0, le=100000)
    zone_name: Optional[str] = Field(None, max_length=100)

class GeofenceCheckResponse(BaseModel):
    is_inside: bool
    distance_meters: float
    zone_name: Optional[str] = "Safe Zone"
