jest.mock("expo-camera", () => ({
  Camera: { requestCameraPermissionsAsync: jest.fn().mockResolvedValue({ granted: true }) },
}));
jest.mock("./incidentSyncService", () => ({ emitIncidentEvent: jest.fn().mockResolvedValue(undefined) }));
jest.mock("./evidenceUploadService", () => ({
  hashFile: jest.fn().mockResolvedValue({ sizeBytes: 5000, sha256: "b".repeat(64) }),
  enqueueEvidenceUpload: jest.fn().mockResolvedValue({}),
}));

import { Camera } from "expo-camera";
import { emitIncidentEvent } from "./incidentSyncService";
import { enqueueEvidenceUpload } from "./evidenceUploadService";
import {
  captureEvidencePhoto,
  pauseEvidenceCameraForVerification,
  resumeEvidenceCameraAfterVerification,
  registerEvidenceCamera,
  startSosPhotoCapture,
  startSosVideoRecording,
  stopSosVideoRecording,
  type EvidenceCameraController,
} from "./photoEvidenceService";

const emit = emitIncidentEvent as jest.Mock;

function makeCtrl(overrides: Partial<EvidenceCameraController> = {}): EvidenceCameraController {
  return {
    takePicture: jest.fn().mockImplementation(async (f: string) => ({ uri: `file:///p_${f}.jpg` })),
    recordVideo: jest.fn().mockResolvedValue({ uri: "file:///v.mp4" }),
    stopRecording: jest.fn(),
    release: jest.fn(),
    ...overrides,
  };
}

describe("photoEvidenceService", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    registerEvidenceCamera(null);
    (Camera.requestCameraPermissionsAsync as jest.Mock).mockResolvedValue({ granted: true });
  });

  it("captures a real photo, hashes it, logs PHOTO_CAPTURED and queues upload", async () => {
    const ctrl = makeCtrl();
    registerEvidenceCamera(ctrl);
    const r = await captureEvidencePhoto("sos-1", "front");
    expect(ctrl.takePicture).toHaveBeenCalledWith("front");
    expect(r?.sha256).toBe("b".repeat(64));
    expect(r?.sizeBytes).toBe(5000);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "PHOTO_CAPTURED", incidentId: "sos-1" }));
    expect(enqueueEvidenceUpload).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "photo", contentType: "image/jpeg" })
    );
  });

  it("captures front and back and releases the camera", async () => {
    const ctrl = makeCtrl();
    registerEvidenceCamera(ctrl);
    const rs = await startSosPhotoCapture("sos-2");
    expect(rs.map((r) => r.facing)).toEqual(["front", "back"]);
    expect(ctrl.release).toHaveBeenCalled();
  });

  it("logs EVIDENCE_UPLOAD_FAILED and never throws with no camera host", async () => {
    expect(await captureEvidencePhoto("sos-3")).toBeNull();
    expect(await startSosPhotoCapture("sos-3")).toEqual([]);
    expect(await startSosVideoRecording("sos-3")).toBe(false);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "EVIDENCE_UPLOAD_FAILED" }));
  });

  it("logs failure when camera permission is denied", async () => {
    registerEvidenceCamera(makeCtrl());
    (Camera.requestCameraPermissionsAsync as jest.Mock).mockResolvedValue({ granted: false });
    expect(await captureEvidencePhoto("sos-4")).toBeNull();
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "EVIDENCE_UPLOAD_FAILED", incidentId: "sos-4" }));
  });

  it("records video, queues each segment, logs start/stop events", async () => {
    let resolveRec: (v: { uri: string }) => void = () => {};
    const ctrl = makeCtrl({
      recordVideo: jest
        .fn()
        .mockImplementationOnce(() => new Promise((r) => (resolveRec = r)))
        .mockResolvedValue(null),
      stopRecording: jest.fn().mockImplementation(() => resolveRec({ uri: "file:///v.mp4" })),
    });
    registerEvidenceCamera(ctrl);
    expect(await startSosVideoRecording("sos-5")).toBe(true);
    const r = await stopSosVideoRecording();
    expect(r?.sha256).toBe("b".repeat(64));
    expect(enqueueEvidenceUpload).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "video", contentType: "video/mp4" })
    );
    const types = emit.mock.calls.map((c) => c[0].type);
    expect(types).toEqual(expect.arrayContaining(["VIDEO_RECORDING_STARTED", "VIDEO_RECORDING_STOPPED"]));
  });

  it("frees the camera for face verification mid-recording, then resumes the video", async () => {
    let finishSegment: (v: { uri: string }) => void = () => undefined;
    const recordVideo = jest
      .fn()
      .mockImplementationOnce(() => new Promise((res) => { finishSegment = res; }))
      .mockImplementationOnce(() => new Promise((res) => { finishSegment = res; })); // second segment
    const ctrl = makeCtrl({ recordVideo, stopRecording: jest.fn(() => finishSegment({ uri: "file:///seg1.mp4" })) });
    registerEvidenceCamera(ctrl);
    await startSosVideoRecording("sos-9");

    await pauseEvidenceCameraForVerification();
    expect(ctrl.stopRecording).toHaveBeenCalled();
    expect(ctrl.release).toHaveBeenCalled();
    expect(recordVideo).toHaveBeenCalledTimes(1); // not re-opened while verification holds the camera
    expect(await captureEvidencePhoto("sos-9", "front")).toBeNull();
    expect(ctrl.takePicture).not.toHaveBeenCalled();

    resumeEvidenceCameraAfterVerification();
    await new Promise((r) => setTimeout(r, 0));
    expect(recordVideo).toHaveBeenCalledTimes(2);
    await stopSosVideoRecording();
  });
});
