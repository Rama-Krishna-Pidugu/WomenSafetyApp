/**
 * Pure helpers shared by the Uber-style "share trip status" UI (sheet, status line, progress).
 * Kept free of React so they are trivially testable.
 */

export type TripMode = "waiting" | "live" | "stale" | "ended" | "arrived";

export const STALE_AFTER_MS = 60_000;
export const ARRIVED_KM = 0.15;

export interface TripSnapshot {
  hasFix: boolean;
  active: boolean;
  isSos?: boolean;
  updatedAt?: number;
  distanceKm?: number | null;
  arrived?: boolean;
}

export function computeTripMode(s: TripSnapshot, now: number = Date.now()): TripMode {
  if (!s.hasFix) return s.active ? "waiting" : "ended";
  if (!s.active) {
    return s.arrived || (s.distanceKm != null && s.distanceKm <= ARRIVED_KM) ? "arrived" : "ended";
  }
  if (s.updatedAt && now - s.updatedAt > STALE_AFTER_MS) return "stale";
  return "live";
}

export function formatAgo(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.round(m / 60)} h ago`;
}

export function formatClock(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => (n < 10 ? `0${n}` : String(n));
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

export interface StatusLineInput {
  mode: TripMode;
  isSos?: boolean;
  etaMinutes?: number | null;
  distanceKm?: number | null;
  ageMs?: number;
  now?: number;
}

export function buildStatusLine(i: StatusLineInput): string {
  const sosActive = !!i.isSos && (i.mode === "live" || i.mode === "stale");
  if (i.mode === "arrived") return "Arrived safely";
  if (i.mode === "ended") return "Sharing ended";
  if (i.mode === "waiting") return "Waiting for location";
  if (sosActive) return "🚨 SOS - needs help";
  if (i.mode === "stale") return `Last seen ${formatAgo(i.ageMs ?? 0)}`;
  const parts = ["On the way"];
  if (i.etaMinutes != null) {
    parts.push(`Arriving ${formatClock((i.now ?? Date.now()) + i.etaMinutes * 60_000)}`, `${Math.round(i.etaMinutes)} min`);
  }
  if (i.distanceKm != null) parts.push(`${i.distanceKm.toFixed(1)} km`);
  return parts.join(" · ");
}

export function buildPillText(mode: TripMode, ageMs: number): string {
  switch (mode) {
    case "live":
      return `Live · updated ${formatAgo(ageMs)}`;
    case "stale":
      return `Offline · last update ${formatAgo(ageMs)}`;
    case "arrived":
      return "Trip complete";
    case "ended":
      return "Sharing ended";
    default:
      return "Waiting for first update";
  }
}

/** Percent (0-100) of the straight-line origin->destination distance already covered. */
export function routeProgressPercent(
  distLeftKm: number | null | undefined,
  totalKm: number | null | undefined,
  mode?: TripMode
): number | null {
  if (mode === "arrived") return 100;
  if (distLeftKm == null || totalKm == null || totalKm < 0.05) return null;
  return Math.max(0, Math.min(100, Math.round((1 - distLeftKm / totalKm) * 100)));
}

/** Only dialable numbers ever reach a tel:/sms: link. */
export function cleanPhone(v: unknown): string {
  return typeof v === "string" && /^\+?[0-9 ()-]{5,20}$/.test(v.trim()) ? v.trim().replace(/[ ()-]/g, "") : "";
}

export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  return parts.slice(0, 2).map((p) => p[0]!.toUpperCase()).join("");
}

export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

export function bearingDeg(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const y = Math.sin((b.lng - a.lng) * rad) * Math.cos(b.lat * rad);
  const x =
    Math.cos(a.lat * rad) * Math.sin(b.lat * rad) -
    Math.sin(a.lat * rad) * Math.cos(b.lat * rad) * Math.cos((b.lng - a.lng) * rad);
  return ((Math.atan2(y, x) / rad) + 360) % 360;
}
