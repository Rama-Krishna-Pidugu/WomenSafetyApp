const mockRecorder: any = {
  uri: "file:///rec/seg0.m4a",
  prepareToRecordAsync: jest.fn().mockResolvedValue(undefined),
  record: jest.fn(),
  stop: jest.fn().mockResolvedValue(undefined),
  getStatus: jest.fn().mockReturnValue({ durationMillis: 5000 }),
};
jest.mock("expo-audio", () => ({
  AudioModule: { AudioRecorder: jest.fn().mockImplementation(() => mockRecorder) },
  RecordingPresets: { HIGH_QUALITY: {} },
  requestRecordingPermissionsAsync: jest.fn().mockResolvedValue({ granted: true }),
  setAudioModeAsync: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("./incidentSyncService", () => ({ emitIncidentEvent: jest.fn().mockResolvedValue(undefined) }));
jest.mock("./evidenceUploadService", () => ({
  hashFile: jest.fn().mockResolvedValue({ sizeBytes: 2048, sha256: "a".repeat(64) }),
  enqueueEvidenceUpload: jest.fn().mockResolvedValue({}),
}));

import * as Audio from "expo-audio";
import { emitIncidentEvent } from "./incidentSyncService";
import { enqueueEvidenceUpload, hashFile } from "./evidenceUploadService";
import { startSosAudioRecording, stopSosAudioRecording, isAudioRecordingActive } from "./audioRecordingService";

const emit = emitIncidentEvent as jest.Mock;

describe("audioRecordingService", () => {
  beforeEach(async () => {
    if (isAudioRecordingActive()) await stopSosAudioRecording();
    jest.clearAllMocks();
    (Audio.requestRecordingPermissionsAsync as jest.Mock).mockResolvedValue({ granted: true });
    mockRecorder.stop.mockResolvedValue(undefined);
    mockRecorder.getStatus.mockReturnValue({ durationMillis: 5000 });
    mockRecorder.uri = "file:///rec/seg0.m4a";
  });

  it("starts a real recorder and logs AUDIO_RECORDING_STARTED", async () => {
    const uri = await startSosAudioRecording("sos-1");
    expect(uri).not.toBeNull();
    expect(mockRecorder.prepareToRecordAsync).toHaveBeenCalled();
    expect(mockRecorder.record).toHaveBeenCalled();
    expect(isAudioRecordingActive()).toBe(true);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "AUDIO_RECORDING_STARTED", incidentId: "sos-1" }));
  });

  it("does not start a second recorder while active", async () => {
    await startSosAudioRecording("sos-2");
    await startSosAudioRecording("sos-2");
    expect(mockRecorder.record).toHaveBeenCalledTimes(1);
  });

  it("stop hashes the real file, queues upload and logs AUDIO_RECORDING_STOPPED", async () => {
    await startSosAudioRecording("sos-3");
    const r = await stopSosAudioRecording();
    expect(hashFile).toHaveBeenCalledWith("file:///rec/seg0.m4a");
    expect(r?.checksumSha256).toBe("a".repeat(64));
    expect(r?.durationSeconds).toBe(5);
    expect(r?.tamperSeal).toContain("seal:");
    expect(enqueueEvidenceUpload).toHaveBeenCalledWith(
      expect.objectContaining({ incidentId: "sos-3", kind: "audio", contentType: "audio/mp4", sha256: "a".repeat(64) })
    );
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "AUDIO_RECORDING_STOPPED" }));
    expect(isAudioRecordingActive()).toBe(false);
  });

  it("reports failure (no fake session) when mic permission is denied", async () => {
    (Audio.requestRecordingPermissionsAsync as jest.Mock).mockResolvedValue({ granted: false });
    expect(await startSosAudioRecording("sos-4")).toBeNull();
    expect(isAudioRecordingActive()).toBe(false);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "EVIDENCE_UPLOAD_FAILED", incidentId: "sos-4" }));
  });

  it("reports failure when the recorder yields no file", async () => {
    await startSosAudioRecording("sos-5");
    mockRecorder.uri = null;
    const r = await stopSosAudioRecording();
    expect(r).toBeNull();
    expect(enqueueEvidenceUpload).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "EVIDENCE_UPLOAD_FAILED" }));
  });

  it("returns null from stop when nothing is recording", async () => {
    expect(await stopSosAudioRecording()).toBeNull();
  });
});
