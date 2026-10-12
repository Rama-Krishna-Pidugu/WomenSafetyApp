/**
 * liveLocationSharing.ts
 *
 * OpenStreetMap + 4.5s Throttled GPS Live Location Sharing Module.
 * Pushes location updates every 4.5 seconds via setInterval independent of OS GPS fix frequency.
 */

import * as Location from "expo-location";
import * as Battery from "expo-battery";
import { getShareUrl } from "./trackingLinkService";
import { getCachedProfile } from "./profileService";
import { safetyCircleApi } from "../api/safetyCircleApi";
import { emitIncidentEvent } from "./incidentSyncService";
import { firebaseAuthService } from "../infrastructure/auth/firebaseAuthService";
import { auth } from "./firebaseConfig";

export interface LiveLocationData {
  sessionId: string;
  userName: string;
  lat: number;
  lng: number;
  updatedAt: number;
  batteryLevel?: number;
  active: boolean;
  isSos?: boolean;
}

export interface StartSharingOptions {
  /** Marks the session as an SOS session in the RTDB payload. */
  isSos?: boolean;
}

const UPDATE_INTERVAL_MS = 4500; // 4.5 seconds tick throttle
const FIREBASE_RTDB_BASE = "https://women-safety-3d446-default-rtdb.firebaseio.com";

export function trackingSessionUrl(sessionId: string): string {
  return `${FIREBASE_RTDB_BASE}/tracking_sessions/${sessionId}.json`;
}

let watchSubscription: Location.LocationSubscription | null = null;
let updateIntervalTimer: ReturnType<typeof setInterval> | null = null;
let activeOptions: StartSharingOptions = {};
let authFailureReported = new Set<string>();
let currentCoords: { lat: number; lng: number } | null = null;

/**
 * RTDB writes require a Firebase ID token (`?auth=`) and an `ownerUid`. The password-login
 * `aegis_session.` token is not a Firebase token, so RTDB would reject it: return null and let
 * callers degrade gracefully (never block SOS).
 */
async function getRtdbAuth(): Promise<{ token: string; ownerUid: string } | null> {
  try {
    const ownerUid = auth.currentUser?.uid;
    const token = await firebaseAuthService.getIdToken();
    if (!ownerUid || !token || token.startsWith("aegis_session.")) return null;
    return { token, ownerUid };
  } catch {
    return null;
  }
}

function reportSharingFailure(sessionId: string, reason: string): void {
  if (authFailureReported.has(sessionId)) return;
  authFailureReported.add(sessionId);
  console.warn(`[liveLocationSharing] ${reason}`);
  void emitIncidentEvent({
    type: "LIVE_SHARING_FAILED",
    incidentId: sessionId,
    source: "LIVE_LOCATION",
    severity: "MEDIUM",
    data: { sessionId, reason },
  });
}

/**
 * Reads the real device battery level (0-100), or undefined if the platform/device
 * doesn't expose one (e.g. some emulators) — never a guessed number.
 */
async function readBatteryLevel(): Promise<number | undefined> {
  try {
    const level = await Battery.getBatteryLevelAsync();
    if (level == null || level < 0) return undefined;
    return Math.round(level * 100);
  } catch {
    return undefined;
  }
}

/**
 * Starts watching GPS position and pushes location updates every 4.5 seconds.
 * Returns the shareable tracking link.
 */
// Bumped by every start/stop so a start that is still awaiting permissions / a GPS fix notices
// that a stop (or a newer start) happened meanwhile and must not leave a watcher or timer behind.
let sharingGeneration = 0;

export async function startLiveLocationSharing(
  sessionId: string,
  userName: string = getCachedProfile()?.full_name || "User",
  options: StartSharingOptions = {}
): Promise<string> {
  const generation = ++sharingGeneration;
  activeOptions = options;
  authFailureReported.delete(sessionId);
  // Clear any existing session timers
  if (updateIntervalTimer) {
    clearInterval(updateIntervalTimer);
    updateIntervalTimer = null;
  }
  if (watchSubscription) {
    watchSubscription.remove();
    watchSubscription = null;
  }

  // Resolve the stable share link in the background (3 s cap, offline fallback) so GPS start
  // is never delayed by the network.
  const shareLinkPromise = getTrackingShareLink(sessionId, options.isSos ? sessionId : undefined);
  void shareLinkPromise.then((trackingUrl) =>
    emitIncidentEvent({
      type: "LIVE_SHARING_STARTED",
      incidentId: sessionId,
      source: "LIVE_LOCATION",
      data: { sessionId, isSos: !!options.isSos, trackingUrl },
    })
  );

  // Request location permissions
  const { status } = await Location.requestForegroundPermissionsAsync();
  if (generation !== sharingGeneration) return shareLinkPromise;
  if (status === "granted") {
    // Acquire immediate position fix
    const initialPos = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.Balanced,
    }).catch(() => null);
    if (generation !== sharingGeneration) return shareLinkPromise;

    if (initialPos) {
      currentCoords = {
        lat: initialPos.coords.latitude,
        lng: initialPos.coords.longitude,
      };
      await pushLocationUpdate(sessionId, userName, currentCoords, true);
    }

    // Record that live sharing started as a real, persisted, timestamped event — visible
    // in the Safety Circle's audit trail — and notify the circle. Best-effort: a failure
    // here must never block the GPS sharing itself, which is the safety-critical path.
    safetyCircleApi
      .emitSafetyEvent(
        "LIVE_LOCATION_STARTED",
        { sessionId, lat: currentCoords?.lat, lng: currentCoords?.lng },
        `${sessionId}_start`
      )
      .catch((err) => console.warn("[liveLocationSharing] Failed to record LIVE_LOCATION_STARTED:", err));

    if (generation !== sharingGeneration) return shareLinkPromise;
    // Subscribe to continuous GPS updates
    const subscription = await Location.watchPositionAsync(
      {
        accuracy: Location.Accuracy.BestForNavigation,
        timeInterval: 2000,
        distanceInterval: 5,
      },
      (pos) => {
        currentCoords = {
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
        };
      }
    );
    if (generation !== sharingGeneration) {
      subscription.remove();
      return shareLinkPromise;
    }
    watchSubscription = subscription;
  }

  // 4.5s setInterval throttle - independent of raw GPS fix frequency
  updateIntervalTimer = setInterval(() => {
    if (currentCoords) {
      void pushLocationUpdate(sessionId, userName, currentCoords, true);
    }
  }, UPDATE_INTERVAL_MS);

  return shareLinkPromise;
}

/**
 * Stops GPS watching and update timer, marking the session active: false.
 * Only patches the `active`/`updatedAt` fields — never overwrites lat/lng, so a session
 * with no GPS fix yet never gets a fabricated coordinate written to it.
 */
export async function stopLiveLocationSharing(sessionId: string): Promise<void> {
  sharingGeneration++;
  if (updateIntervalTimer) {
    clearInterval(updateIntervalTimer);
    updateIntervalTimer = null;
  }
  if (watchSubscription) {
    watchSubscription.remove();
    watchSubscription = null;
  }
  currentCoords = null;
  activeOptions = {};

  try {
    const rtdbAuth = await getRtdbAuth();
    if (!rtdbAuth) {
      reportSharingFailure(sessionId, "No Firebase ID token: cannot mark live session inactive");
      throw new Error("no rtdb auth");
    }
    await fetch(`${trackingSessionUrl(sessionId)}?auth=${encodeURIComponent(rtdbAuth.token)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ active: false, updatedAt: Date.now() }),
    });
  } catch (err) {
    console.warn("[liveLocationSharing] Failed to mark session inactive:", err);
  }

  void emitIncidentEvent({
    type: "LIVE_SHARING_STOPPED",
    incidentId: sessionId,
    source: "LIVE_LOCATION",
    data: { sessionId },
  });

  safetyCircleApi
    .emitSafetyEvent("LIVE_LOCATION_STOPPED", { sessionId }, `${sessionId}_stop`)
    .catch((err) => console.warn("[liveLocationSharing] Failed to record LIVE_LOCATION_STOPPED:", err));
}

/**
 * Returns the shareable tracking link.
 */
export async function getTrackingShareLink(sessionId: string, incidentId?: string): Promise<string> {
  return getShareUrl(sessionId, { incidentId, timeoutMs: 3000 });
}

/**
 * Pushes location payload to Firebase Realtime Database — the single source of truth for
 * live position, read by both FamilyLiveTrackingScreen and web/track.html.
 */
export async function pushLocationUpdate(
  sessionId: string,
  userName: string,
  coords: { lat: number; lng: number },
  active: boolean
): Promise<void> {
  const generation = sharingGeneration;
  const batteryLevel = await readBatteryLevel();
  const rtdbAuth = await getRtdbAuth();
  // Sharing was stopped while this tick was awaiting: a late PUT would re-open the ended session.
  if (active && generation !== sharingGeneration) return;
  if (!rtdbAuth) {
    reportSharingFailure(sessionId, "No Firebase ID token: live location cannot be published");
  }

  const payload = {
    lat: coords.lat,
    lng: coords.lng,
    updatedAt: Date.now(),
    userName: userName,
    ...(batteryLevel !== undefined ? { batteryLevel } : {}),
    active: active,
    ...(activeOptions.isSos ? { isSos: true } : {}),
    ...(rtdbAuth ? { ownerUid: rtdbAuth.ownerUid } : {}),
  };

  const url = rtdbAuth
    ? `${trackingSessionUrl(sessionId)}?auth=${encodeURIComponent(rtdbAuth.token)}`
    : trackingSessionUrl(sessionId);
  fetch(url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).catch((err) => console.warn("[liveLocationSharing] Firebase RTDB sync error:", err));
}

/**
 * Fetches the current live-location snapshot for a session from Firebase RTDB.
 * Returns null on any failure or if the session has no data yet — callers must handle
 * null explicitly rather than falling back to fabricated coordinates.
 */
export async function getLiveLocation(sessionId: string): Promise<LiveLocationData | null> {
  try {
    const response = await fetch(trackingSessionUrl(sessionId));
    if (!response.ok) return null;

    const data = await response.json();
    if (!data) return null;

    return {
      sessionId,
      userName: data.userName ?? "User",
      lat: data.lat,
      lng: data.lng,
      updatedAt: data.updatedAt,
      batteryLevel: data.batteryLevel,
      active: data.active ?? false,
      isSos: Boolean(data.isSos ?? data.is_sos),
    };
  } catch (err) {
    console.warn("[liveLocationSharing] getLiveLocation error:", err);
    return null;
  }
}
