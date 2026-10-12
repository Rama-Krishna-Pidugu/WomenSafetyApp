// Module #20 data access — talks to the FastAPI admin routes (admin-only).
import { callAdmin } from "./adminApi";
import type { AdminOverview, CrimeHotspot, HealthMetric, IncidentAnalytics, Profile } from "./models";

export function getOverview(): Promise<AdminOverview> {
  return callAdmin<{ overview: AdminOverview }>(`/admin/overview`).then((r) => r.overview);
}

export function listUsers(params?: { q?: string; limit?: number; offset?: number }): Promise<Profile[]> {
  const qs = new URLSearchParams();
  if (params?.q) qs.set("q", params.q);
  if (params?.limit != null) qs.set("limit", String(params.limit));
  if (params?.offset != null) qs.set("offset", String(params.offset));
  const q = qs.toString();
  return callAdmin<{ users: Profile[] }>(`/admin/users${q ? `?${q}` : ""}`).then((r) => r.users);
}

export function updateUser(id: string, patch: { status?: string; is_admin?: boolean }): Promise<Profile> {
  return callAdmin<{ user: Profile }>(`/admin/users/${id}`, { method: "PATCH", body: patch }).then((r) => r.user);
}

export function getIncidentAnalytics(): Promise<IncidentAnalytics> {
  return callAdmin<IncidentAnalytics>(`/admin/incidents/analytics`);
}

export function getHotspots(): Promise<CrimeHotspot[]> {
  return callAdmin<{ hotspots: CrimeHotspot[] }>(`/admin/hotspots`).then((r) => r.hotspots);
}

export function getHealth(): Promise<HealthMetric[]> {
  return callAdmin<{ health: HealthMetric[] }>(`/admin/health`).then((r) => r.health);
}
