jest.mock("expo-crypto", () => ({
  digest: jest.fn().mockResolvedValue(new Uint8Array([0xab, 0xcd, 0x01]).buffer),
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
}));
jest.mock("expo-file-system/legacy", () => ({
  getInfoAsync: jest.fn().mockResolvedValue({ exists: true, size: 4 }),
  readAsStringAsync: jest.fn().mockResolvedValue("AAECAw=="),
  uploadAsync: jest.fn().mockResolvedValue({ status: 200 }),
  EncodingType: { Base64: "base64" },
  FileSystemUploadType: { BINARY_CONTENT: 0 },
}));
jest.mock("../api/apiClient", () => ({ apiClient: { post: jest.fn(), get: jest.fn() } }));
jest.mock("../api/networkMonitor", () => ({ networkMonitor: { onNetworkChange: jest.fn() } }));
jest.mock("./incidentSyncService", () => ({ emitIncidentEvent: jest.fn().mockResolvedValue(undefined) }));

import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import { apiClient } from "../api/apiClient";
import { emitIncidentEvent } from "./incidentSyncService";
import {
  _internals,
  enqueueEvidenceUpload,
  getUploadQueue,
  hashFile,
  listEvidenceRecords,
  processUploadQueue,
  startEvidenceUploadService,
} from "./evidenceUploadService";
import { networkMonitor } from "../api/networkMonitor";

const post = apiClient.post as jest.Mock;
const get = apiClient.get as jest.Mock;
const upload = FileSystem.uploadAsync as jest.Mock;

const presignRes = {
  evidence_id: "ev-1",
  upload_url: "https://s3/put",
  method: "PUT",
  headers: { "Content-Type": "audio/mp4", "x-amz-meta": "1" },
  object_key: "k",
  expires_in: 900,
};
const input = {
  incidentId: "sos-1",
  kind: "audio" as const,
  uri: "file:///a.m4a",
  fileName: "a.m4a",
  contentType: "audio/mp4",
  sizeBytes: 4,
  sha256: "abcd01",
  durationSec: 12,
};

async function flush() {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(() => r()));
}

describe("evidenceUploadService", () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    jest.clearAllMocks();
    post.mockReset();
    get.mockReset();
    upload.mockReset();
    (FileSystem.getInfoAsync as jest.Mock).mockResolvedValue({ exists: true, size: 4 });
    (FileSystem.readAsStringAsync as jest.Mock).mockResolvedValue("AAECAw==");
    (emitIncidentEvent as jest.Mock).mockResolvedValue(undefined);
    _internals.sleep = (() => Promise.resolve()) as (ms: number) => Promise<void>;
    upload.mockResolvedValue({ status: 200 });
    require("expo-crypto").digest.mockResolvedValue(new Uint8Array([0xab, 0xcd, 0x01]).buffer);
  });

  it("hashFile returns real byte size and hex SHA-256", async () => {
    await expect(hashFile("file:///a")).resolves.toEqual({ sizeBytes: 4, sha256: "abcd01" });
  });

  it("presigns, PUTs with exact headers, then completes", async () => {
    post.mockResolvedValueOnce({ data: presignRes }).mockResolvedValueOnce({ data: {} });
    await enqueueEvidenceUpload(input);
    await flush();

    expect(post.mock.calls[0][0]).toBe("/api/v1/evidence/presign");
    expect(post.mock.calls[0][1]).toEqual({
      incident_id: "sos-1",
      kind: "audio",
      content_type: "audio/mp4",
      file_name: "a.m4a",
      size_bytes: 4,
      sha256: "abcd01",
    });
    expect(upload).toHaveBeenCalledWith(
      "https://s3/put",
      "file:///a.m4a",
      expect.objectContaining({ httpMethod: "PUT", headers: presignRes.headers })
    );
    expect(post).toHaveBeenCalledWith("/api/v1/evidence/ev-1/complete", { size_bytes: 4, duration_sec: 12 });
    expect((await getUploadQueue())[0].status).toBe("done");
  });

  it("keeps the job queued with backoff on network failure (persisted offline queue)", async () => {
    post.mockRejectedValue({ message: "offline" });
    await enqueueEvidenceUpload(input);
    await flush();
    const q = await getUploadQueue();
    expect(q[0].status).toBe("queued");
    expect(q[0].attempts).toBe(1);
    expect(emitIncidentEvent).not.toHaveBeenCalled();
  });

  it("on a permanent 4xx reports /fail and logs EVIDENCE_UPLOAD_FAILED", async () => {
    post
      .mockResolvedValueOnce({ data: presignRes })
      .mockRejectedValueOnce({ status: 400, message: "bad" }) // complete
      .mockResolvedValueOnce({ data: {} }); // fail
    await enqueueEvidenceUpload(input);
    await flush();
    expect(post).toHaveBeenCalledWith("/api/v1/evidence/ev-1/fail", { reason: "bad" });
    expect(emitIncidentEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "EVIDENCE_UPLOAD_FAILED", incidentId: "sos-1" })
    );
    expect((await getUploadQueue())[0].status).toBe("failed");
  });

  it("retries a transient S3 5xx before succeeding", async () => {
    post.mockResolvedValueOnce({ data: presignRes }).mockResolvedValueOnce({ data: {} });
    upload.mockResolvedValueOnce({ status: 503 }).mockResolvedValueOnce({ status: 200 });
    await enqueueEvidenceUpload(input);
    await flush();
    expect(upload).toHaveBeenCalledTimes(2);
    expect((await getUploadQueue())[0].status).toBe("done");
  });

  it("lists evidence by incident", async () => {
    get.mockResolvedValueOnce({ data: [{ evidence_id: "e", kind: "photo", download_url: "u" }] });
    const rows = await listEvidenceRecords("sos-1");
    expect(get).toHaveBeenCalledWith("/api/v1/evidence", { params: { incident_id: "sos-1" } });
    expect(rows[0].download_url).toBe("u");
  });

  it("processUploadQueue is a no-op on an empty queue", async () => {
    await expect(processUploadQueue()).resolves.toBeUndefined();
  });
});

describe("startEvidenceUploadService", () => {
  it("subscribes to connectivity changes (idempotent) so queued evidence uploads when online", () => {
    const sub = networkMonitor.onNetworkChange as jest.Mock;
    sub.mockClear();
    startEvidenceUploadService();
    startEvidenceUploadService();
    expect(sub.mock.calls.length).toBeLessThanOrEqual(1);
  });
});
