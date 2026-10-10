/**
 * Personal "safe spots" the user marked from Nearby help. Stored on-device only
 * (AsyncStorage); nothing is uploaded.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

const STORAGE_KEY = '@aegis_user_safe_spots_v1';
const MAX_SPOTS = 50;

export interface SavedSafeSpot {
  id: string;
  name: string;
  category: string;
  latitude: number;
  longitude: number;
  address?: string;
  phone?: string;
  savedAt: number;
}

export async function getSafeSpots(): Promise<SavedSafeSpot[]> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function persist(spots: SavedSafeSpot[]): Promise<void> {
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(spots.slice(0, MAX_SPOTS)));
}

export async function addSafeSpot(spot: Omit<SavedSafeSpot, 'savedAt'>): Promise<SavedSafeSpot[]> {
  const existing = await getSafeSpots();
  const next = [{ ...spot, savedAt: Date.now() }, ...existing.filter((s) => s.id !== spot.id)];
  await persist(next);
  return next.slice(0, MAX_SPOTS);
}

export async function removeSafeSpot(id: string): Promise<SavedSafeSpot[]> {
  const next = (await getSafeSpots()).filter((s) => s.id !== id);
  await persist(next);
  return next;
}
