/**
 * Client for Module 11 (Risk Zone Prediction).
 * Provides aggregate, privacy-preserved risk assessments, contributing factors,
 * and anonymized nearby incident feeds.
 */

const apiClient = {
  get: (...a: any[]) => require('../../api/apiClient').apiClient.get(...a),
  post: (...a: any[]) => require('../../api/apiClient').apiClient.post(...a),
};

export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
export type RiskCategory = 'Safe Zone' | 'Moderate Risk' | 'High Risk' | 'Crime Hotspot';

export interface RiskCell {
  id: string;
  lat: number;
  lng: number;
  bounds: { south: number; west: number; north: number; east: number };
  score: number;
  level: RiskLevel;
  reasons: string[];
  signals: { incidents: number; reports: number; behavior: number };
}

export interface SimulatedRiskZone {
  id: string;
  region_name: string;
  is_simulated: boolean;
  source: string;
  boundary_type: string;
  is_approximate_boundary: boolean;
  disclaimer: string;
  boundary_limitation_note: string;
  center_lat: number;
  center_lng: number;
  bounds: { south: number; west: number; north: number; east: number };
  total_incidents: number;
  avg_severity: number;
  dominant_crime_type?: string;
  crime_breakdown?: Record<string, number>;
  source_breakdown?: Record<string, number>;
  mean_population_density?: number;
  mean_socio_econ_index?: number;
  risk_score: number;
  risk_level: RiskLevel;
  reasons?: string[];
  distance_km?: number;
}

export interface SimulatedRiskZonesResponse {
  zones: SimulatedRiskZone[];
  count: number;
  is_simulated: boolean;
  disclaimer: string;
  boundary_source_limitation: string;
}

export interface RiskZones {
  cells: RiskCell[];
  count: number;
  truncated: boolean;
  insufficient_data: boolean;
  message?: string | null;
  at: string;
  method: string;
  sources_used?: string[];
  sources_unavailable: string[];
  simulated_zones?: SimulatedRiskZone[];
}

export interface RiskScore {
  score: number;
  level: RiskLevel;
  insufficient_data: boolean;
  reasons: string[];
}

export interface FactorBreakdown {
  historical_crime: {
    sos_incidents: number;
    behavior_alerts: number;
    influence: string;
  };
  community_reports: {
    total_reports: number;
    report_types: Record<string, number>;
    influence: string;
  };
  time_of_day: {
    multiplier: number;
    period: string;
    notes: string[];
  };
  street_lighting: {
    reported_dark_zones: number;
    status: string;
  };
  population_density: {
    status: string;
    active_users_in_cell: number;
  };
  weather_conditions: {
    status: string;
    available: boolean;
  };
}

export interface RiskPrediction {
  lat: number;
  lng: number;
  score: number;
  category: RiskCategory;
  level: RiskLevel;
  confidence: number;
  insufficient_data: boolean;
  summary: string;
  reasons: string[];
  factors: FactorBreakdown;
  signals: { incidents: number; reports: number; behavior: number };
  data_freshness: string;
  categories_reference?: Record<string, any>;
}

export interface NearbyIncident {
  id: string;
  kind: string;
  report_type: string;
  title: string;
  description?: string;
  status: string;
  approx_lat: number;
  approx_lng: number;
  distance_km: number;
  created_at: string;
}

/** ISO-8601 with device's UTC offset so the server applies local hour. */
export function localIso(d: Date): string {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const p = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` +
    `${sign}${p(off / 60)}:${p(off % 60)}`
  );
}

export const riskApi = {
  async zones(lat: number, lng: number, radiusKm: number, at?: Date): Promise<RiskZones> {
    const res = await apiClient.get('/api/v1/risk/zones', {
      params: { lat, lng, radius_km: radiusKm, at: at ? localIso(at) : undefined },
    });
    return res.data;
  },

  async score(lat: number, lng: number, at?: Date): Promise<RiskScore> {
    const res = await apiClient.get('/api/v1/risk/score', {
      params: { lat, lng, at: at ? localIso(at) : undefined },
    });
    return res.data;
  },

  async predict(lat: number, lng: number, radiusKm = 2.0, at?: Date): Promise<RiskPrediction> {
    const res = await apiClient.post('/api/v1/risk/predict', {
      lat,
      lng,
      radius_km: radiusKm,
      at: at ? localIso(at) : undefined,
    });
    return res.data;
  },

  async getNearbyIncidents(lat: number, lng: number, radiusKm = 3.0, limit = 20): Promise<NearbyIncident[]> {
    const res = await apiClient.get('/api/v1/risk/nearby-incidents', {
      params: { lat, lng, radius_km: radiusKm, limit },
    });
    return res.data?.incidents || [];
  },

  async simulatedZones(lat: number, lng: number, radiusKm = 50.0): Promise<SimulatedRiskZonesResponse> {
    const res = await apiClient.get('/api/v1/risk/simulated-zones', {
      params: { lat, lng, radius_km: radiusKm },
    });
    return res.data;
  },
};
