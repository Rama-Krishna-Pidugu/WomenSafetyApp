/** Client for module 11 (risk zones). Aggregate, k-anonymous data only. */
// lazy: keeps screens that merely import this module free of the auth stack at load time
const apiClient = {
  get: (...a: any[]) => require('../../api/apiClient').apiClient.get(...a),
};

export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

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

export interface RiskZones {
  cells: RiskCell[];
  count: number;
  truncated: boolean;
  insufficient_data: boolean;
  message?: string | null;
  at: string;
  method: string;
  sources_unavailable: string[];
}

export interface RiskScore {
  score: number;
  level: RiskLevel;
  insufficient_data: boolean;
  reasons: string[];
}

/** ISO-8601 with the device's UTC offset so the server applies the local hour (night = 21-05). */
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
    const res = await apiClient.get('/api/v1/risk/score', { params: { lat, lng, at: at ? localIso(at) : undefined } });
    return res.data;
  },
};
