/**
 * Destination search for Safe Journey: backend GET /api/v1/places/search (geocoding) with
 * direct OpenStreetMap (Photon / Nominatim) fallback + device-local list of recently chosen destinations.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { apiClient } from '../../../api/apiClient';
import { logger } from '../../../utils/logger';
import type { JourneyDestination } from '../types/journey.types';

export const RECENT_DESTINATIONS_KEY = '@aegis_recent_destinations_v1';
const MAX_RECENT = 5;

/**
 * Direct OpenStreetMap Photon Geocoding fallback (no API key required).
 */
export async function searchOsmPhoton(
  query: string,
  near?: { lat: number; lng: number }
): Promise<JourneyDestination[]> {
  const q = query.trim();
  if (q.length < 2) return [];

  try {
    const params = new URLSearchParams({
      q,
      limit: '8',
    });
    if (near && typeof near.lat === 'number' && typeof near.lng === 'number') {
      params.append('lat', String(near.lat));
      params.append('lon', String(near.lng));
    }

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 6000) : null;

    const resp = await fetch(`https://photon.komoot.io/api/?${params.toString()}`, {
      headers: { 'User-Agent': 'WomenSafetyApp/1.0 (place-search)' },
      signal: controller?.signal,
    });
    if (timer) clearTimeout(timer);

    if (!resp.ok) return [];
    const data = await resp.json();
    const features = Array.isArray(data?.features) ? data.features : [];

    return features
      .filter((f: any) => {
        const coords = f?.geometry?.coordinates;
        return (
          Array.isArray(coords) &&
          coords.length >= 2 &&
          typeof coords[1] === 'number' &&
          typeof coords[0] === 'number' &&
          (f?.properties?.name || f?.properties?.street)
        );
      })
      .map((f: any) => {
        const coords = f.geometry.coordinates;
        const p = f.properties || {};
        const name = p.name || p.street || q;
        const addressParts = [p.street, p.district || p.locality, p.city, p.state].filter(
          (part: any) => part && part !== name
        );
        return {
          id: String(p.osm_id || `${coords[1].toFixed(5)},${coords[0].toFixed(5)}`),
          name: String(name),
          address: addressParts.join(', '),
          lat: Number(coords[1]),
          lng: Number(coords[0]),
        };
      });
  } catch (err) {
    logger.warn('[PlaceSearch] OpenStreetMap Photon search failed', (err as Error)?.message);
    return [];
  }
}

/**
 * Reverse geocode a latitude/longitude to a readable location name using OpenStreetMap Nominatim.
 */
export async function reverseGeocodeOsm(
  lat: number,
  lng: number
): Promise<{ name: string; address?: string } | null> {
  try {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
    const url = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}`;
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'WomenSafetyApp/1.0 (reverse-geocoding)' },
      signal: controller?.signal,
    });
    if (timer) clearTimeout(timer);

    if (!resp.ok) return null;
    const data = await resp.json();
    if (!data) return null;

    const addr = data.address || {};
    const name =
      data.name ||
      addr.road ||
      addr.suburb ||
      addr.neighbourhood ||
      addr.amenity ||
      addr.building ||
      data.display_name?.split(',')[0]?.trim();

    return {
      name: name || `Location (${lat.toFixed(4)}, ${lng.toFixed(4)})`,
      address: data.display_name || '',
    };
  } catch {
    return null;
  }
}

export async function searchDestinations(
  query: string,
  near?: { lat: number; lng: number }
): Promise<JourneyDestination[]> {
  const q = query.trim();
  if (q.length < 2) return [];

  // 1. Try Backend search (/places/search with fallback to /api/v1/places/search)
  try {
    const params: Record<string, unknown> = { q };
    if (near) {
      params.lat = near.lat;
      params.lng = near.lng;
    }
    let res;
    try {
      res = await apiClient.get('/places/search', { params, timeout: 6000 });
    } catch (err: any) {
      if (err?.response?.status === 404 || err?.status === 404) {
        res = await apiClient.get('/api/v1/places/search', { params, timeout: 6000 });
      } else {
        throw err;
      }
    }
    const places = Array.isArray(res?.data?.places) ? res.data.places : [];
    const valid = places
      .filter((p: any) => typeof p?.lat === 'number' && typeof p?.lng === 'number' && p?.name)
      .map((p: any) => ({
        id: String(p.id),
        name: String(p.name),
        address: p.address ? String(p.address) : '',
        lat: p.lat,
        lng: p.lng,
      }));

    if (valid.length > 0) {
      return valid;
    }
  } catch (err) {
    logger.warn('[PlaceSearch] backend search failed, trying OpenStreetMap', (err as Error)?.message);
  }

  // 2. Direct OpenStreetMap (Photon) fallback
  return searchOsmPhoton(q, near);
}

export async function getRecentDestinations(): Promise<JourneyDestination[]> {
  try {
    const raw = await AsyncStorage.getItem(RECENT_DESTINATIONS_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export async function rememberDestination(dest: JourneyDestination): Promise<void> {
  try {
    const current = await getRecentDestinations();
    const next = [dest, ...current.filter((d) => !(d.lat === dest.lat && d.lng === dest.lng))].slice(0, MAX_RECENT);
    await AsyncStorage.setItem(RECENT_DESTINATIONS_KEY, JSON.stringify(next));
  } catch {
    /* best effort */
  }
}

