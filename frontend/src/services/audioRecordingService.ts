/**
 * audioRecordingService.ts
 *
 * Module 6 — Audio Recording Module
 *
 * Records real microphone audio with expo-audio while an SOS is active. Audio is split into
 * rotating segments (default 60s) so evidence is hashed (SHA-256 of the actual file bytes) and
 * uploaded progressively to S3 via evidenceUploadService instead of only at the end.
 *
 * There is NO fake fallback: if the microphone is unavailable or a segment cannot be read,
 * the failure is reported (EVIDENCE_UPLOAD_FAILED timeline event) and nothing is pretended.
 * Failures never throw into the SOS pipeline.
 */

import { Platform } from "react-native";
import { AudioModule, RecordingPresets, requestRecordingPermissionsAsync, setAudioModeAsync } from "expo-audio";
import { emitIncidentEvent } from "./incidentSyncService";
import { enqueueEvidenceUpload, hashFile } from "./evidenceUploadService";

export const AUDIO_SEGMENT_SECONDS = 60;

export interface AudioRecordingResult {
  uri: string;
  fileName: string;
  sizeBytes: number;
  durationSeconds: number;
  checksumSha256: string;
  tamperSeal: string;
  capturedAt: string;
  incidentId?: string;
  segmentIndex: number;
  /** Every segment finalised during this session (last one is this result). */
  segments: AudioRecordingResult[];
}

interface ActiveSession {
  incidentId: string;
  sessionStartMs: number;
  segmentStartMs: number;
  segmentIndex: number;
  recorder: any;
  rotateTimer: ReturnType<typeof setTimeout> | null;
  segments: AudioRecordingResult[];
  currentUri: string | null;
  busy: Promise<void>;
}

let currentSession: ActiveSession | null = null;
/** The start() call currently awaiting permissions / recorder preparation (cancellable by stop()). */
let pendingStart: { cancelled: boolean } | null = null;

const ROTATE_RETRY_MS = 5000;

function reportFailure(incidentId: string, reason: string, extra: Record<string, unknown> = {}): void {
  console.warn(`[AudioRecordingService] ${reason}`);
  void emitIncidentEvent({
    type: "EVIDENCE_UPLOAD_FAILED",
    incidentId,
    source: "EVIDENCE",
    severity: "MEDIUM",
    data: { kind: "audio", reason, ...extra },
  });
}

/** Best-effort stop/release of a recorder nobody will ever collect a file from. */
async function discardRecorder(recorder: any): Promise<void> {
  try {
    await recorder?.stop?.();
  } catch {
    /* never started */
  }
  try {
    recorder?.release?.();
  } catch {
    /* ignore */
  }
}

/** Returns false (and records nothing) if `token` was cancelled while the recorder was preparing. */
async function beginSegment(session: ActiveSession, token?: { cancelled: boolean }): Promise<boolean> {
  const recorder = new AudioModule.AudioRecorder(RecordingPresets.HIGH_QUALITY);
  try {
    await recorder.prepareToRecordAsync();
  } catch (err) {
    await discardRecorder(recorder);
    throw err;
  }
  if (token?.cancelled) {
    await discardRecorder(recorder);
    return false;
  }
  recorder.record();
  session.recorder = recorder;
  session.segmentStartMs = Date.now();
  session.currentUri = recorder.uri ?? null;
  session.rotateTimer = setTimeout(() => void rotate(session), AUDIO_SEGMENT_SECONDS * 1000);
  return true;
}

/** Stops the current recorder and returns the finished, hashed + queued segment (or null on failure). */
async function finishSegment(session: ActiveSession): Promise<AudioRecordingResult | null> {
  if (session.rotateTimer) {
    clearTimeout(session.rotateTimer);
    session.rotateTimer = null;
  }
  const recorder = session.recorder;
  session.recorder = null;
  const index = session.segmentIndex;
  const startMs = session.segmentStartMs;
  if (!recorder) return null;

  let uri: string | null = null;
  let durationSeconds = Math.max(1, Math.round((Date.now() - startMs) / 1000));
  try {
    try {
      const status = recorder.getStatus?.();
      if (status && typeof status.durationMillis === "number" && status.durationMillis > 0) {
        durationSeconds = Math.max(1, Math.round(status.durationMillis / 1000));
      }
    } catch {
      /* wall-clock duration is fine */
    }
    await recorder.stop();
    uri = recorder.uri ?? null;
  } catch (err) {
    reportFailure(session.incidentId, `Could not stop audio recorder: ${String(err)}`, { segment: index });
    return null;
  }
  if (!uri) {
    reportFailure(session.incidentId, "Audio recorder produced no file", { segment: index });
    return null;
  }

  try {
    const { sizeBytes, sha256 } = await hashFile(uri);
    const fileName = uri.split("/").pop() || `sos-audio-${session.incidentId}-seg${index}.m4a`;
    const result: AudioRecordingResult = {
      uri,
      fileName,
      sizeBytes,
      durationSeconds,
      checksumSha256: sha256,
      tamperSeal: `seal:${sha256.slice(0, 8)}…${sha256.slice(-4)}`,
      capturedAt: new Date(startMs).toISOString(),
      incidentId: session.incidentId,
      segmentIndex: index,
      segments: [],
    };
    session.segments.push(result);
    result.segments = session.segments;

    await enqueueEvidenceUpload({
      incidentId: session.incidentId,
      kind: "audio",
      uri,
      fileName,
      contentType: "audio/mp4",
      sizeBytes,
      sha256,
      durationSec: durationSeconds,
    });
    return result;
  } catch (err) {
    reportFailure(session.incidentId, `Could not read recorded audio: ${String(err)}`, { segment: index, uri });
    return null;
  }
}

async function rotate(session: ActiveSession): Promise<void> {
  if (currentSession !== session) return;
  session.busy = session.busy.then(async () => {
    if (currentSession !== session) return;
    await finishSegment(session);
    session.segmentIndex += 1;
    if (currentSession !== session) return;
    try {
      await beginSegment(session);
    } catch (err) {
      reportFailure(session.incidentId, `Could not start next audio segment: ${String(err)}`, {
        segment: session.segmentIndex,
      });
      // Never leave the microphone dark for the rest of the SOS: try again shortly.
      if (currentSession === session && !session.rotateTimer) {
        session.rotateTimer = setTimeout(() => void rotate(session), ROTATE_RETRY_MS);
      }
    }
  });
  await session.busy;
}

/**
 * Starts SOS audio recording. Resolves with the first segment's target URI (may be an empty
 * string if the platform only exposes it after stopping), or null if recording could not start.
 */
export async function startSosAudioRecording(incidentId: string): Promise<string | null> {
  if (currentSession) return currentSession.currentUri ?? "";
  if (pendingStart && !pendingStart.cancelled) return null;
  // stopSosAudioRecording() flips `cancelled`; every await below re-checks it so a late start
  // can never leave an orphan recorder running.
  const token = { cancelled: false };
  pendingStart = token;
  try {
    const perm = await requestRecordingPermissionsAsync();
    if (token.cancelled) return null;
    if (!perm?.granted) {
      reportFailure(incidentId, "Microphone permission denied");
      return null;
    }
    try {
      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
        shouldPlayInBackground: true,
        ...(Platform.OS === "ios" ? { allowsBackgroundRecording: true } : {}),
      });
    } catch (err) {
      console.warn("[AudioRecordingService] setAudioModeAsync failed (continuing):", err);
    }
    if (token.cancelled) return null;

    const session: ActiveSession = {
      incidentId,
      sessionStartMs: Date.now(),
      segmentStartMs: Date.now(),
      segmentIndex: 0,
      recorder: null,
      rotateTimer: null,
      segments: [],
      currentUri: null,
      busy: Promise.resolve(),
    };
    const began = await beginSegment(session, token);
    if (!began || token.cancelled) {
      // stop() arrived while the recorder was preparing/starting: tear it down, keep nothing running.
      if (session.rotateTimer) clearTimeout(session.rotateTimer);
      session.rotateTimer = null;
      await discardRecorder(session.recorder);
      session.recorder = null;
      return null;
    }
    currentSession = session;

    void emitIncidentEvent({
      type: "AUDIO_RECORDING_STARTED",
      incidentId,
      source: "EVIDENCE",
      data: { startedAt: session.sessionStartMs, segmentSeconds: AUDIO_SEGMENT_SECONDS },
    });
    return session.currentUri ?? "";
  } catch (err) {
    reportFailure(incidentId, `Failed to start audio recording: ${String(err)}`);
    return null;
  } finally {
    if (pendingStart === token) pendingStart = null;
  }
}

export function isAudioRecordingActive(): boolean {
  return currentSession !== null;
}

/**
 * Stops recording, finalises the last segment (hash + upload queue) and returns it
 * (with `.segments` listing all segments), or null if nothing was recorded.
 */
export async function stopSosAudioRecording(): Promise<AudioRecordingResult | null> {
  if (pendingStart) pendingStart.cancelled = true; // a start still awaiting permissions/prepare aborts itself
  const session = currentSession;
  if (!session) return null;
  currentSession = null;

  await session.busy.catch(() => undefined);
  const last = await finishSegment(session);

  const totalSeconds = session.segments.reduce((n, s) => n + s.durationSeconds, 0);
  void emitIncidentEvent({
    type: "AUDIO_RECORDING_STOPPED",
    incidentId: session.incidentId,
    source: "EVIDENCE",
    data: {
      segments: session.segments.length,
      durationSeconds: totalSeconds,
      sha256: session.segments.map((s) => s.checksumSha256),
    },
  });
  return last ?? session.segments[session.segments.length - 1] ?? null;
}
