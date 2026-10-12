/**
 * evidenceUploadService.ts
 *
 * Uploads recorded evidence (audio / video / photo) to S3 through the backend's presigned-URL API:
 *
 *   POST /api/v1/evidence/presign                  -> {evidence_id, upload_url, method, headers, object_key, expires_in}
 *   PUT  <upload_url>  (raw file bytes, exact headers)
 *   POST /api/v1/evidence/{id}/complete            {size_bytes, duration_sec|null}
 *   POST /api/v1/evidence/{id}/fail                {reason}      (on permanent failure)
 *   GET  /api/v1/evidence?incident_id=  /  GET /api/v1/evidence/{id}   (records carry download_url)
 *
 * Jobs are persisted in AsyncStorage so uploads resume after offline periods and app restarts.
 * There is no fake success path: a job either completes or ends FAILED with an
 * EVIDENCE_UPLOAD_FAILED timeline event.
 */

import { AppState } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Crypto from "expo-crypto";
import * as FileSystem from "expo-file-system/legacy";
import { decode } from "base64-arraybuffer";
import { apiClient } from "../api/apiClient";
import { API_ENDPOINTS } from "../api/apiEndpoints";
import { networkMonitor } from "../api/networkMonitor";
import { emitIncidentEvent } from "./incidentSyncService";

export type EvidenceKind = "audio" | "video" | "photo" | "intruder_face";
export type UploadJobStatus = "queued" | "uploading" | "done" | "failed";

export interface PresignResponse {
  evidence_id: string;
  upload_url: string;
  method: "PUT";
  headers: Record<string, string>;
  object_key: string;
  expires_in: number;
}

export interface EvidenceApiRecord {
  evidence_id?: string;
  id?: string;
  incident_id?: string | null;
  kind: EvidenceKind;
  status?: string;
  file_name?: string | null;
  content_type?: string | null;
  size_bytes?: number | null;
  sha256?: string | null;
  duration_sec?: number | null;
  object_key?: string;
  download_url?: string | null;
  created_at?: string;
  completed_at?: string | null;
  [key: string]: unknown;
}

export interface EvidenceUploadJob {
  jobId: string;
  incidentId: string;
  kind: EvidenceKind;
  uri: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  durationSec: number | null;
  status: UploadJobStatus;
  attempts: number;
  nextAttemptAt: number;
  createdAt: number;
  evidenceId?: string;
  presign?: PresignResponse;
  presignedAt?: number;
  lastError?: string;
}

export type EnqueueInput = Pick<
  EvidenceUploadJob,
  "incidentId" | "kind" | "uri" | "fileName" | "contentType" | "sizeBytes" | "sha256"
> & { durationSec?: number | null };

const QUEUE_KEY = "@aegis_evidence_upload_queue_v1";
const MAX_QUEUE_ATTEMPTS = 6;
const IN_ATTEMPT_RETRIES = 3;
const BASE_BACKOFF_MS = 1000;
const MAX_QUEUE_BACKOFF_MS = 5 * 60 * 1000;

// Overridable in tests.
export const _internals = {
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};

// ──────────────────────────────────────────────────────────────
// File helpers (real bytes, real SHA-256)
// ──────────────────────────────────────────────────────────────

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Reads the real file and returns {sizeBytes, sha256 (hex)}. Throws if the file is missing/empty. */
export async function hashFile(uri: string): Promise<{ sizeBytes: number; sha256: string }> {
  const info: any = await FileSystem.getInfoAsync(uri);
  if (!info || !info.exists) throw new Error(`File not found: ${uri}`);
  const base64 = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 });
  const bytes = decode(base64);
  if (!bytes.byteLength) throw new Error(`File is empty: ${uri}`);
  const digest = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes);
  return { sizeBytes: bytes.byteLength, sha256: toHex(digest) };
}

// ──────────────────────────────────────────────────────────────
// Queue persistence
// ──────────────────────────────────────────────────────────────

let processing = false;
let started = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

export async function getUploadQueue(): Promise<EvidenceUploadJob[]> {
  try {
    const raw = await AsyncStorage.getItem(QUEUE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveQueue(queue: EvidenceUploadJob[]): Promise<void> {
  try {
    await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(queue.slice(-200)));
  } catch (err) {
    console.warn("[EvidenceUpload] Failed to persist queue:", err);
  }
}

async function updateJob(job: EvidenceUploadJob): Promise<void> {
  const queue = await getUploadQueue();
  const idx = queue.findIndex((j) => j.jobId === job.jobId);
  if (idx >= 0) queue[idx] = job;
  else queue.push(job);
  await saveQueue(queue);
}

// ──────────────────────────────────────────────────────────────
// Single attempt
// ──────────────────────────────────────────────────────────────

function isPermanent(err: any): boolean {
  const status: number | undefined = err?.status ?? err?.response?.status;
  if (typeof status !== "number") return false;
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err) return String((err as any).message);
  return String(err);
}

async function withRetries<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < IN_ATTEMPT_RETRIES; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (isPermanent(err) || i === IN_ATTEMPT_RETRIES - 1) break;
      await _internals.sleep(BASE_BACKOFF_MS * 2 ** i);
    }
  }
  throw lastErr;
}

async function presign(job: EvidenceUploadJob): Promise<PresignResponse> {
  // Reuse a still-valid presigned URL across retries so we don't create duplicate evidence rows.
  if (job.presign && job.presignedAt) {
    const ageSec = (_internals.now() - job.presignedAt) / 1000;
    if (ageSec < job.presign.expires_in - 30) return job.presign;
  }
  const res = await apiClient.post<PresignResponse>(API_ENDPOINTS.EVIDENCE_PRESIGN, {
    incident_id: job.incidentId,
    kind: job.kind,
    content_type: job.contentType,
    file_name: job.fileName,
    size_bytes: job.sizeBytes,
    sha256: job.sha256,
  });
  return res.data;
}

async function attemptUpload(job: EvidenceUploadJob): Promise<void> {
  const before = job.presign;
  const p = await withRetries(() => presign(job));
  if (p !== before) job.presignedAt = _internals.now();
  job.presign = p;
  job.evidenceId = p.evidence_id;
  await updateJob(job);

  await withRetries(async () => {
    const res = await FileSystem.uploadAsync(p.upload_url, job.uri, {
      httpMethod: p.method || "PUT",
      uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
      headers: p.headers,
    });
    if (res.status < 200 || res.status >= 300) {
      const e: any = new Error(`S3 upload failed with HTTP ${res.status}`);
      // Expired/forbidden presigned URL: re-presign on next attempt rather than treating as permanent.
      if (res.status === 403) job.presign = undefined;
      else if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) e.status = res.status;
      throw e;
    }
  });

  await withRetries(() =>
    apiClient.post(API_ENDPOINTS.evidenceComplete(p.evidence_id), {
      size_bytes: job.sizeBytes,
      duration_sec: job.durationSec,
    })
  );
}

async function failRemote(job: EvidenceUploadJob, reason: string): Promise<void> {
  if (!job.evidenceId) return;
  try {
    await apiClient.post(API_ENDPOINTS.evidenceFail(job.evidenceId), { reason });
  } catch (err) {
    console.warn("[EvidenceUpload] Could not report failure to backend:", err);
  }
}

// ──────────────────────────────────────────────────────────────
// Queue processing
// ──────────────────────────────────────────────────────────────

function scheduleRetry(queue: EvidenceUploadJob[]): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  const waiting = queue.filter((j) => j.status === "queued");
  if (!waiting.length || process.env.NODE_ENV === "test") return;
  const next = Math.min(...waiting.map((j) => j.nextAttemptAt));
  const delay = Math.max(1000, next - _internals.now());
  retryTimer = setTimeout(() => void processUploadQueue(), delay);
}

/** Processes every due job. Safe to call repeatedly (e.g. on network restore / app start). */
export async function processUploadQueue(opts: { ignoreBackoff?: boolean } = {}): Promise<void> {
  if (processing) return;
  processing = true;
  try {
    const queue = await getUploadQueue();
    for (const job of queue) {
      if (job.status === "done" || job.status === "failed") continue;
      if (!opts.ignoreBackoff && job.nextAttemptAt > _internals.now()) continue;

      job.status = "uploading";
      job.attempts += 1;
      await updateJob(job);
      try {
        await attemptUpload(job);
        job.status = "done";
        job.lastError = undefined;
        job.presign = undefined;
        await updateJob(job);
      } catch (err) {
        const reason = errMessage(err);
        job.lastError = reason;
        if (isPermanent(err) || job.attempts >= MAX_QUEUE_ATTEMPTS) {
          job.status = "failed";
          await updateJob(job);
          await failRemote(job, reason);
          await emitIncidentEvent({
            type: "EVIDENCE_UPLOAD_FAILED",
            incidentId: job.incidentId,
            source: "EVIDENCE",
            severity: "MEDIUM",
            data: { kind: job.kind, fileName: job.fileName, evidenceId: job.evidenceId, reason, attempts: job.attempts },
          });
        } else {
          job.status = "queued";
          job.nextAttemptAt =
            _internals.now() + Math.min(MAX_QUEUE_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** job.attempts);
          await updateJob(job);
        }
      }
    }
    scheduleRetry(await getUploadQueue());
  } finally {
    processing = false;
  }
}

/**
 * Hook the queue into connectivity changes and app foregrounding, and drain whatever is already
 * queued (e.g. jobs left from a previous run). Idempotent; called at app start and on enqueue.
 */
export function startEvidenceUploadService(): void {
  if (started) return;
  started = true;
  try {
    networkMonitor.onNetworkChange((online) => {
      if (online) void processUploadQueue({ ignoreBackoff: true });
    });
  } catch (err) {
    console.warn("[EvidenceUpload] Could not subscribe to network changes:", err);
  }
  try {
    AppState.addEventListener("change", (state) => {
      if (state === "active") void processUploadQueue({ ignoreBackoff: true });
    });
  } catch (err) {
    console.warn("[EvidenceUpload] Could not subscribe to app state changes:", err);
  }
  void processUploadQueue().catch(() => undefined);
}

/** Persists an upload job and starts processing in the background. Returns the job. */
export async function enqueueEvidenceUpload(input: EnqueueInput): Promise<EvidenceUploadJob> {
  startEvidenceUploadService();
  const now = _internals.now();
  const job: EvidenceUploadJob = {
    jobId: `up-${now}-${Math.random().toString(36).slice(2, 8)}`,
    incidentId: input.incidentId,
    kind: input.kind,
    uri: input.uri,
    fileName: input.fileName,
    contentType: input.contentType,
    sizeBytes: input.sizeBytes,
    sha256: input.sha256,
    durationSec: input.durationSec ?? null,
    status: "queued",
    attempts: 0,
    nextAttemptAt: now,
    createdAt: now,
  };
  await updateJob(job);
  void processUploadQueue();
  return job;
}

/**
 * Foreground upload used by manual-upload screens: enqueue, process, and return the final
 * server record (or throw with the failure reason).
 */
export async function uploadEvidenceNow(input: EnqueueInput): Promise<EvidenceApiRecord> {
  startEvidenceUploadService();
  const now = _internals.now();
  const job: EvidenceUploadJob = {
    jobId: `up-${now}-${Math.random().toString(36).slice(2, 8)}`,
    incidentId: input.incidentId,
    kind: input.kind,
    uri: input.uri,
    fileName: input.fileName,
    contentType: input.contentType,
    sizeBytes: input.sizeBytes,
    sha256: input.sha256,
    durationSec: input.durationSec ?? null,
    status: "queued",
    attempts: 0,
    nextAttemptAt: now,
    createdAt: now,
  };
  await updateJob(job);
  while (processing) await _internals.sleep(50);
  await processUploadQueue({ ignoreBackoff: true });
  const final = (await getUploadQueue()).find((j) => j.jobId === job.jobId);
  if (!final || final.status !== "done" || !final.evidenceId) {
    throw new Error(final?.lastError || "Evidence upload failed");
  }
  return getEvidenceRecord(final.evidenceId);
}

/** Retry jobs that previously failed permanently (user-initiated). */
export async function retryFailedUploads(): Promise<void> {
  const queue = await getUploadQueue();
  for (const j of queue) {
    if (j.status === "failed") {
      j.status = "queued";
      j.attempts = 0;
      j.nextAttemptAt = _internals.now();
      j.presign = undefined;
    }
  }
  await saveQueue(queue);
  await processUploadQueue({ ignoreBackoff: true });
}

// ──────────────────────────────────────────────────────────────
// Read APIs
// ──────────────────────────────────────────────────────────────

export async function listEvidenceRecords(incidentId?: string): Promise<EvidenceApiRecord[]> {
  const res = await apiClient.get<EvidenceApiRecord[] | { evidence?: EvidenceApiRecord[]; items?: EvidenceApiRecord[] }>(
    API_ENDPOINTS.EVIDENCE,
    { params: incidentId ? { incident_id: incidentId } : undefined }
  );
  const d: any = res.data;
  if (Array.isArray(d)) return d;
  return d?.evidence ?? d?.items ?? [];
}

export async function getEvidenceRecord(evidenceId: string): Promise<EvidenceApiRecord> {
  const res = await apiClient.get<EvidenceApiRecord>(API_ENDPOINTS.evidenceById(evidenceId));
  return res.data;
}
