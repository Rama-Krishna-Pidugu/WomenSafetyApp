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
 * Safety rule: nothing here ever throws into, or blocks, the SOS flow. If the camera host is not
 * mounted or permission is denied, an EVIDENCE_UPLOAD_FAILED event is logged and the flow continues.
 * No placeholder/fake media is ever produced.
 */

import { Camera } from "expo-camera";
import { emitIncidentEvent } from "./incidentSyncService";
import { enqueueEvidenceUpload, hashFile } from "./evidenceUploadService";

export type CameraFacing = "front" | "back";

export const VIDEO_SEGMENT_SECONDS = 60;

/** Implemented by <EvidenceCameraHost /> and registered while it is mounted. */
export interface EvidenceCameraController {
  takePicture(facing: CameraFacing): Promise<{ uri: string } | null>;
  /** Resolves with the recorded file when recording ends (stopRecording() or maxDuration). */
  recordVideo(facing: CameraFacing, maxDurationSec: number): Promise<{ uri: string } | null>;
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
  kind: "photo" | "video",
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
  facing: CameraFacing = "back"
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
    const pic = await controller.takePicture(facing);
    if (!pic?.uri) {
      reportFailure(incidentId, "photo", "Camera returned no image", { facing });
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
    reportFailure(incidentId, "photo", `Photo capture failed: ${String(err)}`, { facing });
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
// Video (rear camera, rotating 60s segments)
// ──────────────────────────────────────────────────────────────

interface VideoSession {
  incidentId: string;
  active: boolean;
  segments: VideoRecordingResult[];
  loop: Promise<void>;
  /** True while the camera is handed over to the face-verification screen. */
  paused: boolean;
  /** Resolved by the loop once the segment is finalised and the camera is released. */
  onPaused?: () => void;
  /** Resolved to let the loop continue after a pause (or to let it exit on stop). */
  resume?: () => void;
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

async function videoLoop(session: VideoSession): Promise<void> {
  let index = 0;
  while (session.active && controller) {
    const startMs = Date.now();
    let file: { uri: string } | null = null;
    try {
      file = await controller.recordVideo("back", VIDEO_SEGMENT_SECONDS);
    } catch (err) {
      reportFailure(session.incidentId, "video", `Video recording failed: ${String(err)}`, { segment: index });
      break;
    }
    if (file?.uri) {
      await finaliseVideoSegment(session, file.uri, startMs, index);
    } else {
      if (session.active) reportFailure(session.incidentId, "video", "Camera returned no video", { segment: index });
      break;
    }
    index += 1;
    if (session.active && session.paused) {
      releaseCamera();
      session.onPaused?.();
      await new Promise<void>((resolve) => {
        session.resume = resolve;
      });
    }
  }
  releaseCamera();
  session.onPaused?.();
}

/** Starts rear-camera video recording. Resolves true if recording was started. Never throws. */
export async function startSosVideoRecording(incidentId: string): Promise<boolean> {
  if (videoSession?.active) return true;
  try {
    if (!controller) {
      reportFailure(incidentId, "video", "Camera host is not mounted");
      return false;
    }
    if (!(await ensureCameraPermission())) {
      reportFailure(incidentId, "video", "Camera permission denied");
      return false;
    }
    const session: VideoSession = { incidentId, active: true, segments: [], loop: Promise.resolve(), paused: false };
    videoSession = session;
    session.loop = videoLoop(session).catch((err) =>
      reportFailure(incidentId, "video", `Video loop crashed: ${String(err)}`)
    );
    void emitIncidentEvent({
      type: "VIDEO_RECORDING_STARTED",
      incidentId,
      source: "EVIDENCE",
      data: { facing: "back", segmentSeconds: VIDEO_SEGMENT_SECONDS },
    });
    return true;
  } catch (err) {
    reportFailure(incidentId, "video", `Failed to start video: ${String(err)}`);
    return false;
  }
}

let verificationHold = false;

/**
 * Hands the (single) camera to the face-verification screen: ends the current video segment
 * (it is still hashed and queued), releases the hardware and blocks further evidence captures
 * until resumeEvidenceCameraAfterVerification(). Resolves once the camera is free. Never throws.
 */
export async function pauseEvidenceCameraForVerification(): Promise<void> {
  verificationHold = true;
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

/** Re-enables evidence capture; continues video recording if the SOS is still active. */
export function resumeEvidenceCameraAfterVerification(): void {
  verificationHold = false;
  const session = videoSession;
  if (session) {
    session.paused = false;
    session.resume?.();
    session.resume = undefined;
  }
}

export function isVideoRecordingActive(): boolean {
  return !!videoSession?.active;
}

/** Stops recording, waits for the last segment to be hashed/queued, returns the last segment. */
export async function stopSosVideoRecording(): Promise<VideoRecordingResult | null> {
  verificationHold = false; // the SOS is over; nothing is waiting on the camera any more
  const session = videoSession;
  if (!session) return null;
  session.active = false;
  session.paused = false;
  videoSession = null;
  session.resume?.();
  try {
    controller?.stopRecording();
  } catch {
    /* ignore */
  }
  await session.loop;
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
