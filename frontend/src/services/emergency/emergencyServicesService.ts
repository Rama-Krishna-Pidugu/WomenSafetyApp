/**
 * emergencyServicesService.ts
 *
 * Module 13 — Nearby Emergency Services Layer
 *
 * Provides normalized, distance-sorted POI queries for:
 * Police, Hospitals, Ambulance, Women Support, NGOs, and Public Transport.
 * Features Haversine distance calculations, a 10 minute cache, and stale-cache fallback.
 */

import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  EmergencySearchOptions,
  EmergencySearchResult,
  EmergencyServiceCategory,
  NormalizedEmergencyService,
} from "./emergencyServiceTypes";
import { OverpassService, RawOsmElement } from "./overpassService";
import { reportApiFailure } from "../../utils/sentry";
import { isOpenNow } from "./openingHours";

const CACHE_STORAGE_KEY = "@aegis_emergency_services_cache_v1";
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

interface CacheEntry {
  latitude: number;
  longitude: number;
  timestamp: number;
  services: NormalizedEmergencyService[];
}

// lazy: keeps importers free of the auth stack at load time
const apiClient = {
  get: (...a: any[]) => require("../../api/apiClient").apiClient.get(...a),
};

const BACKEND_KIND_BY_CATEGORY: Record<EmergencyServiceCategory, string> = {
  POLICE: "police",
  HOSPITAL: "hospital",
  AMBULANCE: "ambulance",
  WOMEN_SUPPORT: "women_support",
  NGO: "ngo",
  PUBLIC_TRANSPORT: "transport",
};
const CATEGORY_BY_BACKEND_KIND = Object.fromEntries(
  Object.entries(BACKEND_KIND_BY_CATEGORY).map(([cat, kind]) => [kind, cat]),
) as Record<string, EmergencyServiceCategory>;
// Order matters server-side: an element matching two kinds is filed under the first one.
const BACKEND_KINDS = ["police", "hospital", "ambulance", "women_support", "ngo", "transport"].join(",");
// Backend budget is ~12 s (cold Overpass); the client must wait at least that long.
const BACKEND_TIMEOUT_MS = 13000;

interface BackendPlace {
  id: string;
  kind: string;
  name: string;
  lat: number;
  lng: number;
  address?: string | null;
  phone?: string | null;
  opening_hours?: string | null;
  website?: string | null;
  operator?: string | null;
  osm_id?: number | null;
}

/**
 * Calculates Haversine distance in kilometers between two GPS coordinates.
 */
export function calculateHaversineDistanceKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371; // Earth's radius in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 100) / 100;
}

class EmergencyServicesServiceClass {
  private memoryCache: Map<string, CacheEntry> = new Map();

  public clearCache(): void {
    this.memoryCache.clear();
  }

  /**
   * Main entry point to locate nearby emergency services. Resolves with the
   * services plus whether they are stale cache (network failed) and when they
   * were fetched; rejects only when the network failed AND nothing is cached.
   */
  public async search(options: EmergencySearchOptions): Promise<EmergencySearchResult> {
    const { latitude, longitude, radiusMeters = 5000, category, forceRefresh = false } = options;

    const cacheKey = category
      ? `${latitude.toFixed(2)}_${longitude.toFixed(2)}_${radiusMeters}_${category}`
      : `${latitude.toFixed(2)}_${longitude.toFixed(2)}_${radiusMeters}`;

    if (!forceRefresh) {
      const cached = await this.getCachedEntry(cacheKey, latitude, longitude);
      if (cached) {
        return {
          services: this.filterAndSort(cached.services, latitude, longitude, category),
          stale: false,
          fetchedAt: cached.timestamp,
        };
      }
    }

    try {
      // 1) Our backend: caches, races several map servers and has a second data source.
      // 2) Direct Overpass from the phone, only if the backend is unreachable or has nothing.
      let normalized = await this.fetchFromBackend(latitude, longitude, radiusMeters, category).catch((err) => {
        console.warn("[EmergencyServicesService] Backend places lookup failed, trying Overpass directly:", err?.message ?? err);
        return null;
      });
      if (!normalized) {
        const rawResults = await OverpassService.queryEmergencyPois(latitude, longitude, radiusMeters, category);
        normalized = this.normalizeOsmResults(rawResults, latitude, longitude);
      }
      const entry = await this.setCachedResults(cacheKey, latitude, longitude, normalized);
      return {
        services: this.filterAndSort(normalized, latitude, longitude, category),
        stale: false,
        fetchedAt: entry.timestamp,
      };
    } catch (err) {
      console.warn("[EmergencyServicesService] Overpass query failed:", err);
      reportApiFailure("http", err, { method: "POST", url: "overpass (OpenStreetMap)" });
      const fallback = await this.getCachedEntry(cacheKey, latitude, longitude, true);
      if (fallback) {
        return {
          services: this.filterAndSort(fallback.services, latitude, longitude, category),
          stale: true,
          fetchedAt: fallback.timestamp,
        };
      }
      throw err;
    }
  }

  /** Returns null when the backend had no usable data (so the caller can fall back). */
  private async fetchFromBackend(
    latitude: number,
    longitude: number,
    radiusMeters: number,
    category?: EmergencyServiceCategory,
  ): Promise<NormalizedEmergencyService[] | null> {
    const kinds = category ? (BACKEND_KIND_BY_CATEGORY[category] || BACKEND_KINDS) : BACKEND_KINDS;
    const res = await apiClient.get("/api/v1/places/nearby", {
      params: {
        lat: latitude,
        lng: longitude,
        radius_m: Math.max(100, Math.min(25000, Math.round(radiusMeters))),
        kinds,
        limit: 200,
        per_kind_cap: 30,
      },
      timeout: BACKEND_TIMEOUT_MS,
    });
    const places: BackendPlace[] = res?.data?.places ?? [];
    // "unavailable" = every upstream failed (try Overpass from the phone). An empty list from a
    // working source is a valid answer: nothing is mapped in range.
    if (res?.data?.source === "unavailable") return null;

    const out: NormalizedEmergencyService[] = [];
    for (const p of places) {
      const type = CATEGORY_BY_BACKEND_KIND[p.kind];
      if (!type) continue;
      out.push({
        id: p.id,
        name: p.name,
        type,
        latitude: p.lat,
        longitude: p.lng,
        address: p.address ?? undefined,
        phone: p.phone ?? undefined,
        distanceKm: calculateHaversineDistanceKm(latitude, longitude, p.lat, p.lng),
        source: "openstreetmap",
        metadata: {
          osmId: p.osm_id ?? undefined,
          operator: p.operator ?? undefined,
          website: p.website ?? undefined,
          openingHours: p.opening_hours ?? undefined,
        },
      });
    }
    return out;
  }

  public async getNearbyServices(options: EmergencySearchOptions): Promise<NormalizedEmergencyService[]> {
    return (await this.search(options)).services;
  }

  private normalizeOsmResults(
    items: Array<{ element: RawOsmElement; inferredCategory: EmergencyServiceCategory }>,
    userLat: number,
    userLon: number
  ): NormalizedEmergencyService[] {
    const seenIds = new Set<string>();
    const normalizedList: NormalizedEmergencyService[] = [];

    for (const { element, inferredCategory } of items) {
      const lat = element.lat ?? element.center?.lat;
      const lon = element.lon ?? element.center?.lon;

      if (lat == null || lon == null) continue;

      const id = `${element.type}-${element.id}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const tags = element.tags || {};
      const name =
        tags.name ||
        tags["name:en"] ||
        this.getDefaultCategoryName(inferredCategory, tags);

      // Build human-friendly address string from OSM address tags
      const addressParts = [
        tags["addr:housenumber"],
        tags["addr:street"],
        tags["addr:suburb"] || tags["addr:district"],
        tags["addr:city"],
      ].filter(Boolean);
      const address =
        addressParts.length > 0
          ? addressParts.join(", ")
          : tags.description || tags.operator || undefined;

      const phone = tags.phone || tags["contact:phone"] || tags["contact:mobile"] || undefined;
      const distanceKm = calculateHaversineDistanceKm(userLat, userLon, lat, lon);

      normalizedList.push({
        id,
        name,
        type: inferredCategory,
        latitude: lat,
        longitude: lon,
        address,
        phone,
        distanceKm,
        source: "openstreetmap",
        metadata: {
          osmId: element.id,
          osmType: element.type,
          operator: tags.operator,
          website: tags.website || tags["contact:website"],
          wheelchair: tags.wheelchair,
          openingHours: tags.opening_hours,
        },
      });
    }

    return normalizedList;
  }

  private filterAndSort(
    services: NormalizedEmergencyService[],
    userLat: number,
    userLon: number,
    category?: EmergencyServiceCategory
  ): NormalizedEmergencyService[] {
    let result = services;
    if (category) {
      result = result.filter((s) => s.type === category);
    }

    // Recompute distances from current user position and sort nearest-first
    return result
      .map((s) => ({
        ...s,
        distanceKm: calculateHaversineDistanceKm(userLat, userLon, s.latitude, s.longitude),
        isOpen: isOpenNow(s.metadata?.openingHours),
      }))
      .sort((a, b) => a.distanceKm - b.distanceKm);
  }

  private getDefaultCategoryName(category: EmergencyServiceCategory, tags: Record<string, string>): string {
    switch (category) {
      case "POLICE":
        return tags.operator ? `${tags.operator} Police Station` : "Police Station";
      case "HOSPITAL":
        return tags.healthcare === "clinic" ? "Medical Clinic" : "Hospital / Emergency Care";
      case "AMBULANCE":
        return "Ambulance Station";
      case "WOMEN_SUPPORT":
        return "Women's Help & Support Center";
      case "NGO":
        return "Community Support NGO";
      case "PUBLIC_TRANSPORT":
        return tags.railway ? "Metro / Transit Station" : "Bus Station";
      default:
        return "Emergency Service";
    }
  }

  private async getCachedEntry(
    cacheKey: string,
    userLat: number,
    userLon: number,
    allowExpired = false
  ): Promise<CacheEntry | null> {
    const now = Date.now();
    const usable = (entry: CacheEntry) =>
      calculateHaversineDistanceKm(userLat, userLon, entry.latitude, entry.longitude) < 0.5 &&
      (allowExpired || now - entry.timestamp < CACHE_TTL_MS);

    const memory = this.memoryCache.get(cacheKey);
    if (memory && usable(memory)) return memory;

    try {
      const raw = await AsyncStorage.getItem(`${CACHE_STORAGE_KEY}_${cacheKey}`);
      if (!raw) return null;
      const parsed: CacheEntry = JSON.parse(raw);
      if (usable(parsed)) {
        this.memoryCache.set(cacheKey, parsed);
        return parsed;
      }
    } catch {
      // Non-fatal cache read error
    }
    return null;
  }

  private async setCachedResults(
    cacheKey: string,
    latitude: number,
    longitude: number,
    services: NormalizedEmergencyService[]
  ): Promise<CacheEntry> {
    const entry: CacheEntry = { latitude, longitude, timestamp: Date.now(), services };
    this.memoryCache.set(cacheKey, entry);
    try {
      await AsyncStorage.setItem(`${CACHE_STORAGE_KEY}_${cacheKey}`, JSON.stringify(entry));
    } catch {
      // Non-fatal cache write error
    }
    return entry;
  }
}

export const emergencyServicesService = new EmergencyServicesServiceClass();
