/**
 * photoEvidenceService.ts
 *
 * Module 7 — Photo & Video Evidence Capture Service
 *
 * Captures REAL photos and video through expo-camera, via the invisible <EvidenceCameraHost />
 * (src/components/app/EvidenceCameraHost.tsx) which registers a controller with this module.
 * Every file is hashed (SHA-256 of the actual bytes) and handed to evidenceUploadService
 * (S3 presigned upload, persistent offline queue).
 *
 * Evidence is NOT copied into the device gallery: a visible album would let anyone holding the
 * phone see or delete it. Files stay in app-private storage until uploaded.
 *
 * Audio is the primary evidence: startSosVideoRecording() always runs the independent expo-audio
 * recorder (audioRecordingService) and treats video / photos as additive, so a denied camera
 * permission, a backgrounded app or a failing camera never silences the microphone.
 *
 * Safety rule: nothing here ever throws into, or blocks, the SOS flow. If the camera host is not
 * mounted or permission is denied, an EVIDENCE_UPLOAD_FAILED event is logged and the flow continues.
 * No placeholder/fake media is ever produced.
 */

import { Camera } from "expo-camera";
import { emitIncidentEvent } from "./incidentSyncService";
import { enqueueEvidenceUpload, hashFile } from "./evidenceUploadService";
import { startSosAudioRecording, stopSosAudioRecording } from "./audioRecordingService";

export type CameraFacing = "front" | "back";

export const VIDEO_SEGMENT_SECONDS = 60;

/** Implemented by <EvidenceCameraHost /> and registered while it is mounted. */
export interface EvidenceCameraController {
  /** `whileRecording` grabs a still from the running video without interrupting it (null if unsupported). */
  takePicture(facing: CameraFacing, opts?: { whileRecording?: boolean }): Promise<{ uri: string } | null>;
  /** Resolves with the recorded file when recording ends (stopRecording() or maxDuration). Records WITH audio unless opts.mute. */
  recordVideo(facing: CameraFacing, maxDurationSec: number, opts?: { mute?: boolean }): Promise<{ uri: string } | null>;
  stopRecording(): void;
  /** Unmounts the camera view so the hardware is released. */
  release(): void;
}

let controller: EvidenceCameraController | null = null;

export function registerEvidenceCamera(ctrl: EvidenceCameraController | null): void {
  controller = ctrl;
}

export function isEvidenceCameraAvailable(): boolean {
  return controller !== null;
}

export interface PhotoCaptureResult {
  uri: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  capturedAt: string;
  incidentId: string;
  facing: CameraFacing;
}

export interface VideoRecordingResult {
  uri: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  durationSeconds: number;
  capturedAt: string;
  incidentId: string;
  segmentIndex: number;
  segments: VideoRecordingResult[];
}

function reportFailure(
  incidentId: string,
  kind: "photo" | "video" | "audio",
  reason: string,
  extra: Record<string, unknown> = {}
): void {
  console.warn(`[PhotoEvidenceService] ${kind}: ${reason}`);
  void emitIncidentEvent({
    type: "EVIDENCE_UPLOAD_FAILED",
    incidentId,
    source: "EVIDENCE",
    severity: "MEDIUM",
    data: { kind, reason, ...extra },
  });
}

async function ensureCameraPermission(): Promise<boolean> {
  try {
    const res = await Camera.requestCameraPermissionsAsync();
    return !!res?.granted;
  } catch {
    return false;
  }
}

/** True only if camera permission is already granted (never prompts). */
export async function hasEvidenceCameraPermission(): Promise<boolean> {
  try {
    const res = await Camera.getCameraPermissionsAsync();
    return !!res?.granted;
  } catch {
    return false;
  }
}

/** Releases the camera hardware between periodic captures. */
export function releaseEvidenceCamera(): void {
  releaseCamera();
}

function releaseCamera(): void {
  try {
    controller?.release();
  } catch {
    /* ignore */
  }
}

/** Captures one photo with the given camera. Returns null (after logging) on any failure. */
export async function captureEvidencePhoto(
  incidentId: string,
  facing: CameraFacing = "back",
  opts: { duringRecording?: boolean } = {}
): Promise<PhotoCaptureResult | null> {
  try {
    if (verificationHold) return null; // camera is lent to face verification; not a failure
    if (!controller) {
      reportFailure(incidentId, "photo", "Camera host is not mounted", { facing });
      return null;
    }
    if (!(await ensureCameraPermission())) {
      reportFailure(incidentId, "photo", "Camera permission denied", { facing });
      return null;
    }
    const startedAt = Date.now();
    const pic = await controller.takePicture(facing, opts.duringRecording ? { whileRecording: true } : undefined);
    if (!pic?.uri) {
      // A still taken during video is best-effort: the caller falls back, so it is not a failure.
      if (!opts.duringRecording) reportFailure(incidentId, "photo", "Camera returned no image", { facing });
      return null;
    }
    const { sizeBytes, sha256 } = await hashFile(pic.uri);
    const fileName = `photo_${incidentId}_${facing}_${startedAt}.jpg`;
    const result: PhotoCaptureResult = {
      uri: pic.uri,
      fileName,
      sizeBytes,
      sha256,
      capturedAt: new Date(startedAt).toISOString(),
      incidentId,
      facing,
    };
    void emitIncidentEvent({
      type: "PHOTO_CAPTURED",
      incidentId,
      source: "EVIDENCE",
      occurredAt: startedAt,
      data: { facing, fileName, sizeBytes, sha256 },
    });
    await enqueueEvidenceUpload({
      incidentId,
      kind: "photo",
      uri: pic.uri,
      fileName,
      contentType: "image/jpeg",
      sizeBytes,
      sha256,
    });
    return result;
  } catch (err) {
    if (!opts.duringRecording) reportFailure(incidentId, "photo", `Photo capture failed: ${String(err)}`, { facing });
    return null;
  }
}

/** Captures a front and a rear snapshot. Returns whatever succeeded (possibly empty). */
export async function startSosPhotoCapture(incidentId: string): Promise<PhotoCaptureResult[]> {
  const results: PhotoCaptureResult[] = [];
  for (const facing of ["front", "back"] as CameraFacing[]) {
    const r = await captureEvidencePhoto(incidentId, facing);
    if (r) results.push(r);
  }
  releaseCamera();
  return results;
}

// ──────────────────────────────────────────────────────────────
// Video (rear camera, rotating 60s segments, WITH audio)
// ──────────────────────────────────────────────────────────────

const MAX_REPORTED_VIDEO_FAILURES = 3;
const VIDEO_RETRY_MAX_DELAY_MS = 30000;
/**
 * Safety net only: the verification route resumes evidence when it closes. It must outlast a real face
 * check (positioning + network); resuming earlier puts a second CameraView on the single camera.
 */
export const VERIFICATION_HOLD_MAX_MS = 120000;
const VIDEO_RETRY_DELAY_MS = 2000;

interface VideoSession {
  incidentId: string;
  active: boolean;
  /** Record without audio (microphone permission missing). */
  mute: boolean;
  segments: VideoRecordingResult[];
  loop: Promise<void>;
  /** True while the camera is handed to another consumer (face verification / photo burst). */
  paused: boolean;
  /** Resolved by the loop once the segment is finalised and the camera is released. */
  onPaused?: () => void;
  /** Resolved to let the loop continue after a pause (or to let it exit on stop). */
  resume?: () => void;
  /** Interrupts the retry back-off sleep (stop). */
  retryWake?: () => void;
}

let videoSession: VideoSession | null = null;

async function finaliseVideoSegment(
  session: VideoSession,
  uri: string,
  startMs: number,
  index: number
): Promise<void> {
  try {
    const { sizeBytes, sha256 } = await hashFile(uri);
    const durationSeconds = Math.max(1, Math.round((Date.now() - startMs) / 1000));
    const fileName = `video_${session.incidentId}_${startMs}.mp4`;
    session.segments.push({
      uri,
      fileName,
      sizeBytes,
      sha256,
      durationSeconds,
      capturedAt: new Date(startMs).toISOString(),
      incidentId: session.incidentId,
      segmentIndex: index,
      segments: session.segments,
    });
    await enqueueEvidenceUpload({
      incidentId: session.incidentId,
      kind: "video",
      uri,
      fileName,
      contentType: "video/mp4",
      sizeBytes,
      sha256,
      durationSec: durationSeconds,
    });
  } catch (err) {
    reportFailure(session.incidentId, "video", `Could not read recorded video: ${String(err)}`, { segment: index });
  }
}

/** If the session is paused, releases the camera, signals the pauser and waits for resume/stop. */
async function parkIfPaused(session: VideoSession): Promise<void> {
  if (!session.active || !session.paused) return;
  releaseCamera();
  session.onPaused?.();
  await new Promise<void>((resolve) => {
    session.resume = resolve;
  });
}

async function videoLoop(session: VideoSession): Promise<void> {
  let index = 0;
  let failures = 0;
  while (session.active && controller) {
    await parkIfPaused(session);
    if (!session.active || !controller) break;
    const startMs = Date.now();
    let file: { uri: string } | null = null;
    let error: string | null = null;
    try {
      file = await controller.recordVideo("back", VIDEO_SEGMENT_SECONDS, { mute: session.mute });
    } catch (err) {
      error = `Video recording failed: ${String(err)}`;
    }
    if (file?.uri) {
      failures = 0;
      await finaliseVideoSegment(session, file.uri, startMs, index);
      index += 1;
    } else if (session.paused || !session.active) {
      // Stopped on purpose (verification / photo burst / end of SOS) before a file existed.
    } else {
      failures += 1;
      // Video is additive (audio keeps recording on its own): never give up for good, because the
      // camera works again as soon as the app is foregrounded. Back off and stay quiet after a few reports.
      if (failures <= MAX_REPORTED_VIDEO_FAILURES || failures % 20 === 0) {
        reportFailure(session.incidentId, "video", error ?? "Camera returned no video", {
          segment: index,
          attempt: failures,
        });
      }
      releaseCamera();
      const delay = Math.min(VIDEO_RETRY_MAX_DELAY_MS, VIDEO_RETRY_DELAY_MS * 2 ** Math.min(failures - 1, 4));
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, delay);
        session.retryWake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      session.retryWake = undefined;
    }
  }
  releaseCamera();
  session.onPaused?.();
}

/** Bumped by every stop so a start still awaiting permissions/recorders knows it was cancelled. */
let startGeneration = 0;

/**
 * Starts SOS evidence recording. The independent microphone recorder ALWAYS runs (segmented, uploaded);
 * rear-camera video is additive. Resolves true if audio OR video started. Never throws.
 */
export async function startSosVideoRecording(incidentId: string): Promise<boolean> {
  if (videoSession?.active) return true;
  const gen = ++startGeneration;
  const cancelled = () => gen !== startGeneration;
  try {
    // 1. Audio first: it must not depend on camera permission, the camera host or the foreground state.
    let audioStarted = false;
    try {
      audioStarted = (await startSosAudioRecording(incidentId)) !== null;
    } catch (err) {
      reportFailure(incidentId, "audio", `Audio start failed: ${String(err)}`);
    }
    if (cancelled()) {
      await stopSosAudioRecording().catch(() => null);
      return false;
    }

    // 2. Video (additive).
    let videoStarted = false;
    try {
      if (!controller) {
        reportFailure(incidentId, "video", "Camera host is not mounted");
      } else if (!(await ensureCameraPermission())) {
        reportFailure(incidentId, "video", "Camera permission denied");
      } else {
        // With the microphone recorder running it is the only mic consumer: the video is recorded
        // silent so the two never fight over the input (they conflict on Android).
        let mute = audioStarted;
        if (!mute) {
          try {
            const mic = await Camera.requestMicrophonePermissionsAsync();
            if (!mic?.granted) mute = true;
          } catch {
            mute = true;
          }
          if (mute) {
            reportFailure(incidentId, "audio", "Microphone permission denied: video is recorded without audio");
          }
        }
        if (cancelled()) {
          if (audioStarted) await stopSosAudioRecording().catch(() => null);
          return false;
        }
        const session: VideoSession = {
          incidentId,
          active: true,
          mute,
          segments: [],
          loop: Promise.resolve(),
          paused: false,
        };
        videoSession = session;
        session.loop = videoLoop(session).catch((err) =>
          reportFailure(incidentId, "video", `Video loop crashed: ${String(err)}`)
        );
        void emitIncidentEvent({
          type: "VIDEO_RECORDING_STARTED",
          incidentId,
          source: "EVIDENCE",
          data: { facing: "back", segmentSeconds: VIDEO_SEGMENT_SECONDS, withAudio: !mute, audioRecorder: audioStarted },
        });
        videoStarted = true;
      }
    } catch (err) {
      reportFailure(incidentId, "video", `Failed to start video: ${String(err)}`);
    }
    return audioStarted || videoStarted;
  } catch (err) {
    reportFailure(incidentId, "video", `Failed to start evidence recording: ${String(err)}`);
    return false;
  }
}

let verificationHold = false;
let verificationTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Ends the current video segment cleanly (it is still hashed, saved and queued), releases the
 * hardware and parks the video loop until resumeVideoInternal(). Resolves once the camera is free.
 */
async function pauseVideoInternal(): Promise<void> {
  const session = videoSession;
  if (!session?.active) {
    releaseCamera();
    return;
  }
  session.paused = true;
  const paused = new Promise<void>((resolve) => {
    session.onPaused = resolve;
  });
  try {
    controller?.stopRecording();
  } catch {
    /* not recording */
  }
  await Promise.race([paused, new Promise<void>((r) => setTimeout(r, 5000))]);
  releaseCamera();
}

function resumeVideoInternal(): void {
  const session = videoSession;
  if (session) {
    session.paused = false;
    session.resume?.();
    session.resume = undefined;
  }
}

/**
 * Hands the (single) camera to the face-verification screen: segments the running video
 * (nothing is lost), releases the hardware and blocks further evidence captures until
 * resumeEvidenceCameraAfterVerification() or VERIFICATION_HOLD_MAX_MS, whichever comes first. Only the
 * camera/video is paused: the microphone recorder keeps running. Resolves once the camera is free. Never throws.
 */
export async function pauseEvidenceCameraForVerification(): Promise<void> {
  verificationHold = true;
  // Safety net: never leave the camera suspended if the verification screen forgets to resume.
  if (verificationTimer) clearTimeout(verificationTimer);
  verificationTimer = setTimeout(() => {
    verificationTimer = null;
    resumeEvidenceCameraAfterVerification();
  }, VERIFICATION_HOLD_MAX_MS);
  try {
    await pauseVideoInternal();
  } catch {
    releaseCamera();
  }
}

/** Re-enables evidence capture; continues video recording if the SOS is still active. */
export function resumeEvidenceCameraAfterVerification(): void {
  verificationHold = false;
  if (verificationTimer) {
    clearTimeout(verificationTimer);
    verificationTimer = null;
  }
  resumeVideoInternal();
}

export function isVideoRecordingActive(): boolean {
  return !!videoSession?.active;
}

/**
 * Stops BOTH recorders (video + microphone), waits for the last segments to be hashed/queued and
 * returns the last video segment (null if no video was produced).
 */
export async function stopSosVideoRecording(): Promise<VideoRecordingResult | null> {
  startGeneration += 1; // cancels a start still awaiting permissions
  verificationHold = false; // the SOS is over; nothing is waiting on the camera any more
  if (verificationTimer) {
    clearTimeout(verificationTimer);
    verificationTimer = null;
  }
  const audioStop = stopSosAudioRecording().catch((err) => {
    console.warn("[PhotoEvidenceService] audio stop failed:", err);
    return null;
  });
  const session = videoSession;
  if (!session) {
    await audioStop;
    return null;
  }
  session.active = false;
  session.paused = false;
  videoSession = null;
  session.resume?.();
  session.retryWake?.();
  try {
    controller?.stopRecording();
  } catch {
    /* ignore */
  }
  await session.loop;
  await audioStop;
  if (session.segments.length === 0) {
    reportFailure(session.incidentId, "video", "Video recording stopped but no file was produced");
  }
  void emitIncidentEvent({
    type: "VIDEO_RECORDING_STOPPED",
    incidentId: session.incidentId,
    source: "EVIDENCE",
    data: {
      segments: session.segments.length,
      durationSeconds: session.segments.reduce((n, s) => n + s.durationSeconds, 0),
      sha256: session.segments.map((s) => s.sha256),
    },
  });
  return session.segments[session.segments.length - 1] ?? null;
}

// ──────────────────────────────────────────────────────────────
// Periodic photos for the whole SOS
// ──────────────────────────────────────────────────────────────

/**
 * Seconds between photos during an SOS. NOTE: cheap on-device "person present" detection is not
 * available with the current dependencies (it needs a native ML library such as ML Kit / Vision
 * Camera frame processors), so every interval photo is kept and uploaded; the backend tags
 * faces_detected after upload.
 */
export const PHOTO_INTERVAL_SECONDS = 10;
/** If stills cannot be taken while video is recording, video is briefly segmented this often instead. */
export const PHOTO_INTERRUPT_INTERVAL_SECONDS = 30;

interface PhotoSession {
  incidentId: string;
  active: boolean;
  count: number;
  /** Device cannot take a still while recording: interrupt (segment) the video instead. */
  interruptMode: boolean;
  /** Consecutive failed stills-while-recording (the first can fail while the camera is still warming up). */
  stillFailures: number;
  lastInterruptAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  wake?: () => void;
  loop: Promise<void>;
}

let photoSession: PhotoSession | null = null;

async function photoTick(s: PhotoSession): Promise<void> {
  if (verificationHold) return;
  if (videoSession?.active) {
    if (!s.interruptMode) {
      const r = await captureEvidencePhoto(s.incidentId, "back", { duringRecording: true });
      if (r) {
        s.count += 1;
        s.stillFailures = 0;
        return;
      }
      s.stillFailures += 1;
      if (s.stillFailures < 2) return;
      s.interruptMode = true;
      console.warn("[PhotoEvidenceService] stills while recording unsupported; segmenting video for photos");
    }
    if (Date.now() - s.lastInterruptAt < PHOTO_INTERRUPT_INTERVAL_SECONDS * 1000) return;
    s.lastInterruptAt = Date.now();
    await pauseVideoInternal();
    try {
      for (const facing of ["front", "back"] as CameraFacing[]) {
        if (!s.active) break;
        if (await captureEvidencePhoto(s.incidentId, facing)) s.count += 1;
      }
    } finally {
      releaseCamera();
      if (!verificationHold) resumeVideoInternal();
    }
    return;
  }
  for (const facing of ["front", "back"] as CameraFacing[]) {
    if (!s.active) break;
    if (await captureEvidencePhoto(s.incidentId, facing)) s.count += 1;
  }
  releaseCamera();
}

/** Takes photos every PHOTO_INTERVAL_SECONDS until stopSosPhotoInterval(). Never throws. */
export function startSosPhotoInterval(incidentId: string, intervalSec: number = PHOTO_INTERVAL_SECONDS): void {
  if (photoSession?.active) return;
  const s: PhotoSession = {
    incidentId,
    active: true,
    count: 0,
    interruptMode: false,
    stillFailures: 0,
    lastInterruptAt: 0,
    timer: null,
    loop: Promise.resolve(),
  };
  photoSession = s;
  s.loop = (async () => {
    while (s.active) {
      try {
        await photoTick(s);
      } catch (err) {
        reportFailure(incidentId, "photo", `Interval photo failed: ${String(err)}`);
      }
      if (!s.active) break;
      await new Promise<void>((resolve) => {
        s.wake = resolve;
        s.timer = setTimeout(resolve, intervalSec * 1000);
      });
    }
  })();
}

export function isPhotoIntervalActive(): boolean {
  return !!photoSession?.active;
}

/** Stops the photo interval, waits for an in-flight capture, returns how many photos were taken. */
export async function stopSosPhotoInterval(): Promise<number> {
  const s = photoSession;
  if (!s) return 0;
  s.active = false;
  photoSession = null;
  if (s.timer) clearTimeout(s.timer);
  s.wake?.();
  await s.loop.catch(() => undefined);
  return s.count;
}
