/**
 * Automatic safety-photo capture while a Safe Journey SOS is active.
 * Started when the backend opens the 15-minute photo window (stage 3). Captures through the
 * existing evidence camera + presign upload pipeline. Never throws into the SOS flow.
 */
import { captureEvidencePhoto, hasEvidenceCameraPermission, releaseEvidenceCamera } from '../../services/photoEvidenceService';
import { privacyApi } from './privacyApi';
import { logger } from '../../utils/logger';

export const CAPTURE_INTERVAL_MS = 20_000;
export const MAX_CAPTURE_MS = 15 * 60_000;
export const MAX_PHOTOS = 45;
const MAX_CONSECUTIVE_FAILURES = 5;

export interface CaptureState {
  active: boolean;
  incidentId: string | null;
  photos: number;
  startedAt: number | null;
}

const IDLE: CaptureState = { active: false, incidentId: null, photos: 0, startedAt: null };

let state: CaptureState = IDLE;
let timer: ReturnType<typeof setTimeout> | null = null;
let inFlight = false;
let failures = 0;
let linkedSosId: string | null = null;
const listeners = new Set<() => void>();

function set(next: CaptureState): void {
  state = next;
  listeners.forEach((l) => l());
}

export function getCaptureState(): CaptureState {
  return state;
}

export function subscribeCapture(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function activeSosId(): string | null {
  try {
    // lazy: the orchestrator pulls in native modules we do not want at import time
    return require('../../services/sosOrchestratorService').getActiveIncidentId?.() ?? null;
  } catch {
    return null;
  }
}

function schedule(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void tick(), CAPTURE_INTERVAL_MS);
}

async function tick(): Promise<void> {
  if (!state.active || !state.incidentId) return;
  if (Date.now() - (state.startedAt ?? 0) >= MAX_CAPTURE_MS || state.photos >= MAX_PHOTOS) {
    stopSafetyPhotoCapture('limit reached');
    return;
  }
  // The SOS was cancelled or resolved: stop.
  if (linkedSosId && activeSosId() !== linkedSosId) {
    stopSafetyPhotoCapture('sos ended');
    return;
  }
  if (!inFlight) {
    inFlight = true;
    try {
      const shot = await captureEvidencePhoto(state.incidentId, 'back');
      releaseEvidenceCamera();
      if (!state.active) return;
      if (shot) {
        failures = 0;
        set({ ...state, photos: state.photos + 1 });
      } else if (++failures >= MAX_CONSECUTIVE_FAILURES) {
        stopSafetyPhotoCapture('camera unavailable');
        return;
      }
    } catch (err) {
      logger.warn('[safetyPhotoCapture] capture failed', err);
    } finally {
      inFlight = false;
    }
  }
  if (state.active) schedule();
}

/** Starts capturing for `incidentId`. Returns false (silently) if capture cannot run. */
export async function startSafetyPhotoCapture(incidentId: string): Promise<boolean> {
  try {
    if (state.active) return true;
    if (!(await hasEvidenceCameraPermission())) {
      logger.info('[safetyPhotoCapture] camera permission missing, skipping safety photos');
      return false;
    }
    failures = 0;
    inFlight = false;
    linkedSosId = activeSosId();
    set({ active: true, incidentId, photos: 0, startedAt: Date.now() });
    await tick();
    return true;
  } catch (err) {
    logger.warn('[safetyPhotoCapture] could not start', err);
    return false;
  }
}

export function stopSafetyPhotoCapture(reason = 'stopped'): void {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!state.active) return;
  logger.info(`[safetyPhotoCapture] stopped: ${reason}`);
  set(IDLE);
}

/** User pressed Stop: stop capturing and end the safety team access right away. */
export async function stopAndRevoke(): Promise<void> {
  const incidentId = state.incidentId;
  stopSafetyPhotoCapture('user stopped');
  if (!incidentId) return;
  try {
    await privacyApi.revoke(incidentId);
  } catch (err) {
    logger.warn('[safetyPhotoCapture] revoke failed', err);
  }
}
