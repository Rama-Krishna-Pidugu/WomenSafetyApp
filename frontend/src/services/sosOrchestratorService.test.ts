jest.mock("./trackingLinkService", () => ({
  getShareUrl: jest.fn(async (id: string) => `https://stable.example/t/${id}`),
  generateTrackingSessionId: jest.fn((p = "trk") => `${p}_test_0123456789abcdef0123`),
}));
jest.mock("./gpsTrailService", () => ({
  gpsTrailService: { start: jest.fn(), stop: jest.fn(), recordPoint: jest.fn() },
}));
jest.mock("./incidentSyncService", () => ({
  syncIncidentEvent: jest.fn().mockResolvedValue(undefined),
  emitIncidentEvent: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("./audioRecordingService", () => ({
  startSosAudioRecording: jest.fn().mockResolvedValue(""),
  stopSosAudioRecording: jest.fn().mockResolvedValue(null),
}));
jest.mock("./photoEvidenceService", () => ({
  PHOTO_INTERVAL_SECONDS: 10,
  startSosPhotoInterval: jest.fn(),
  stopSosPhotoInterval: jest.fn().mockResolvedValue(0),
  startSosVideoRecording: jest.fn().mockResolvedValue(false),
  stopSosVideoRecording: jest.fn().mockResolvedValue(null),
}));
jest.mock("./evidenceUploadService", () => ({
  processUploadQueue: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("./liveLocationSharing", () => ({
  startLiveLocationSharing: jest.fn().mockResolvedValue("https://track"),
  stopLiveLocationSharing: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("./profileService", () => ({
  getCachedProfile: jest.fn().mockReturnValue({ full_name: "Priya Sharma" }),
  getMyProfile: jest.fn().mockResolvedValue(null),
}));
jest.mock("./contactStorageService", () => ({
  contactStorageService: {
    getStoredEmergencyContacts: jest.fn().mockResolvedValue([{ phone: "+919999999999" }]),
  },
}));
jest.mock("./sosNativeService", () => ({
  sendSilentSms: jest.fn().mockResolvedValue(true),
  makeSilentCall: jest.fn().mockResolvedValue(true),
}));
jest.mock("./firebaseConfig", () => ({
  auth: { currentUser: { uid: "uid-test-1" } },
}));
jest.mock("./behaviorAnalysisService", () => ({
  evaluate: jest.fn().mockResolvedValue(null),
  reset: jest.fn(),
}));

import AsyncStorage from "@react-native-async-storage/async-storage";
import { syncIncidentEvent } from "./incidentSyncService";
import { triggerSOS, cancelSOS, getIncidentById, getActiveIncidentId } from "./sosOrchestratorService";
import * as behaviorAnalysisService from "./behaviorAnalysisService";
import * as audioRecorder from "./audioRecordingService";
import * as photoSvc from "./photoEvidenceService";

const mockedSync = syncIncidentEvent as jest.Mock;

describe("sosOrchestratorService backend sync", () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    mockedSync.mockClear();
    mockedSync.mockResolvedValue(undefined);
  });

  it("syncs the SOS_TRIGGERED step when an incident starts", async () => {
    const incidentId = await triggerSOS("BUTTON");

    expect(mockedSync).toHaveBeenCalledWith(
      expect.objectContaining({ clientIncidentId: incidentId, firebaseUid: "uid-test-1", step: "SOS_TRIGGERED" })
    );
  });

  it("emits SOS_ACTIVATED and CONTACTS_NOTIFIED, and renames CALL_PLACED to CALL_INITIATED", async () => {
    const incidentId = await triggerSOS("BUTTON");
    const steps = mockedSync.mock.calls.map((c) => c[0].step);
    expect(steps).toEqual(expect.arrayContaining(["SOS_TRIGGERED", "SOS_ACTIVATED", "SMS_SENT", "CONTACTS_NOTIFIED", "CALL_INITIATED"]));
    expect(steps).not.toContain("CALL_PLACED");
    expect(mockedSync).toHaveBeenCalledWith(
      expect.objectContaining({ clientIncidentId: incidentId, step: "SOS_TRIGGERED", stepData: expect.objectContaining({ triggerSource: "BUTTON" }) })
    );
  });

  it("starts SOS live sharing with the user's name", async () => {
    const { startLiveLocationSharing } = jest.requireMock("./liveLocationSharing");
    const incidentId = await triggerSOS("BUTTON");
    expect(startLiveLocationSharing).toHaveBeenCalledWith(incidentId, "Priya Sharma", { isSos: true });
    expect(incidentId.length).toBeGreaterThanOrEqual(16);
  });

  it("a cancel that lands while the pipeline is starting stops SMS, call and live sharing", async () => {
    const { sendSilentSms, makeSilentCall } = jest.requireMock("./sosNativeService");
    const { startLiveLocationSharing } = jest.requireMock("./liveLocationSharing");
    sendSilentSms.mockClear();
    makeSilentCall.mockClear();
    startLiveLocationSharing.mockClear();
    const pending = triggerSOS("BUTTON");
    const id = getActiveIncidentId();
    expect(id).toBeTruthy();
    await cancelSOS(id as string, "resolved");
    await pending;
    expect(sendSilentSms).not.toHaveBeenCalled();
    expect(makeSilentCall).not.toHaveBeenCalled();
    expect(startLiveLocationSharing).not.toHaveBeenCalled();
    expect(getActiveIncidentId()).toBeNull();
  });

  it("syncs SOS_CANCELLED on cancelSOS", async () => {
    const incidentId = await triggerSOS("BUTTON");
    mockedSync.mockClear();
    await cancelSOS(incidentId, "resolved");
    expect(mockedSync).toHaveBeenCalledWith(expect.objectContaining({ step: "SOS_CANCELLED" }));
  });

  it("syncs subsequent pipeline steps (e.g. SMS_SENT) as they happen", async () => {
    const incidentId = await triggerSOS("BUTTON");

    expect(mockedSync).toHaveBeenCalledWith(
      expect.objectContaining({ clientIncidentId: incidentId, step: "SMS_SENT" })
    );
  });

  it("syncs the SOS_ENDED step with the resolved status on cancelSOS", async () => {
    const incidentId = await triggerSOS("BUTTON");
    mockedSync.mockClear();

    await cancelSOS(incidentId, "resolved");

    expect(mockedSync).toHaveBeenCalledWith(
      expect.objectContaining({ clientIncidentId: incidentId, step: "SOS_ENDED", status: "resolved" })
    );
  });

  it("does not throw or block the pipeline when sync fails", async () => {
    mockedSync.mockRejectedValue(new Error("network down"));

    await expect(triggerSOS("BUTTON")).resolves.toEqual(expect.any(String));
  });

  it("skips syncing when no user is signed in, without throwing", async () => {
    jest.requireMock("./firebaseConfig").auth.currentUser = null;

    await expect(triggerSOS("BUTTON")).resolves.toEqual(expect.any(String));
    expect(mockedSync).not.toHaveBeenCalled();

    jest.requireMock("./firebaseConfig").auth.currentUser = { uid: "uid-test-1" };
  });

  it("getIncidentById returns the matching locally stored incident", async () => {
    const incidentId = await triggerSOS("SHAKE");

    const found = await getIncidentById(incidentId);

    expect(found?.id).toBe(incidentId);
    expect(found?.source).toBe("SHAKE");
  });

  it("getIncidentById returns undefined for an unknown id", async () => {
    const found = await getIncidentById("does-not-exist");
    expect(found).toBeUndefined();
  });

  it("does not wait on a slow/hanging backend sync call before resolving", async () => {
    // Simulate poor connectivity: the sync call never resolves (worse than a
    // slow one — proves triggerSOS truly doesn't await it, not just that it
    // tolerates a long-but-finite delay).
    mockedSync.mockImplementation(() => new Promise(() => {}));

    const start = Date.now();
    const incidentId = await triggerSOS("BUTTON");
    const elapsed = Date.now() - start;

    expect(incidentId).toEqual(expect.any(String));
    // The pipeline itself has a deliberate ~800ms delay between SMS and call
    // steps, but nothing else should add meaningful latency. 5s is a very
    // generous ceiling — if triggerSOS were awaiting the hanging sync call,
    // this would blow past Jest's default 5s test timeout instead.
    expect(elapsed).toBeLessThan(5000);
  });
});

describe("sosOrchestratorService — Module 18 AI behavior analysis integration", () => {
  const mockedEvaluate = behaviorAnalysisService.evaluate as jest.Mock;
  const mockedReset = behaviorAnalysisService.reset as jest.Mock;

  beforeEach(async () => {
    await AsyncStorage.clear();
    mockedSync.mockClear();
    mockedSync.mockResolvedValue(undefined);
    mockedEvaluate.mockClear();
    mockedEvaluate.mockResolvedValue(null);
    mockedReset.mockClear();
  });

  it("resets the behavior-analysis buffer when a new SOS incident starts", async () => {
    await triggerSOS("BUTTON");
    expect(mockedReset).toHaveBeenCalled();
  });

  it("resets the behavior-analysis buffer when an SOS incident ends", async () => {
    const incidentId = await triggerSOS("BUTTON");
    mockedReset.mockClear();

    await cancelSOS(incidentId, "resolved");
    expect(mockedReset).toHaveBeenCalled();
  });
});

describe("sosOrchestratorService evidence pipeline", () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    jest.clearAllMocks();
    mockedSync.mockResolvedValue(undefined);
    (photoSvc.startSosVideoRecording as jest.Mock).mockResolvedValue(true);
    (photoSvc.stopSosPhotoInterval as jest.Mock).mockResolvedValue(3);
    (photoSvc.stopSosVideoRecording as jest.Mock).mockResolvedValue({
      segments: [{ durationSeconds: 12 }],
      sizeBytes: 100,
      sha256: "a".repeat(64),
    });
  });

  it("uses ONE recorder: video (with audio) and never starts the separate audio recorder", async () => {
    const id = await triggerSOS("BUTTON");
    expect(photoSvc.startSosVideoRecording).toHaveBeenCalledWith(id);
    expect(audioRecorder.startSosAudioRecording).not.toHaveBeenCalled();
    const inc = await getIncidentById(id);
    expect(inc?.timeline.map((t) => t.step)).toEqual(expect.arrayContaining(["VIDEO_STARTED", "AUDIO_STARTED"]));
  });

  it("starts the photo interval for the SOS and stops it (and the video) on cancel", async () => {
    const id = await triggerSOS("BUTTON");
    expect(photoSvc.startSosPhotoInterval).toHaveBeenCalledWith(id);
    await cancelSOS(id, "resolved");
    expect(photoSvc.stopSosPhotoInterval).toHaveBeenCalled();
    expect(photoSvc.stopSosVideoRecording).toHaveBeenCalled();
    expect(audioRecorder.stopSosAudioRecording).not.toHaveBeenCalled();
    const steps = (await getIncidentById(id))?.timeline.map((t) => t.step);
    expect(steps).toEqual(expect.arrayContaining(["VIDEO_STOPPED", "PHOTO_INTERVAL_STOPPED"]));
  });

  it("logs VIDEO_STOP_NO_FILE instead of staying silent when the recorder returns nothing", async () => {
    (photoSvc.stopSosVideoRecording as jest.Mock).mockResolvedValue(null);
    const id = await triggerSOS("BUTTON");
    await cancelSOS(id, "resolved");
    const steps = (await getIncidentById(id))?.timeline.map((t) => t.step);
    expect(steps).toContain("VIDEO_STOP_NO_FILE");
  });
});
