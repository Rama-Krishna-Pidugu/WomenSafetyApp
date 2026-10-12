// Incident data access — talks to the FastAPI incidents routes (/api/v1/incidents).
import { apiClient } from "../api/apiClient";
import { API_ENDPOINTS } from "../api/apiEndpoints";
import type { IncidentDto } from "../services/incidentSyncService";
import type { Incident, IncidentStatus, IncidentType } from "./models";

export interface CreateIncidentInput {
  type: IncidentType;
  address?: string;
  severity?: number;
  lat?: number;
  lng?: number;
}

const MANUAL_PREFIX = "MANUAL_";

function typeFromSource(source: string): IncidentType {
  if (source.startsWith(MANUAL_PREFIX)) {
    const t = source.slice(MANUAL_PREFIX.length).toLowerCase();
    if (t === "journey" || t === "report" || t === "alert") return t;
  }
  return "sos";
}

function statusFromServer(status: string): IncidentStatus {
  switch (status) {
    case "RESOLVED":
    case "CLOSED":
      return "resolved";
    case "CANCELLED":
      return "cancelled";
    default:
      return "active";
  }
}

export function mapIncident(d: IncidentDto): Incident {
  return {
    id: d.id,
    user_id: d.userId ?? null,
    type: typeFromSource(d.triggerSource ?? ""),
    status: statusFromServer(d.status),
    severity: d.dangerScore ?? 0,
    lat: d.latitude ?? null,
    lng: d.longitude ?? null,
    address: d.destinationName ?? null,
    started_at: d.startedAt ?? d.createdAt,
    resolved_at: d.endedAt ?? null,
    response_time_seconds: null,
  };
}

export async function createIncident(input: CreateIncidentInput): Promise<Incident> {
  const res = await apiClient.post<IncidentDto>(API_ENDPOINTS.INCIDENTS, {
    triggerSource: `${MANUAL_PREFIX}${input.type.toUpperCase()}`,
    latitude: input.lat,
    longitude: input.lng,
    destinationName: input.address,
    dangerScore: input.severity ?? 0,
  });
  return mapIncident(res.data);
}

export async function listIncidents(): Promise<Incident[]> {
  const res = await apiClient.get<IncidentDto[]>(API_ENDPOINTS.INCIDENTS);
  return (Array.isArray(res.data) ? res.data : []).map(mapIncident);
}
