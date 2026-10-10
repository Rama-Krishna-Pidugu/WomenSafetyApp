/** Client for the incident timeline endpoints (module 19). Real backend data only. */
// lazy: keeps importers free of the auth stack at load time
const apiClient = {
  get: (...a: any[]) => require('../../api/apiClient').apiClient.get(...a),
};

export type TimelineCategory = 'sos' | 'location' | 'call' | 'message' | 'recording' | 'response' | 'journey' | 'other';

export interface TimelineEvent {
  id: string;
  eventType: string;
  source: string;
  severity: string;
  title?: string | null;
  description?: string | null;
  serverTimestamp: string;
  createdAt?: string;
}

export interface TimelineSummary {
  incident_id: string;
  status: string;
  response_status: string;
  sos_time: string | null;
  first_event_at: string | null;
  last_event_at: string | null;
  duration_seconds: number;
  counts: {
    events: number;
    gps_points: number;
    calls: number;
    messages: number;
    recordings: { audio: number; video: number; photo: number };
    by_category: Record<TimelineCategory, number>;
  };
  gps: { points: number; first_at: string | null; last_at: string | null };
  categories: Record<string, TimelineCategory>;
}

export interface GpsPoint {
  id: string;
  latitude: number;
  longitude: number;
  timestamp: string;
  accuracy?: number | null;
}

const PAGE = 500;
const MAX_POINTS = 2000;

export const timelineApi = {
  async events(incidentId: string): Promise<TimelineEvent[]> {
    const res = await apiClient.get(`/api/v1/incidents/${encodeURIComponent(incidentId)}/timeline`);
    return res.data ?? [];
  },
  async summary(incidentId: string): Promise<TimelineSummary> {
    const res = await apiClient.get(`/api/v1/incidents/${encodeURIComponent(incidentId)}/summary`);
    return res.data;
  },
  /** The whole GPS trail, fetched page by page (capped). */
  async locations(incidentId: string): Promise<GpsPoint[]> {
    const all: GpsPoint[] = [];
    while (all.length < MAX_POINTS) {
      const res = await apiClient.get(`/api/v1/incidents/${encodeURIComponent(incidentId)}/locations`, {
        params: { limit: PAGE, offset: all.length },
      });
      const page: GpsPoint[] = res.data ?? [];
      all.push(...page);
      if (page.length < PAGE) break;
    }
    return all;
  },
};
