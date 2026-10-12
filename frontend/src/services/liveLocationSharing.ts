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
import { apiClient } from "../api/apiClient";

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
// A fix older than this is not re-published: viewers must see the position age (and "signal lost")
// instead of a stale position that keeps getting a fresh timestamp.
const STALE_FIX_MS = 20_000;
const FIREBASE_RTDB_BASE = "https://women-safety-3d446-default-rtdb.firebaseio.com";

export function trackingSessionUrl(sessionId: string): string {
  return `${FIREBASE_RTDB_BASE}/tracking_sessions/${sessionId}.json`;
}

let watchSubscription: Location.LocationSubscription | null = null;
let updateIntervalTimer: ReturnType<typeof setInterval> | null = null;
let activeOptions: StartSharingOptions = {};
let authFailureReported = new Set<string>();
export interface LiveCoords {
  lat: number;
  lng: number;
  accuracy?: number;
  speed?: number;
  heading?: number;
}

let currentCoords: LiveCoords | null = null;
/** When `currentCoords` was actually measured by the GPS (epoch ms). */
let currentFixAt = 0;
/** Session that owns the single live stream right now (null = nothing is being shared). */
let activeSessionId: string | null = null;
let sharingError: string | null = null;

/** Last reason live sharing could not start (e.g. location permission denied), or null. */
export function getLiveSharingError(): string | null {
  return sharingError;
}

export function getActiveSharingSessionId(): string | null {
  return activeSessionId;
}

// Backend relay (POST /tracking/live): works for aegis_session and Firebase tokens alike.
const RELAY_TIMEOUT_MS = 4000;
const noRetry = (timeout: number) => ({ timeout, _retryCount: 99 } as any);
// At most one relay request in flight: a tick arriving while one is pending is dropped.
let relayInFlight = false;

/** Optional numeric GPS field: undefined unless a real, non-negative finite number. */
function realNumber(v: number | null | undefined): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function coordsFromFix(c: Location.LocationObjectCoords): LiveCoords {
  const accuracy = realNumber(c.accuracy);
  const speed = realNumber(c.speed);
  const heading = realNumber(c.heading);
  return {
    lat: c.latitude,
    lng: c.longitude,
    ...(accuracy !== undefined ? { accuracy } : {}),
    ...(speed !== undefined ? { speed } : {}),
    ...(heading !== undefined ? { heading } : {}),
  };
}

type RelayResult = "ok" | "fail" | "skipped";

async function publishRelay(
  sessionId: string,
  userName: string,
  coords: LiveCoords,
  active: boolean,
  batteryLevel: number | undefined,
  isSos: boolean,
  force = false
): Promise<RelayResult> {
  if (relayInFlight && !force) return "skipped";
  if (!force) relayInFlight = true;
  try {
    const body = {
      session_id: sessionId,
      lat: coords.lat,
      lng: coords.lng,
      ...(coords.accuracy !== undefined ? { accuracy: coords.accuracy } : {}),
      ...(coords.speed !== undefined ? { speed: coords.speed } : {}),
      ...(coords.heading !== undefined ? { heading: coords.heading } : {}),
      ...(batteryLevel !== undefined ? { battery: batteryLevel } : {}),
      active,
      ...(isSos ? { is_sos: true } : {}),
      ...(userName ? { user_name: userName } : {}),
    };
    await apiClient.post("/api/v1/tracking/live", body, noRetry(RELAY_TIMEOUT_MS));
    return "ok";
  } catch (err) {
    console.warn("[liveLocationSharing] Relay publish failed:", err);
    return "fail";
  } finally {
    if (!force) relayInFlight = false;
  }
}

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
  // An SOS stream is never displaced by another share (e.g. Safe Route): the circle keeps watching it.
  if (activeSessionId && activeSessionId !== sessionId && activeOptions.isSos && !options.isSos) {
    return getTrackingShareLink(sessionId);
  }
  const generation = ++sharingGeneration;
  activeSessionId = sessionId;
  sharingError = null;
  currentFixAt = 0;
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
  if (status !== "granted") {
    // Not a silent no-op: record it, expose it, and let the caller/UI tell the user.
    sharingError = "Location permission denied - your live position cannot be shared.";
    reportSharingFailure(sessionId, sharingError);
  }
  if (status === "granted") {
    // Acquire immediate position fix
    const initialPos = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.Balanced,
    }).catch(() => null);
    if (generation !== sharingGeneration) return shareLinkPromise;

    if (initialPos) {
      currentCoords = coordsFromFix(initialPos.coords);
      currentFixAt = initialPos.timestamp || Date.now();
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
        currentCoords = coordsFromFix(pos.coords);
        currentFixAt = pos.timestamp || Date.now();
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
    if (currentCoords && Date.now() - currentFixAt <= STALE_FIX_MS) {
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
  // Only the session that owns the stream may stop it: ending a Safe Route share must not kill an
  // active SOS stream (and vice versa). The foreign session's own server record is still closed.
  if (activeSessionId && activeSessionId !== sessionId) {
    void emitIncidentEvent({
      type: "LIVE_SHARING_STOPPED",
      incidentId: sessionId,
      source: "LIVE_LOCATION",
      data: { sessionId },
    });
    return;
  }
  activeSessionId = null;
  sharingGeneration++;
  if (updateIntervalTimer) {
    clearInterval(updateIntervalTimer);
    updateIntervalTimer = null;
  }
  if (watchSubscription) {
    watchSubscription.remove();
    watchSubscription = null;
  }
  const lastCoords = currentCoords;
  const wasSos = !!activeOptions.isSos;
  currentCoords = null;
  currentFixAt = 0;
  activeOptions = {};

  // Relay final update (independent of RTDB auth). lat/lng are required by the contract, so
  // with no fix ever obtained there is nothing truthful to send and the call is skipped.
  const relayDone: Promise<RelayResult> = lastCoords
    ? readBatteryLevel().then((battery) =>
        publishRelay(sessionId, getCachedProfile()?.full_name || "", lastCoords, false, battery, wasSos, true)
      )
    : Promise.resolve("skipped" as RelayResult);

  let rtdbOk = false;
  try {
    const rtdbAuth = await getRtdbAuth();
    if (!rtdbAuth) {
      throw new Error("no rtdb auth");
    }
    await fetch(`${trackingSessionUrl(sessionId)}?auth=${encodeURIComponent(rtdbAuth.token)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ active: false, updatedAt: Date.now() }),
    });
    rtdbOk = true;
  } catch (err) {
    console.warn("[liveLocationSharing] Failed to mark session inactive via RTDB:", err);
  }
  const relayResult = await relayDone;
  if (!rtdbOk && relayResult !== "ok") {
    reportSharingFailure(sessionId, "Could not mark live session inactive");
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
  coords: LiveCoords,
  active: boolean
): Promise<void> {
  const generation = sharingGeneration;
  const batteryLevel = await readBatteryLevel();
  const rtdbAuth = await getRtdbAuth();
  // Sharing was stopped while this tick was awaiting: a late write would re-open the ended session.
  if (active && generation !== sharingGeneration) return;

  const isSos = !!activeOptions.isSos;
  const relayPromise = publishRelay(sessionId, userName, coords, active, batteryLevel, isSos);

  let rtdbPromise: Promise<boolean> = Promise.resolve(false);
  if (rtdbAuth) {
    const payload = {
      lat: coords.lat,
      lng: coords.lng,
      updatedAt: currentFixAt && currentCoords === coords ? currentFixAt : Date.now(),
      userName: userName,
      ...(batteryLevel !== undefined ? { batteryLevel } : {}),
      active: active,
      ...(isSos ? { isSos: true } : {}),
      ownerUid: rtdbAuth.ownerUid,
    };
    rtdbPromise = fetch(`${trackingSessionUrl(sessionId)}?auth=${encodeURIComponent(rtdbAuth.token)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
      .then((res) => res == null || res.ok !== false)
      .catch((err) => {
        console.warn("[liveLocationSharing] Firebase RTDB sync error:", err);
        return false;
      });
  }

  // Never awaited by callers (must not delay GPS / SOS): report only when BOTH paths failed.
  void Promise.all([relayPromise, rtdbPromise]).then(([relay, rtdbOk]) => {
    if (relay === "fail" && !rtdbOk && generation === sharingGeneration) {
      reportSharingFailure(sessionId, "Live location could not be published (relay and RTDB both failed)");
    }
  });
}

/**
 * Fetches the current live-location snapshot for a session from the backend relay
 * (GET /api/v1/tracking/live/{id}). The old Firebase RTDB endpoint no longer exists.
 * Returns null on any failure or if the session has no data yet - callers must handle null
 * explicitly rather than falling back to fabricated coordinates.
 */
export async function getLiveLocation(sessionId: string): Promise<LiveLocationData | null> {
  try {
    const res = await apiClient.get(`/api/v1/tracking/live/${encodeURIComponent(sessionId)}`, {
      timeout: RELAY_TIMEOUT_MS,
      _retryCount: 99,
    } as any);
    const data = res?.data;
    if (!data || typeof data.lat !== "number" || typeof data.lng !== "number") return null;

    return {
      sessionId,
      userName: data.userName ?? "User",
      lat: data.lat,
      lng: data.lng,
      updatedAt: data.updatedAt,
      batteryLevel: data.batteryLevel ?? undefined,
      active: data.active ?? false,
      isSos: Boolean(data.isSos ?? data.is_sos),
    };
  } catch (err) {
    console.warn("[liveLocationSharing] getLiveLocation error:", err);
    return null;
  }
}
