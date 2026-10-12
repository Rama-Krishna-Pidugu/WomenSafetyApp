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
