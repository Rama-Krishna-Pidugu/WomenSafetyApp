/**
 * overpassService.ts
 *
 * Module 13 — OpenStreetMap Overpass API Connector
 *
 * Overpass is a free, shared service, so every lookup is ONE request (all
 * categories combined), mirrors are tried one after another (never in parallel),
 * a mirror that fails is put on cooldown, and identical in-flight lookups are
 * shared. Failures are thrown so the UI can show an honest error/offline state
 * instead of an empty list.
 */

import { EmergencyServiceCategory } from "./emergencyServiceTypes";

export const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
];

const REQUEST_TIMEOUT_MS = 12000;
const MIRROR_COOLDOWN_MS = 60 * 1000;
const PER_CATEGORY_LIMIT = 30;

export const ALL_CATEGORIES: EmergencyServiceCategory[] = [
  "POLICE",
  "HOSPITAL",
  "AMBULANCE",
  "WOMEN_SUPPORT",
  "NGO",
  "PUBLIC_TRANSPORT",
];

const AREA = "(around:{{radius}},{{lat}},{{lon}})";

const CATEGORY_FILTERS: Record<EmergencyServiceCategory, string[]> = {
  POLICE: [`nwr["amenity"="police"]${AREA};`],
  HOSPITAL: [
    `nwr["amenity"="hospital"]${AREA};`,
    `nwr["healthcare"="hospital"]${AREA};`,
    `nwr["amenity"="clinic"]${AREA};`,
  ],
  AMBULANCE: [
    `nwr["emergency"="ambulance_station"]${AREA};`,
    `nwr["amenity"="ambulance_station"]${AREA};`,
  ],
  WOMEN_SUPPORT: [
    `nwr["social_facility:for"~"woman|women|girl"]${AREA};`,
    `nwr["social_facility"="shelter"]${AREA};`,
    `nwr["amenity"~"social_facility|community_centre|shelter|police"]["name"~"women|mahila|nari|sakhi|one stop",i]${AREA};`,
  ],
  NGO: [
    `nwr["office"="ngo"]${AREA};`,
    `nwr["amenity"="community_centre"]${AREA};`,
    `nwr["amenity"="social_facility"]${AREA};`,
  ],
  PUBLIC_TRANSPORT: [
    `nwr["railway"~"station|halt"]${AREA};`,
    `nwr["public_transport"="station"]${AREA};`,
    `node["highway"="bus_stop"]${AREA};`,
  ],
};

export interface RawOsmElement {
  id: number;
  type: "node" | "way" | "relation";
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

const WOMEN_NAME = /women|mahila|nari|sakhi|one stop/i;

/** Decide which category an OSM element belongs to (most specific first). */
export function classifyElement(tags: Record<string, string> = {}): EmergencyServiceCategory | null {
  if (tags.amenity === "police") return "POLICE";
  if (tags.emergency === "ambulance_station" || tags.amenity === "ambulance_station") return "AMBULANCE";
  if (tags.amenity === "hospital" || tags.healthcare === "hospital" || tags.amenity === "clinic") return "HOSPITAL";
  if (
    /woman|women|girl/.test(tags["social_facility:for"] || "") ||
    tags.social_facility === "shelter" ||
    (WOMEN_NAME.test(tags.name || "") && /social_facility|community_centre|shelter/.test(tags.amenity || ""))
  ) {
    return "WOMEN_SUPPORT";
  }
  if (tags.office === "ngo" || tags.amenity === "community_centre" || tags.amenity === "social_facility") return "NGO";
  if (tags.highway === "bus_stop" || tags.railway || tags.public_transport === "station") return "PUBLIC_TRANSPORT";
  return null;
}

export function buildOverpassQuery(
  lat: number,
  lon: number,
  radiusMeters: number,
  categories: EmergencyServiceCategory[]
): string {
  const fill = (s: string) =>
    s
      .replace(/{{radius}}/g, String(Math.round(radiusMeters)))
      .replace(/{{lat}}/g, lat.toFixed(5))
      .replace(/{{lon}}/g, lon.toFixed(5));

  // One `out` per category so a dense category (bus stops) cannot crowd out police stations.
  const blocks = categories.map(
    (cat, i) =>
      `(${CATEGORY_FILTERS[cat].map(fill).join("")})->.c${i};.c${i} out center tags ${PER_CATEGORY_LIMIT};`
  );
  return `[out:json][timeout:15];${blocks.join("")}`;
}

const mirrorCooldownUntil = new Map<string, number>();
const inFlight = new Map<string, Promise<RawOsmElement[]>>();

/** Test helper. */
export function resetOverpassState(): void {
  mirrorCooldownUntil.clear();
  inFlight.clear();
}

async function postToMirror(endpoint: string, query: string): Promise<RawOsmElement[]> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        // Overpass mirrors reject (406/429) anonymous clients; they ask for an identifying agent.
        "User-Agent": "AegisWomenSafety/1.0",
      },
      body: `data=${encodeURIComponent(query)}`,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const data = await response.json();
    if (data && Array.isArray(data.elements)) {
      return data.elements;
    }
    throw new Error("Invalid Overpass response");
  } finally {
    clearTimeout(timeoutId);
  }
}

async function executeOverpassQuery(query: string): Promise<RawOsmElement[]> {
  const now = Date.now();
  const ready = OVERPASS_ENDPOINTS.filter((e) => (mirrorCooldownUntil.get(e) ?? 0) <= now);
  const order = ready.length > 0 ? ready : OVERPASS_ENDPOINTS;

  let lastError: unknown = null;
  for (const endpoint of order) {
    try {
      return await postToMirror(endpoint, query);
    } catch (err) {
      lastError = err;
      mirrorCooldownUntil.set(endpoint, Date.now() + MIRROR_COOLDOWN_MS);
    }
  }
  throw new Error(
    `All Overpass mirrors failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`
  );
}

export class OverpassService {
  /**
   * Fetches POIs for one category (or all) within a radius. Rejects when every
   * mirror fails; resolves with [] only when OSM genuinely has nothing there.
   */
  public static async queryEmergencyPois(
    lat: number,
    lon: number,
    radiusMeters: number = 4000,
    category?: EmergencyServiceCategory
  ): Promise<Array<{ element: RawOsmElement; inferredCategory: EmergencyServiceCategory }>> {
    const categories = category ? [category] : ALL_CATEGORIES;
    const query = buildOverpassQuery(lat, lon, radiusMeters, categories);

    let pending = inFlight.get(query);
    if (!pending) {
      pending = executeOverpassQuery(query).finally(() => inFlight.delete(query));
      inFlight.set(query, pending);
    }
    const elements = await pending;

    const out: Array<{ element: RawOsmElement; inferredCategory: EmergencyServiceCategory }> = [];
    for (const element of elements) {
      const inferred = classifyElement(element.tags);
      if (!inferred || !categories.includes(inferred)) continue;
      out.push({ element, inferredCategory: inferred });
    }
    return out;
  }
}
