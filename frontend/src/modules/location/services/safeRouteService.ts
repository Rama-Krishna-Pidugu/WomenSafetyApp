/**
 * Safe Route data service - live places & real road routes.
 *
 * Server first: the backend proxies OpenStreetMap Overpass/Photon and OSRM,
 * which are far more reliable than hitting those APIs from the phone. When the
 * backend is unreachable the service degrades to the on-device Overpass query
 * (places only) and finally to an empty result - it never invents coordinates.
 */

import { API_BASE_URL } from '../../../api/config';
import { firebaseAuthService } from '../../../infrastructure/auth/firebaseAuthService';
import { logger } from '../../../utils/logger';
import { Coordinates } from '../types/location.types';
import { nearbyPlacesService } from './nearbyPlacesService';

export type SafePlaceKind =
  | 'police'
  | 'hospital'
  | 'shelter'
  | 'pharmacy'
  | 'fire_station'
  | 'atm'
  | 'store';

export type PlacesSource = 'cache' | 'overpass' | 'photon' | 'device' | 'unavailable';

export interface NearbySafePlace {
  id: string;
  kind: SafePlaceKind;
  name: string;
  lat: number;
  lng: number;
  distanceM: number;
  formattedDistance: string;
  address?: string | null;
  phone?: string | null;
  open24h?: boolean | null;
}

export interface NearbyPlacesResult {
  places: NearbySafePlace[];
  source: PlacesSource;
  fetchedAt?: string;
}

export type SafeRouteRisk = 'low' | 'medium' | 'high';

export interface SafeRouteOption {
  id: string;
  label: string;
  detail: string;
  risk: SafeRouteRisk;
  score: number;
  distanceM: number;
  durationS: number;
  poiCount: number;
  detourRatio: number;
  reasons: string[];
  points: Array<[number, number]>;
}

export interface SafeRoutesResult {
  routes: SafeRouteOption[];
  source: string;
  poiSourceCount?: number | null;
}

export interface SafeRouteQuery {
  origin: Coordinates;
  destination: Coordinates;
  destinationName?: string;
  maxRoutes?: number;
}

// Backend races Overpass + Photon inside a 12s budget before falling back,
// so the client must wait longer than that (tunnel latency included).
const REQUEST_TIMEOUT_MS = 17000;

function formatDistance(meters: number): string {
  return meters < 1000 ? `${Math.round(meters)} m` : `${(meters / 1000).toFixed(1)} km`;
}

/** Backend reports "overpass:<mirror>"; collapse that to a stable enum. */
function normalisePlacesSource(raw: unknown): PlacesSource {
  const value = String(raw ?? '');
  if (value.startsWith('overpass')) return 'overpass';
  if (value === 'photon' || value === 'cache') return value;
  return 'overpass';
}

async function fetchJson(url: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<any | null> {
  if (typeof fetch !== 'function') {
    return null;
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    // The /places routes require auth: attach the same bearer token apiClient does.
    const headers: Record<string, string> = { Accept: 'application/json' };
    try {
      const token = await firebaseAuthService.getIdToken();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    } catch (err) {
      logger.warn('[SafeRouteService] could not retrieve auth token', err);
    }
    const response = await fetch(url, {
      method: 'GET',
      headers,
      signal: controller ? controller.signal : undefined,
    });
    if (!response.ok) {
      logger.warn(`[SafeRouteService] HTTP ${response.status} for ${url}`);
      return null;
    }
    return await response.json();
  } catch (error) {
    logger.warn(`[SafeRouteService] request failed: ${(error as Error)?.message || error}`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function normalisePlace(raw: any): NearbySafePlace | null {
  if (!raw || typeof raw.lat !== 'number' || typeof raw.lng !== 'number') {
    return null;
  }
  const distanceM = typeof raw.distance_m === 'number' ? raw.distance_m : 0;
  return {
    id: String(raw.id ?? `${raw.kind}:${raw.lat},${raw.lng}`),
    kind: (raw.kind as SafePlaceKind) ?? 'shelter',
    name: raw.name || 'Safe facility',
    lat: raw.lat,
    lng: raw.lng,
    distanceM,
    formattedDistance: formatDistance(distanceM),
    address: raw.address ?? null,
    phone: raw.phone ?? null,
    open24h: raw.open_24h ?? null,
  };
}

function normaliseRoute(raw: any): SafeRouteOption | null {
  if (!raw || !Array.isArray(raw.points) || raw.points.length < 2) {
    return null;
  }
  const points: Array<[number, number]> = raw.points
    .filter((pair: any) => Array.isArray(pair) && pair.length >= 2)
    .map((pair: any) => [Number(pair[0]), Number(pair[1])] as [number, number])
    .filter((pair: [number, number]) => Number.isFinite(pair[0]) && Number.isFinite(pair[1]));
  if (points.length < 2) {
    return null;
  }
  const risk = raw.risk === 'medium' || raw.risk === 'high' ? raw.risk : 'low';
  return {
    id: String(raw.id ?? 'rt'),
    label: raw.label || 'Safe route',
    detail: raw.detail || '',
    risk: risk as SafeRouteRisk,
    score: typeof raw.score === 'number' ? raw.score : 0,
    distanceM: typeof raw.distance_m === 'number' ? raw.distance_m : 0,
    durationS: typeof raw.duration_s === 'number' ? raw.duration_s : 0,
    poiCount: typeof raw.poi_count === 'number' ? raw.poi_count : 0,
    detourRatio: typeof raw.detour_ratio === 'number' ? raw.detour_ratio : 1,
    reasons: Array.isArray(raw.reasons) ? raw.reasons.map(String) : [],
    points,
  };
}

async function fetchDevicePlaces(coords: Coordinates, radiusM: number): Promise<NearbySafePlace[]> {
  const [police, hospitals] = await Promise.all([
    nearbyPlacesService.findNearbyPoliceStations(coords, radiusM),
    nearbyPlacesService.findNearbyHospitals(coords, radiusM),
  ]);
  const mapped = [...police, ...hospitals].map((place) => ({
    id: place.id,
    kind: (place.kind === 'police' ? 'police' : 'hospital') as SafePlaceKind,
    name: place.name,
    lat: place.latitude,
    lng: place.longitude,
    distanceM: Math.round(place.distanceKm * 1000),
    formattedDistance: place.formattedDistance,
    address: place.address,
    phone: place.phone ?? null,
    open24h: null,
  }));
  mapped.sort((a, b) => a.distanceM - b.distanceM);
  return mapped;
}

export class SafeRouteService {
  private static instance: SafeRouteService;

  private constructor() {}

  public static getInstance(): SafeRouteService {
    if (!SafeRouteService.instance) {
      SafeRouteService.instance = new SafeRouteService();
    }
    return SafeRouteService.instance;
  }

  /**
   * Nearest safe facilities around the live GPS position (server-proxied OSM,
   * falling back to the device-side Overpass query when offline).
   */
  public async fetchNearbySafePlaces(
    coords: Coordinates,
    options: { radiusM?: number; limit?: number; kinds?: SafePlaceKind[] } = {}
  ): Promise<NearbyPlacesResult> {
    const radiusM = options.radiusM ?? 6000;
    const limit = options.limit ?? 12;
    const params = new URLSearchParams({
      lat: String(coords.latitude),
      lng: String(coords.longitude),
      radius_m: String(radiusM),
      limit: String(limit),
    });
    if (options.kinds?.length) {
      params.set('kinds', options.kinds.join(','));
    }

    const payload = await fetchJson(`${API_BASE_URL}/places/nearby?${params.toString()}`, 6000);
    if (payload && Array.isArray(payload.places)) {
      const places = payload.places.map(normalisePlace).filter(Boolean) as NearbySafePlace[];
      if (places.length > 0) {
        return {
          places,
          source: normalisePlacesSource(payload.source),
          fetchedAt: payload.fetched_at,
        };
      }
    }

    try {
      const devicePlaces = await fetchDevicePlaces(coords, radiusM);
      if (devicePlaces.length > 0) {
        return { places: devicePlaces, source: 'device' };
      }
    } catch (error) {
      logger.warn(`[SafeRouteService] device fallback failed: ${(error as Error)?.message || error}`);
    }

    return { places: [], source: 'unavailable' };
  }

  /**
   * Real road routes between two points, ranked by safety score.
   * Returns null when routing is unavailable so callers can keep their
   * offline geometry instead of drawing fabricated polylines.
   */
  public async fetchSafeRoutes(query: SafeRouteQuery): Promise<SafeRoutesResult | null> {
    const params = new URLSearchParams({
      origin_lat: String(query.origin.latitude),
      origin_lng: String(query.origin.longitude),
      dest_lat: String(query.destination.latitude),
      dest_lng: String(query.destination.longitude),
      max_routes: String(query.maxRoutes ?? 3),
    });
    if (query.destinationName) {
      params.set('destination_name', query.destinationName);
    }

    const payload = await fetchJson(`${API_BASE_URL}/places/safe-routes?${params.toString()}`);
    if (!payload || !Array.isArray(payload.routes)) {
      return null;
    }
    const routes = payload.routes.map(normaliseRoute).filter(Boolean) as SafeRouteOption[];
    if (routes.length === 0) {
      return null;
    }
    return {
      routes,
      source: payload.source ?? 'osrm',
      poiSourceCount: payload.poi_source_count ?? null,
    };
  }
}

export const safeRouteService = SafeRouteService.getInstance();
