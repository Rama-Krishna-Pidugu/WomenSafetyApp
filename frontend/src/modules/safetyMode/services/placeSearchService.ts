/**
 * Destination search for Safe Journey: backend GET /places/search (geocoding) plus a short
 * device-local list of recently chosen destinations.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { apiClient } from '../../../api/apiClient';
import { logger } from '../../../utils/logger';
import type { JourneyDestination } from '../types/journey.types';

export const RECENT_DESTINATIONS_KEY = '@aegis_recent_destinations_v1';
const MAX_RECENT = 5;

export async function searchDestinations(
  query: string,
  near?: { lat: number; lng: number }
): Promise<JourneyDestination[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  try {
    const params: Record<string, unknown> = { q };
    if (near) {
      params.lat = near.lat;
      params.lng = near.lng;
    }
    const res = await apiClient.get('/places/search', { params, timeout: 8000 });
    const places = Array.isArray(res?.data?.places) ? res.data.places : [];
    return places
      .filter((p: any) => typeof p?.lat === 'number' && typeof p?.lng === 'number' && p?.name)
      .map((p: any) => ({
        id: String(p.id),
        name: String(p.name),
        address: p.address ? String(p.address) : '',
        lat: p.lat,
        lng: p.lng,
      }));
  } catch (err) {
    logger.warn('[PlaceSearch] search failed', (err as Error)?.message);
    return [];
  }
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
