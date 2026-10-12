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
import type { Evidence, EvidenceAccessLog, EvidenceType, SecureRetrieval } from "./models";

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
  const expiresIn = (rec.expires_in as number) ?? 900;
  return {
    evidence: toEvidence(rec),
    signedUrl: rec.download_url ?? "",
    expiresIn,
    expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
  };
}

/** The backend does not expose an evidence access log yet. */
export async function getAccessLog(_id: string): Promise<EvidenceAccessLog[]> {
  return [];
}

export async function deleteEvidence(_id: string): Promise<void> {
  throw new Error("Deleting evidence is not supported: evidence is retained for the incident record.");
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
