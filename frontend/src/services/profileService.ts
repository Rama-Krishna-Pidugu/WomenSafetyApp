import AsyncStorage from "@react-native-async-storage/async-storage";
import { auth, getAuthHeader, getPasswordSessionToken } from "./firebaseConfig";
import { API_BASE_URL } from "../api/config";

export interface UserProfile {
  id?: string;
  firebase_uid: string;
  full_name: string;
  email?: string | null;
  phone?: string | null;
  blood_group?: string | null;
  date_of_birth?: string | null;
  medical_notes?: string | null;
  created_at?: string;
}

let activeProfileState: UserProfile | null = null;
let activeProfileUid: string | null = null;

// Persisted copy so a password-session user (no Firebase user, no in-memory state after a cold
// start) can still look their profile up by uid and show name / medical info.
const PROFILE_CACHE_KEY = "@aegis_profile_cache_v1";
const PROFILE_FETCH_TIMEOUT_MS = 8000;

/** fetch() that gives up after `ms` instead of hanging forever (SOS-critical callers wait on it). */
async function fetchWithTimeout(url: string, init: RequestInit = {}, ms = PROFILE_FETCH_TIMEOUT_MS): Promise<Response> {
  if (typeof AbortController === "undefined") return fetch(url, init);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readCachedProfile(): Promise<UserProfile | null> {
  try {
    const raw = await AsyncStorage.getItem(PROFILE_CACHE_KEY);
    return raw ? (JSON.parse(raw) as UserProfile) : null;
  } catch {
    return null;
  }
}

function normalizePhone(phone: string): string {
  return phone.replace(/\D/g, "");
}

function phonesMatch(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return true;
  const da = normalizePhone(a);
  const db = normalizePhone(b);
  return da === db || da.endsWith(db) || db.endsWith(da);
}

export function setCurrentProfile(profile: UserProfile | null): void {
  activeProfileState = profile;
  activeProfileUid = profile?.firebase_uid ?? null;
  try {
    if (profile) void AsyncStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify(profile)).catch(() => undefined);
    else void AsyncStorage.removeItem(PROFILE_CACHE_KEY).catch(() => undefined);
  } catch {
    /* storage unavailable */
  }
}

export function clearCurrentProfile(): void {
  setCurrentProfile(null);
}

// Synchronous read of whatever profile was last loaded via getMyProfile()/saveProfile() —
// for call sites that need a display name/detail right now and can't await a network call.
export function getCachedProfile(): UserProfile | null {
  return activeProfileState;
}

export async function getMyProfile(forceRefreshToken = false): Promise<UserProfile | null> {
  const firebaseUser = auth.currentUser;

  if (firebaseUser) {
    if (activeProfileUid && activeProfileUid !== firebaseUser.uid) {
      clearCurrentProfile();
    }

    try {
      const response = await fetchWithTimeout(`${API_BASE_URL}/users/profile/${firebaseUser.uid}`, {
        headers: await getAuthHeader(forceRefreshToken),
      });
      if (response.ok) {
        const profile: UserProfile = await response.json();
        if (!phonesMatch(profile.phone, firebaseUser.phoneNumber)) {
          console.warn("Profile phone does not match authenticated user — not using stale data.");
          clearCurrentProfile();
          return null;
        }
        setCurrentProfile(profile);
        return profile;
      }
      if (response.status === 404) {
        clearCurrentProfile();
        return null;
      }
    } catch (err) {
      console.warn("Failed to retrieve profile from backend:", err);
    }
    return null;
  }

  // Password-session path: the profile was set from the /auth/login response, but that is lost on
  // a cold start - restore the uid from the persisted copy and fetch the profile from the backend.
  if (!(await getPasswordSessionToken().catch(() => null))) return activeProfileState;
  if (activeProfileState && !forceRefreshToken) return activeProfileState;
  const known = activeProfileState ?? (await readCachedProfile());
  if (!known?.firebase_uid) return activeProfileState;
  try {
    const response = await fetchWithTimeout(`${API_BASE_URL}/users/profile/${known.firebase_uid}`, {
      headers: await getAuthHeader(forceRefreshToken),
    });
    if (response.ok) {
      const profile: UserProfile = await response.json();
      setCurrentProfile(profile);
      return profile;
    }
  } catch (err) {
    console.warn("Failed to retrieve profile from backend (session user):", err);
  }
  // Offline / backend down: the persisted copy is better than showing nothing.
  if (!activeProfileState) activeProfileState = known;
  return activeProfileState;
}

export async function saveProfile(profileData: Partial<UserProfile>): Promise<UserProfile | null> {
  const firebaseUser = auth.currentUser;
  // Password-session users have no Firebase user: use the uid of the profile they logged in with.
  const sessionProfile = firebaseUser ? null : (activeProfileState ?? (await readCachedProfile()));
  const uid = firebaseUser?.uid ?? sessionProfile?.firebase_uid;
  if (!uid) throw new Error("No authenticated user found.");

  const fullData: Record<string, unknown> = {
    firebase_uid: uid,
    full_name: sessionProfile?.full_name,
    phone: firebaseUser?.phoneNumber || profileData.phone || sessionProfile?.phone || null,
    ...profileData,
  };
  // The backend skips None, so a cleared field must be sent as an explicit empty string to clear it.
  for (const key of ["blood_group", "medical_notes"] as const) {
    if (key in fullData && (fullData[key] === null || fullData[key] === undefined)) fullData[key] = "";
  }

  const response = await fetchWithTimeout(`${API_BASE_URL}/users/profile`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await getAuthHeader()) },
    body: JSON.stringify(fullData),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Failed to save profile (${response.status}): ${body}`);
  }

  const saved: UserProfile = await response.json();
  setCurrentProfile(saved);
  return saved;
}

export function parseMedicalNotes(notes?: string | null): { allergies: string; conditions: string; notes: string } {
  const result = { allergies: "", conditions: "", notes: "" };
  if (!notes) return result;

  // Accept both separators: older profiles were saved with " • " by the setup flow.
  for (const part of notes.split(/ [·•] /)) {
    if (part.startsWith("Allergies: ")) result.allergies = part.slice("Allergies: ".length);
    else if (part.startsWith("Conditions: ")) result.conditions = part.slice("Conditions: ".length);
    else if (part.startsWith("Notes: ")) result.notes = part.slice("Notes: ".length);
    else result.notes = result.notes ? `${result.notes} · ${part}` : part;
  }
  return result;
}

export function formatMedicalNotes(allergies: string, conditions: string, notes: string): string | null {
  const parts: string[] = [];
  if (allergies.trim()) parts.push(`Allergies: ${allergies.trim()}`);
  if (conditions.trim()) parts.push(`Conditions: ${conditions.trim()}`);
  if (notes.trim()) parts.push(`Notes: ${notes.trim()}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}
