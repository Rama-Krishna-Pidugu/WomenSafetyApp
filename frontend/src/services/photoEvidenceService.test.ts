jest.mock("expo-camera", () => ({
  Camera: {
    requestCameraPermissionsAsync: jest.fn().mockResolvedValue({ granted: true }),
    requestMicrophonePermissionsAsync: jest.fn().mockResolvedValue({ granted: true }),
  },
}));
jest.mock("./galleryService", () => ({ saveToGallery: jest.fn().mockResolvedValue(true) }));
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
  startSosPhotoInterval,
  stopSosPhotoInterval,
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
    expect(ctrl.takePicture).toHaveBeenCalledWith("front", undefined);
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

describe("photoEvidenceService - video robustness and photo interval", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    registerEvidenceCamera(null);
    (Camera.requestCameraPermissionsAsync as jest.Mock).mockResolvedValue({ granted: true });
  });

  it("records video WITH audio (mute false) and reports a stop with no file", async () => {
    const recordVideo = jest.fn().mockResolvedValue(null);
    registerEvidenceCamera(makeCtrl({ recordVideo }));
    await startSosVideoRecording("sos-v1");
    await stopSosVideoRecording();
    expect(recordVideo).toHaveBeenCalledWith("back", expect.any(Number), { mute: false });
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "EVIDENCE_UPLOAD_FAILED",
        data: expect.objectContaining({ kind: "video" }),
      })
    );
  });

  it("keeps recording after a verification pause even if the paused segment had no file", async () => {
    let finish: (v: { uri: string } | null) => void = () => undefined;
    const recordVideo = jest
      .fn()
      .mockImplementationOnce(() => new Promise((res) => { finish = res; }))
      .mockImplementationOnce(() => new Promise((res) => { finish = res; }));
    registerEvidenceCamera(makeCtrl({ recordVideo, stopRecording: jest.fn(() => finish(null)) }));
    await startSosVideoRecording("sos-v2");
    await pauseEvidenceCameraForVerification();
    resumeEvidenceCameraAfterVerification();
    await new Promise((r) => setTimeout(r, 0));
    expect(recordVideo).toHaveBeenCalledTimes(2); // loop did not die
    expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "EVIDENCE_UPLOAD_FAILED" }));
    finish({ uri: "file:///v2.mp4" });
    await stopSosVideoRecording();
  });

  it("takes photos repeatedly on the interval and stops on request", async () => {
    jest.useFakeTimers();
    try {
      const ctrl = makeCtrl();
      registerEvidenceCamera(ctrl);
      startSosPhotoInterval("sos-i1", 10);
      await jest.advanceTimersByTimeAsync(0);
      const first = (ctrl.takePicture as jest.Mock).mock.calls.length;
      expect(first).toBe(2); // front + back
      await jest.advanceTimersByTimeAsync(10_000);
      expect((ctrl.takePicture as jest.Mock).mock.calls.length).toBe(4);
      const count = await stopSosPhotoInterval();
      expect(count).toBe(4);
      await jest.advanceTimersByTimeAsync(30_000);
      expect((ctrl.takePicture as jest.Mock).mock.calls.length).toBe(4); // no more after stop
      expect(enqueueEvidenceUpload).toHaveBeenCalledWith(expect.objectContaining({ kind: "photo" }));
    } finally {
      jest.useRealTimers();
    }
  });
});
