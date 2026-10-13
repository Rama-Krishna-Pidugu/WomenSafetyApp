"""Schemas for Module 11 (Risk Zone Prediction)."""
from typing import Any, Dict, List, Literal, Optional
from pydantic import BaseModel, Field

RiskLevelType = Literal["LOW", "MEDIUM", "HIGH", "CRITICAL"]
RiskCategoryType = Literal["Safe Zone", "Moderate Risk", "High Risk", "Crime Hotspot"]


class RiskPredictRequest(BaseModel):
    lat: float = Field(..., ge=-90, le=90, description="Latitude")
    lng: float = Field(..., ge=-180, le=180, description="Longitude")
    radius_km: Optional[float] = Field(2.0, gt=0, le=10.0, description="Evaluation radius in km")
    at: Optional[str] = Field(None, max_length=40, description="Optional ISO-8601 evaluation timestamp")


class NearbyIncidentItem(BaseModel):
    id: str
    kind: str
    report_type: str
    title: str
    description: Optional[str] = None
    status: str
    approx_lat: float
    approx_lng: float
    distance_km: float
    created_at: str


class NearbyIncidentsResponse(BaseModel):
    incidents: List[NearbyIncidentItem]
    count: int
    lat: float
    lng: float
    radius_km: float


class RiskPredictionResponse(BaseModel):
    lat: float
    lng: float
    score: float
    category: RiskCategoryType
    level: RiskLevelType
    confidence: float
    insufficient_data: bool
    summary: str
    reasons: List[str]
    factors: Dict[str, Any]
    signals: Dict[str, int]
    data_freshness: str
    categories_reference: Dict[str, Any]


class SimulatedRiskZoneItem(BaseModel):
    id: str
    region_name: str
    is_simulated: bool = True
    source: str
    boundary_type: str
    is_approximate_boundary: bool = True
    disclaimer: str
    boundary_limitation_note: str
    center_lat: float
    center_lng: float
    bounds: Dict[str, float]
    total_incidents: int
    avg_severity: float
    dominant_crime_type: Optional[str] = None
    crime_breakdown: Dict[str, int] = Field(default_factory=dict)
    source_breakdown: Dict[str, int] = Field(default_factory=dict)
    mean_population_density: Optional[float] = None
    mean_socio_econ_index: Optional[float] = None
    risk_score: float
    risk_level: RiskLevelType
    reasons: List[str] = Field(default_factory=list)


class SimulatedRiskZonesResponse(BaseModel):
    zones: List[SimulatedRiskZoneItem]
    count: int
    is_simulated: bool = True
    disclaimer: str
    boundary_source_limitation: str

