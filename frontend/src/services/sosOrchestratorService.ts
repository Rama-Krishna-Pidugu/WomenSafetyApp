/**
 * sosOrchestratorService.ts
 *
 * Central SOS pipeline orchestrator. This is the single source of truth for
 * "what happens when SOS is triggered." All trigger sources (button, shake,
 * future: volume-button, widget) funnel through triggerSOS().
 *
 * Pipeline (in order, each step is best-effort — failures logged but don't abort):
 *   1. Acquire current GPS location (with last-known-location fallback)
 *   2. Load emergency contacts from contactStorageService
 *   3. Send silent SMS to all contacts  (via sosNativeService)
 *   4. Place silent call to primary contact (via sosNativeService)
 *   5. Show persistent "SOS Active" local notification (via expo-notifications)
 *   6. Persist incident to AsyncStorage (for History screen)
 *   7. Start live location watch → append location updates to incident log
 *
 * Exports:
 *   triggerSOS(source)      → Promise<string>  (returns incidentId)
 *   cancelSOS(incidentId)   → Promise<void>
 *   getIncidents()          → Promise<SOSIncident[]>
 *   getActiveIncidentId()   → string | null
 */

import { Platform, PermissionsAndroid, Linking } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Location from "expo-location";
import * as Notifications from "expo-notifications";
import { contactStorageService } from "./contactStorageService";
import { sendSilentSms, makeSilentCall } from "./sosNativeService";
import { auth } from "./firebaseConfig";
import { syncIncidentEvent, syncIncidentLifecycle } from "./incidentSyncService";
import { gpsTrailService } from "./gpsTrailService";
import { API_BASE_URL } from "../api/config";
import { generateTrackingSessionId, getShareUrl } from "./trackingLinkService";
import { getMyProfile, getCachedProfile } from "./profileService";
import { startLiveLocationSharing, stopLiveLocationSharing } from "./liveLocationSharing";
import * as behaviorAnalysisService from "./behaviorAnalysisService";
import {
  PHOTO_INTERVAL_SECONDS,
  startSosPhotoInterval,
  startSosVideoRecording,
  stopSosPhotoInterval,
  stopSosVideoRecording,
} from "./photoEvidenceService";
import { processUploadQueue } from "./evidenceUploadService";
import { notifySosStarted, notifySosEnded } from "../modules/voice/services/sosSignal";

// ──────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────

export type SOSTriggerSource = "BUTTON" | "SHAKE" | "VOICE" | "JOURNEY";

export type SOSIncidentStatus = "active" | "resolved" | "cancelled";

export interface SOSLocation {
  lat: number;
  lon: number;
  timestamp: number;
  accurate: boolean;
}

export interface SOSLogEntry {
  step: string;
  timestamp: number;
  data?: Record<string, unknown>;
}

export interface SOSIncident {
  id: string;
  source: SOSTriggerSource;
  startTime: number;
  endTime?: number;
  status: SOSIncidentStatus;
  location: SOSLocation | null;
  contactsNotified: string[];
  timeline: SOSLogEntry[];
}

// ──────────────────────────────────────────────────────────────
// Constants
// ──────────────────────────────────────────────────────────────

const INCIDENTS_STORAGE_KEY = "@aegis_incidents_v2";
const LAST_LOCATION_KEY = "@aegis_last_known_location";
const MAX_STORED_INCIDENTS = 50;
const LIVE_LOCATION_INTERVAL_MS = 10_000; // 10 seconds
const LIVE_LOCATION_DISTANCE_M = 10;      // 10 metres

const ACTIVE_SOS_KEY = "@aegis_active_sos_v1";
/** GPS fix and display-name lookups must never hold the SMS back for longer than this. */
const PIPELINE_STEP_TIMEOUT_MS = 5_000;
/** A persisted active SOS older than this is closed on resume instead of resumed. */
const MAX_RESUME_AGE_MS = 12 * 60 * 60 * 1000;

const SOS_NOTIFICATION_CHANNEL_ID = "sos-alerts";
const SOS_NOTIFICATION_ID_PREFIX = "sos-active-";

// ──────────────────────────────────────────────────────────────
// Module-level state (in-memory; re-initialised on app restart)
// ──────────────────────────────────────────────────────────────

let activeIncidentId: string | null = null;
let activeStartedAt = 0;
let locationWatcher: Location.LocationSubscription | null = null;
// Resolves once the backend incident row exists (first sync carrying the first GPS fix), so later
// timeline events never race ahead and create the row without a location.
let backendStarted: Promise<void> = Promise.resolve();
let releaseBackendStarted: () => void = () => undefined;

function beginBackendStart(): void {
  backendStarted = new Promise<void>((resolve) => {
    releaseBackendStarted = resolve;
  });
}

/** Resolves with `fallback` if `promise` does not settle in `ms` (or rejects). */
function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      }
    );
  });
}

async function persistActiveSos(id: string, source: SOSTriggerSource, startTime: number): Promise<void> {
  try {
    await AsyncStorage.setItem(ACTIVE_SOS_KEY, JSON.stringify({ id, source, startTime }));
  } catch {
    // best effort
  }
}

async function clearPersistedActiveSos(): Promise<void> {
  try {
    await AsyncStorage.removeItem(ACTIVE_SOS_KEY);
  } catch {
    // best effort
  }
}

// ──────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────

function generateIncidentId(): string {
  // >= 16 chars and unguessable: this id doubles as the public RTDB tracking session id.
  return generateTrackingSessionId("sos");
}

async function getCachedLocation(): Promise<SOSLocation | null> {
  try {
    const raw = await AsyncStorage.getItem(LAST_LOCATION_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as SOSLocation;
  } catch {
    return null;
  }
}

async function cacheLocation(loc: SOSLocation): Promise<void> {
  try {
    await AsyncStorage.setItem(LAST_LOCATION_KEY, JSON.stringify(loc));
  } catch {
    // Non-critical — best effort
  }
}

/** Display name for SOS messages: cached profile, then a fresh fetch, then a neutral fallback. */
async function resolveUserDisplayName(): Promise<string> {
  try {
    const cached = getCachedProfile()?.full_name?.trim();
    if (cached) return cached;
    const profile = await getMyProfile();
    const name = profile?.full_name?.trim();
    if (name) return name;
  } catch {
    // fall through
  }
  return auth.currentUser?.displayName?.trim() || "";
}

/**
 * Acquires the current GPS position with a timeout fallback to the last
 * cached location. Always caches a successful fix for future fallbacks.
 */
async function acquireLocation(): Promise<SOSLocation | null> {
  try {
    const { status } = await Location.requestForegroundPermissionsAsync();
    if (status === "granted") {
      // Fast path only for a FRESH fix (<= 20 s, <= 100 m): an older last-known position can be
      // hours and kilometres off, which would send help to the wrong place.
      let pos: Location.LocationObject | null = null;
      if (typeof Location.getLastKnownPositionAsync === "function") {
        pos = await Location.getLastKnownPositionAsync({ maxAge: 20_000, requiredAccuracy: 100 });
      }
      if (!pos && typeof Location.getCurrentPositionAsync === "function") {
        // A cold GPS can take minutes: cap it and fall through to the last known position.
        pos = await withTimeout<Location.LocationObject | null>(
          Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }),
          PIPELINE_STEP_TIMEOUT_MS,
          null
        );
      }

      if (pos) {
        const loc: SOSLocation = {
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          timestamp: pos.timestamp,
          accurate: true,
        };
        await cacheLocation(loc);
        return loc;
      }
    }
  } catch (err) {
    console.warn("[sosOrchestrator] Error acquiring GPS position:", err);
  }

  // GPS unavailable — use last known location as fallback
  const cached = await getCachedLocation();
  if (cached) return { ...cached, accurate: false };
  return null;
}

/**
 * Reads and parses the incident list from AsyncStorage.
 * Returns an empty array on any parse/read failure.
 */
async function readIncidents(): Promise<SOSIncident[]> {
  try {
    const raw = await AsyncStorage.getItem(INCIDENTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeIncidents(incidents: SOSIncident[]): Promise<void> {
  try {
    await AsyncStorage.setItem(
      INCIDENTS_STORAGE_KEY,
      JSON.stringify(incidents.slice(0, MAX_STORED_INCIDENTS))
    );
  } catch (err) {
    console.warn("[sosOrchestrator] Failed to persist incidents:", err);
  }
}

async function patchIncident(
  id: string,
  updater: (inc: SOSIncident) => SOSIncident
): Promise<SOSIncident | undefined> {
  const incidents = await readIncidents();
  const idx = incidents.findIndex((i) => i.id === id);
  if (idx === -1) return undefined;
  incidents[idx] = updater(incidents[idx]);
  await writeIncidents(incidents);
  return incidents[idx];
}

/** Local step names that map to a different canonical timeline event type on the backend. */
const BACKEND_STEP_NAMES: Record<string, string> = {
  CALL_PLACED: "CALL_INITIATED",
};

/**
 * Steps whose backend timeline events are emitted directly by the service that performs the
 * work (audio/photo/video recorders) so they are not double-reported here.
 */
const SERVICE_EMITTED_STEPS = new Set([
  "AUDIO_STARTED",
  "AUDIO_STOPPED",
  "VIDEO_STARTED",
  "VIDEO_STOPPED",
  "PHOTO_CAPTURED",
  "PHOTO_INTERVAL_STARTED",
  "PHOTO_INTERVAL_STOPPED",
  "VIDEO_STOP_NO_FILE",
]);

// The video recorder is also the audio recorder (one recorder, mic never contended).
let videoRecordingStarted = false;

async function syncStepToBackend(inc: SOSIncident, rawStep: string, data?: Record<string, unknown>): Promise<void> {
  if (SERVICE_EMITTED_STEPS.has(rawStep)) return;
  const step = BACKEND_STEP_NAMES[rawStep] ?? rawStep;
  // Password-login sessions have no Firebase uid on the client: "me" = the authenticated caller.
  const firebaseUid = auth.currentUser?.uid ?? "me";

  const payload = {
    clientIncidentId: inc.id,
    firebaseUid,
    source: inc.source,
    status: inc.status,
    startedAt: inc.startTime,
    endedAt: inc.endTime,
    location: inc.location,
    step,
    stepData: data,
    occurredAt: Date.now(),
  };

  try {
    if (step === "SOS_TRIGGERED") {
      // Creates the incident row with the first GPS fix and notifies the Safety Circle.
      await syncIncidentLifecycle(payload);
      return;
    }
    // Everything else waits (bounded) for the start call so the row carries the first fix.
    if (activeIncidentId === inc.id || step !== "SOS_ENDED") {
      await withTimeout(backendStarted, 15_000, undefined);
    }
    if (step === "SOS_ENDED") {
      await syncIncidentLifecycle(payload); // closes the row (PATCH-equivalent), queued if offline
      return;
    }
    await syncIncidentEvent(payload);
  } catch (err) {
    console.warn(`[sosOrchestrator] Backend sync failed for step ${step}:`, err);
  }
}

async function appendLog(
  incidentId: string,
  step: string,
  data?: Record<string, unknown>,
  opts: { awaitSync?: boolean } = {}
): Promise<void> {
  const updated = await patchIncident(incidentId, (inc) => ({
    ...inc,
    timeline: [
      ...inc.timeline,
      { step, timestamp: Date.now(), data },
    ],
  }));
  if (updated) {
    const sync = syncStepToBackend(updated, step, data);
    if (opts.awaitSync) await withTimeout(sync, 8_000, undefined);
    else void sync;
  }
}

/** False only when Android reported SEND_SMS as not granted; true everywhere else / when unknown. */
let smsPermissionGranted = true;

async function ensureAndroidPermissions(): Promise<void> {
  if (Platform.OS !== "android") return;
  try {
    const permissions = [
      PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
      PermissionsAndroid.PERMISSIONS.ACCESS_COARSE_LOCATION,
      PermissionsAndroid.PERMISSIONS.SEND_SMS,
      PermissionsAndroid.PERMISSIONS.CALL_PHONE,
    ];
    if (typeof Platform.Version === "number" && Platform.Version >= 33) {
      permissions.push(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
    }
    const result = await PermissionsAndroid.requestMultiple(permissions);
    const sms = (result as Record<string, string> | undefined)?.[PermissionsAndroid.PERMISSIONS.SEND_SMS];
    smsPermissionGranted = sms === undefined || sms === "granted";
  } catch (err) {
    console.warn("[sosOrchestrator] Android permissions request error:", err);
  }
}

async function setupNotificationChannel(): Promise<void> {
  try {
    await Notifications.setNotificationChannelAsync(SOS_NOTIFICATION_CHANNEL_ID, {
      name: "SOS Alerts",
      importance: Notifications.AndroidImportance.HIGH,
      enableLights: true,
      lightColor: "#FF0000",
      enableVibrate: true,
    });
  } catch {
    // Channel creation may fail on iOS or older Android — non-critical
  }
}

async function showSOSActiveNotification(incidentId: string): Promise<void> {
  try {
    await Notifications.scheduleNotificationAsync({
      identifier: `${SOS_NOTIFICATION_ID_PREFIX}${incidentId}`,
      content: {
        title: "🚨 SOS Activated",
        body: "Emergency alerts sent. Tap to open the SOS screen; hold 'end emergency' there to stop.",
        data: { incidentId },
        sticky: true,
      },
      trigger: null,
    });
  } catch (err) {
    console.warn("[sosOrchestrator] Could not show notification:", err);
  }
}

async function dismissSOSNotification(incidentId: string): Promise<void> {
  try {
    await Notifications.dismissNotificationAsync(
      `${SOS_NOTIFICATION_ID_PREFIX}${incidentId}`
    );
  } catch {
    // Non-critical
  }
}

// ──────────────────────────────────────────────────────────────
// Public API
// ──────────────────────────────────────────────────────────────

/**
 * Returns the currently active SOS incident ID, or null if no SOS is active.
 */
export function getActiveIncidentId(): string | null {
  return activeIncidentId;
}

/** Start time (epoch ms) of the active SOS, or 0 when none is active. */
export function getActiveSosStartedAt(): number {
  return activeIncidentId ? activeStartedAt : 0;
}

/**
 * Returns all stored SOS incidents from AsyncStorage, newest first.
 */
export async function getIncidents(): Promise<SOSIncident[]> {
  const incidents = await readIncidents();
  return incidents.sort((a, b) => b.startTime - a.startTime);
}

/**
 * Returns a single stored SOS incident by id, or undefined if not found.
 */
export async function getIncidentById(id: string): Promise<SOSIncident | undefined> {
  const incidents = await readIncidents();
  return incidents.find((i) => i.id === id);
}

/**
 * Starts everything that runs for the lifetime of an SOS: the 4.5 s live-location stream, the GPS
 * trail and the position watcher. Shared by triggerSOS and resumeActiveSOS.
 */
async function startTracking(incidentId: string, senderName: string | undefined): Promise<void> {
  void startLiveLocationSharing(incidentId, senderName || undefined, { isSos: true });
  gpsTrailService.start(incidentId);

  // Never leave a previous watcher behind (resume / defensive): it would keep writing for a dead SOS.
  if (locationWatcher) {
    locationWatcher.remove();
    locationWatcher = null;
  }

  try {
    const watcher = await Location.watchPositionAsync(
      {
        accuracy: Location.Accuracy.BestForNavigation,
        timeInterval: LIVE_LOCATION_INTERVAL_MS,
        distanceInterval: LIVE_LOCATION_DISTANCE_M,
      },
      async (pos) => {
        // A fix delivered after the SOS was ended must not write anything.
        if (activeIncidentId !== incidentId) return;
        const loc: SOSLocation = {
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          timestamp: pos.timestamp,
          accurate: true,
        };
        await cacheLocation(loc);
        void gpsTrailService.recordPoint(incidentId, {
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
          speed: pos.coords.speed,
          heading: pos.coords.heading,
          timestamp: pos.timestamp,
        });
        await patchIncident(incidentId, (inc) => ({ ...inc, location: loc }));
        await appendLog(incidentId, "LOCATION_UPDATE", {
          lat: loc.lat,
          lon: loc.lon,
        });

        // No repeat SMS here: contacts get ONE SMS with the stable tracking link (Step 5) and
        // watch the same page update every ~4.5 s via liveLocationSharing.

        // Module 18: AI Behavior Analysis - best-effort, never blocks the location watcher
        behaviorAnalysisService
          .evaluate({ lat: loc.lat, lon: loc.lon, timestampMs: loc.timestamp })
          .then((alert) => {
            if (!alert) return;
            return appendLog(incidentId, alert.eventType, { detail: alert.detail });
          })
          .catch(() => {
            // Best-effort - a failed behavior check must never affect the SOS pipeline.
          });
      }
    );
    if (activeIncidentId !== incidentId) {
      // Cancelled while the watcher was being created: cancelSOS ran before it existed.
      watcher.remove();
      void stopLiveLocationSharing(incidentId);
      return;
    }
    locationWatcher = watcher;
    await appendLog(incidentId, "LIVE_TRACKING_STARTED", {});
  } catch (err) {
    await appendLog(incidentId, "LIVE_TRACKING_FAILED", {
      reason: String(err),
    });
  }
}

/**
 * Main SOS trigger - runs the full emergency pipeline. Re-entrant safe: while an SOS is active a
 * second trigger (second shake, second tap) returns the running incident instead of starting
 * another pipeline (which would orphan the first one's location watcher).
 *
 * @param source - 'BUTTON' (user pressed the SOS button) or 'SHAKE' (shake trigger)
 * @returns The incidentId (use to track / cancel this incident)
 */
export async function triggerSOS(source: SOSTriggerSource): Promise<string> {
  if (activeIncidentId) return activeIncidentId;

  notifySosStarted();
  // Module 18: fresh incident, fresh behavior-analysis buffer.
  behaviorAnalysisService.reset();

  // Claim the incident id before any await so a cancel that arrives early can find it.
  const incidentId = generateIncidentId();
  activeIncidentId = incidentId;
  activeStartedAt = Date.now();
  beginBackendStart();
  void persistActiveSos(incidentId, source, activeStartedAt);

  // Ensure native Android runtime permissions (SEND_SMS, CALL_PHONE, POST_NOTIFICATIONS)
  await ensureAndroidPermissions();

  // Step 1: Create incident record immediately
  const incident: SOSIncident = {
    id: incidentId,
    source,
    startTime: activeStartedAt,
    status: "active",
    location: null,
    contactsNotified: [],
    timeline: [
      { step: "SOS_TRIGGERED", timestamp: Date.now(), data: { source, triggerSource: source } },
    ],
  };

  const incidents = await readIncidents();
  incidents.unshift(incident);
  await writeIncidents(incidents);
  // True (and the record closed) when the user cancelled while the pipeline was still starting.
  const aborted = async (): Promise<boolean> => {
    if (activeIncidentId === incidentId) return false;
    releaseBackendStarted();
    await patchIncident(incidentId, (inc) =>
      inc.status === "active" ? { ...inc, status: "cancelled", endTime: Date.now() } : inc
    );
    return true;
  };
  if (await aborted()) return incidentId;
  // triggerSOS runs once the countdown has completed and the incident record exists.
  void appendLog(incidentId, "SOS_ACTIVATED", { source, triggerSource: source });

  // Step 2: Get location (bounded; falls back to the last known fix)
  const location = await acquireLocation();
  await patchIncident(incidentId, (inc) => ({ ...inc, location }));

  // Create the backend incident row WITH the first GPS fix and notify the circle (not awaited, so
  // the SMS below is never delayed; later timeline events wait for it so the row is never
  // "no location yet").
  void (async () => {
    try {
      const current = (await getIncidentById(incidentId)) ?? { ...incident, location };
      await syncStepToBackend(current, "SOS_TRIGGERED", { source, triggerSource: source });
    } finally {
      releaseBackendStarted();
    }
  })();

  if (location) {
    await appendLog(incidentId, "LOCATION_ACQUIRED", {
      lat: location.lat,
      lon: location.lon,
      accurate: location.accurate,
    });
  }

  // Steps 3-4: contacts, tracking link and display name in parallel; each bounded so none of them
  // can hold the SMS back.
  const cachedName = getCachedProfile()?.full_name?.trim() || "";
  const [contacts, trackingLink, resolvedName] = await Promise.all([
    contactStorageService.getStoredEmergencyContacts().catch(() => []),
    // Stable short link from the backend; 3 s cap then offline fallback.
    getShareUrl(incidentId, { incidentId, timeoutMs: 3000 }),
    cachedName
      ? Promise.resolve(cachedName)
      : withTimeout(resolveUserDisplayName(), PIPELINE_STEP_TIMEOUT_MS, ""),
  ]);
  const phones = contacts
    .map((c) => (c.phone ?? "").replace(/\s+/g, ""))
    .filter(Boolean);
  const mapsLink = location
    ? `https://maps.google.com/?q=${location.lat},${location.lon}`
    : "Location acquiring...";
  const timeStr = new Date().toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  const senderName = resolvedName;
  const needsHelp = senderName ? `${senderName} needs immediate help!` : "I need immediate help!";
  const message =
    `🚨 SOS EMERGENCY ALERT from Aegis Safety App\n` +
    `${needsHelp} (${timeStr})\n` +
    `Live Map: ${mapsLink}\n` +
    `Live Stream: ${trackingLink}\n` +
    `Coords: ${location ? `${location.lat.toFixed(5)}, ${location.lon.toFixed(5)}` : "Acquiring..."}\n` +
    `Please call me or dispatch emergency services immediately.`;

  // The user may have cancelled while location / link were resolving: do not alert contacts then.
  if (await aborted()) return incidentId;

  // Step 4.5: Module 6 & 7 Automatic Audio, Photo & Video Evidence.
  // Runs BEFORE the SMS and the call: once the dialer / SMS composer is in front, Android blocks
  // background camera and microphone access, so recorders started afterwards capture nothing.
  // The evidence services emit their own backend timeline events (AUDIO_RECORDING_*,
  // VIDEO_RECORDING_*, PHOTO_CAPTURED, EVIDENCE_UPLOAD_FAILED); here we only keep the local log.
  // None of these may block or abort the SOS pipeline.
  // ONE recorder: the video file carries the audio track, so no separate microphone recorder runs
  // (two recorders at once conflict on Android). Photos are then taken on an interval.
  videoRecordingStarted = false;
  try {
    const videoStarted = await startSosVideoRecording(incidentId);
    if (activeIncidentId !== incidentId) {
      // Cancelled while the recorder was awaiting permissions: cancelSOS found nothing to stop,
      // so a recorder that started late would be orphaned. Stop it here.
      if (videoStarted && activeIncidentId === null) {
        try {
          await stopSosVideoRecording();
        } catch (lateErr) {
          console.warn("[sosOrchestrator] Late video recorder stop error:", lateErr);
        }
      }
      await aborted();
      return incidentId;
    }
    if (videoStarted) {
      videoRecordingStarted = true;
      const startedAt = Date.now();
      await appendLog(incidentId, "VIDEO_STARTED", { startedAt, withAudio: true });
      await appendLog(incidentId, "AUDIO_STARTED", { startedAt, viaVideo: true });
    } else {
      await appendLog(incidentId, "VIDEO_START_FAILED", { reason: "recorder did not start (see EVIDENCE_UPLOAD_FAILED)" });
    }
  } catch (videoErr) {
    console.warn("[sosOrchestrator] Video recording start error:", videoErr);
  }

  try {
    if (activeIncidentId === incidentId) {
      startSosPhotoInterval(incidentId);
      await appendLog(incidentId, "PHOTO_INTERVAL_STARTED", { intervalSeconds: PHOTO_INTERVAL_SECONDS });
    }
  } catch (photoErr) {
    console.warn("[sosOrchestrator] Photo interval start error:", photoErr);
  }

  // Step 5: Send silent SMS to all contacts
  if (phones.length > 0) {
    const smsSent = smsPermissionGranted ? await sendSilentSms(phones, message) : false;
    await appendLog(incidentId, "SMS_SENT", {
      numbers: phones,
      success: smsSent,
      message,
    });
    if (!smsSent) {
      // Never silent: record why, then hand the pre-filled message to the system SMS composer so
      // the user can still send it with one tap.
      await appendLog(incidentId, "SMS_FAILED", {
        reason: smsPermissionGranted ? "native SMS send failed" : "SEND_SMS permission not granted",
        fallback: "system_sms_composer",
        count: phones.length,
      });
      try {
        const sep = Platform.OS === "ios" ? "&" : "?";
        await Linking.openURL(`sms:${phones.join(",")}${sep}body=${encodeURIComponent(message)}`);
      } catch (composerErr) {
        console.warn("[sosOrchestrator] SMS composer fallback failed:", composerErr);
      }
    }
    await patchIncident(incidentId, (inc) => ({
      ...inc,
      contactsNotified: phones,
    }));
    await appendLog(incidentId, "CONTACTS_NOTIFIED", { count: phones.length, smsSuccess: smsSent });
  } else {
    await appendLog(incidentId, "SMS_SKIPPED", { reason: "No contacts configured" });
  }

  // Step 6: Call primary contact silently
  if (phones.length > 0) {
    // Short delay so SMS is dispatched before we lock the phone in a call
    await new Promise((r) => setTimeout(r, 800));
    if (await aborted()) return incidentId;
    const callPlaced = await makeSilentCall(phones[0]);
    await appendLog(incidentId, "CALL_PLACED", {
      number: phones[0],
      success: callPlaced,
    });
  }

  // Step 7: Show persistent notification
  if (await aborted()) return incidentId;
  await setupNotificationChannel();
  await showSOSActiveNotification(incidentId);

  // Step 8: live location stream + GPS trail + watcher
  if (await aborted()) return incidentId;
  await startTracking(incidentId, senderName || undefined);

  return incidentId;
}

/**
 * Resumes an SOS that was running when the process was killed: restores the active state and
 * restarts live sharing / GPS trail so contacts keep seeing the position, and returns the incident
 * id so the UI can reopen the SOS screen (where the user can end it). A stale record
 * (older than 12 h) is closed on the backend instead. Returns null when nothing is to resume.
 */
export async function resumeActiveSOS(): Promise<string | null> {
  if (activeIncidentId) return activeIncidentId;
  let persisted: { id: string; source: SOSTriggerSource; startTime: number } | null = null;
  try {
    const raw = await AsyncStorage.getItem(ACTIVE_SOS_KEY);
    persisted = raw ? JSON.parse(raw) : null;
  } catch {
    persisted = null;
  }
  if (!persisted?.id) return null;

  const stored = await getIncidentById(persisted.id);
  if (stored && stored.status !== "active") {
    await clearPersistedActiveSos();
    return null;
  }
  if (Date.now() - persisted.startTime > MAX_RESUME_AGE_MS) {
    const base: SOSIncident = stored ?? {
      id: persisted.id,
      source: persisted.source ?? "BUTTON",
      startTime: persisted.startTime,
      status: "active",
      location: null,
      contactsNotified: [],
      timeline: [],
    };
    await syncStepToBackend({ ...base, status: "cancelled", endTime: Date.now() }, "SOS_ENDED", {
      reason: "stale_on_resume",
    });
    await patchIncident(persisted.id, (inc) => ({ ...inc, status: "cancelled", endTime: Date.now() }));
    await clearPersistedActiveSos();
    return null;
  }

  activeIncidentId = persisted.id;
  activeStartedAt = persisted.startTime;
  releaseBackendStarted();
  notifySosStarted();
  await appendLog(persisted.id, "SOS_RESUMED", { reason: "process_restart" });
  await startTracking(persisted.id, getCachedProfile()?.full_name?.trim() || undefined);
  return persisted.id;
}

/**
 * Cancels an active SOS incident:
 *   - Stops the live location watcher
 *   - Dismisses the SOS notification
 *   - Marks the incident as resolved in AsyncStorage and closes it on the backend
 *   - Clears the active incident ID
 *
 * @param incidentId - The ID returned by triggerSOS()
 * @param status     - 'resolved' (user confirmed safe) or 'cancelled' (accidental)
 */
export async function cancelSOS(
  incidentId: string,
  status: "resolved" | "cancelled" = "resolved"
): Promise<void> {
  // Clear first so an in-flight triggerSOS notices the cancel and stops its remaining steps.
  if (activeIncidentId === incidentId) {
    activeIncidentId = null;
    activeStartedAt = 0;
  }
  void clearPersistedActiveSos();
  notifySosEnded();
  // Stop 4.5s live location sharing stream
  void stopLiveLocationSharing(incidentId);
  void gpsTrailService.stop(incidentId);
  // Module 18: incident is ending, clear the behavior-analysis buffer.
  behaviorAnalysisService.reset();

  // Module 6 & 7: stop recorders. Each finished segment is already hashed and queued for upload
  // by its service, which also emits AUDIO_RECORDING_STOPPED / VIDEO_RECORDING_STOPPED.
  try {
    const photoCount = await stopSosPhotoInterval();
    if (photoCount > 0) {
      await appendLog(incidentId, "PHOTO_INTERVAL_STOPPED", { count: photoCount, uploadStatus: "PENDING_UPLOAD" });
    }
  } catch (photoErr) {
    console.warn("[sosOrchestrator] Photo interval stop error:", photoErr);
  }

  try {
    const videoResult = await stopSosVideoRecording();
    if (videoResult) {
      const durationSeconds = videoResult.segments.reduce((n, s) => n + s.durationSeconds, 0);
      await appendLog(incidentId, "VIDEO_STOPPED", {
        durationSeconds,
        sizeBytes: videoResult.sizeBytes,
        sha256: videoResult.sha256,
        uploadStatus: "PENDING_UPLOAD",
      });
      await appendLog(incidentId, "AUDIO_STOPPED", { durationSeconds, viaVideo: true });
    } else if (videoRecordingStarted) {
      // Never silent: recorder was started but nothing came back.
      await appendLog(incidentId, "VIDEO_STOP_NO_FILE", {
        reason: "Video recorder was running but produced no file (see EVIDENCE_UPLOAD_FAILED events for the cause)",
      });
    }
  } catch (videoErr) {
    console.warn("[sosOrchestrator] Video recording stop error:", videoErr);
    await appendLog(incidentId, "VIDEO_STOP_NO_FILE", { reason: `Exception while stopping video: ${String(videoErr)}` });
  } finally {
    videoRecordingStarted = false;
  }

  // Resume any evidence uploads that are waiting (offline / backoff).
  void processUploadQueue({ ignoreBackoff: true }).catch(() => undefined);

  // Stop live location tracking
  if (locationWatcher) {
    locationWatcher.remove();
    locationWatcher = null;
  }

  // Clear active incident
  if (activeIncidentId === incidentId) {
    activeIncidentId = null;
  }

  // Dismiss notification
  await dismissSOSNotification(incidentId);

  // Mark incident as ended in storage
  await patchIncident(incidentId, (inc) => ({
    ...inc,
    status,
    endTime: Date.now(),
  }));
  // cancelSOS is only reached when the user ends the SOS (SosScreen passes "resolved").
  await appendLog(incidentId, "SOS_CANCELLED", { status });
  // Closes the backend incident (RESOLVED/CANCELLED) and tells the circle; queued if offline.
  await appendLog(incidentId, "SOS_ENDED", { status }, { awaitSync: true });
}
