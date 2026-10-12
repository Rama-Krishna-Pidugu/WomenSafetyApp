// Module #17 data access — evidence now lives behind the FastAPI backend (S3 presigned uploads).
// See src/services/evidenceUploadService.ts for the upload/queue implementation.
import {
  getEvidenceRecord,
  hashFile,
  listEvidenceRecords,
  uploadEvidenceNow,
  type EvidenceApiRecord,
  type EvidenceKind,
} from "../services/evidenceUploadService";
import { apiClient } from "../api/apiClient";
import { API_ENDPOINTS } from "../api/apiEndpoints";
import type { Evidence, EvidenceAccessLog, EvidenceType, SecureRetrieval } from "./models";

/** Lifetime of owner-facing signed links, seconds (backend: EVIDENCE_VIEW_TTL_SECONDS). */
export const EVIDENCE_VIEW_TTL_SECONDS = 3 * 60 * 60;

const KIND_TO_TYPE: Record<EvidenceKind, EvidenceType> = { audio: "audio", video: "video", photo: "image", intruder_face: "image" };
const TYPE_TO_KIND: Partial<Record<EvidenceType, EvidenceKind>> = { audio: "audio", video: "video", image: "photo" };

function toEvidence(r: EvidenceApiRecord): Evidence {
  const created = r.created_at ?? new Date().toISOString();
  return {
    id: (r.evidence_id ?? r.id ?? "") as string,
    user_id: (r.user_id as string) ?? "",
    incident_id: r.incident_id ?? null,
    type: KIND_TO_TYPE[r.kind] ?? "incident_log",
    storage_bucket: "s3",
    storage_path: r.object_key ?? "",
    file_name: r.file_name ?? null,
    mime_type: r.content_type ?? null,
    size_bytes: r.size_bytes ?? 0,
    duration_seconds: r.duration_sec ?? null,
    checksum_sha256: r.sha256 ?? null,
    is_encrypted: true,
    encryption_algo: "AES256",
    tamper_seal: r.sha256 ? `seal:${r.sha256.slice(0, 8)}…${r.sha256.slice(-4)}` : null,
    status: r.status ?? "UPLOADED",
    captured_at: created,
    uploaded_at: (r.completed_at as string) ?? created,
    created_at: created,
    metadata: {},
  };
}

export async function listEvidence(params?: { type?: EvidenceType; incidentId?: string }): Promise<Evidence[]> {
  const rows = (await listEvidenceRecords(params?.incidentId)).map(toEvidence);
  return params?.type ? rows.filter((e) => e.type === params.type) : rows;
}

/** Returns the row plus the short-lived download URL issued by the backend. */
export async function getEvidence(id: string): Promise<SecureRetrieval> {
  const rec = await getEvidenceRecord(id);
  // Owner-facing view links last 3 h (matches GET /evidence/mine); the backend reports the real value.
  const expiresIn = (rec.expires_in as number) ?? EVIDENCE_VIEW_TTL_SECONDS;
  return {
    evidence: toEvidence(rec),
    signedUrl: rec.download_url ?? "",
    expiresIn,
    expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
  };
}

/** Owner-only audit trail from GET /evidence/{id}/access-log (the backend never returns IPs). */
export async function getAccessLog(id: string): Promise<EvidenceAccessLog[]> {
  const res = await apiClient.get<Array<{ id?: string; evidence_id?: string; action?: string; accessed_at?: string }>>(
    `${API_ENDPOINTS.evidenceById(id)}/access-log`
  );
  const rows = Array.isArray(res.data) ? res.data : [];
  return rows.map((r, i) => ({
    id: String(r.id ?? `${id}-${i}`),
    evidence_id: r.evidence_id ?? id,
    accessed_by: null,
    action: r.action ?? "view",
    signed_url_expires_at: null,
    accessed_at: r.accessed_at ?? new Date().toISOString(),
    ip: null,
  }));
}

/** DELETE /evidence/{id}: removes the S3 object and the row; rejects (502) if the file could not be removed. */
export async function deleteEvidence(id: string): Promise<void> {
  try {
    await apiClient.delete(API_ENDPOINTS.evidenceById(id));
  } catch (err: any) {
    const detail = err?.response?.data?.detail ?? err?.data?.detail;
    throw new Error(typeof detail === "string" ? detail : err?.message ?? "Could not delete evidence");
  }
}

/**
 * Manual capture flow (UploadEvidenceScreen): hash the real file, request a presigned URL, PUT to S3,
 * then mark the evidence complete. Only audio / video / photo are accepted by the backend.
 */
export async function uploadEvidenceFile(input: {
  uri: string;
  name: string;
  mimeType?: string;
  type: EvidenceType;
  incidentId?: string;
  durationSeconds?: number;
}): Promise<Evidence> {
  const kind = TYPE_TO_KIND[input.type];
  if (!kind) throw new Error(`Evidence type "${input.type}" cannot be uploaded`);
  if (!input.incidentId) throw new Error("An incident is required to attach evidence");
  const { sizeBytes, sha256 } = await hashFile(input.uri);
  const rec = await uploadEvidenceNow({
    incidentId: input.incidentId,
    kind,
    uri: input.uri,
    fileName: input.name,
    contentType: input.mimeType ?? (kind === "audio" ? "audio/mp4" : kind === "video" ? "video/mp4" : "image/jpeg"),
    sizeBytes,
    sha256,
    durationSec: input.durationSeconds ?? null,
  });
  return toEvidence(rec);
}
