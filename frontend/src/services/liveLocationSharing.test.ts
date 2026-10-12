import { getLiveLocation, pushLocationUpdate } from "./liveLocationSharing";

jest.mock("../api/apiClient", () => ({ apiClient: { post: jest.fn().mockResolvedValue({ data: { ok: true } }) } }));

describe("liveLocationSharing — getLiveLocation", () => {
  beforeEach(() => {
    globalThis.fetch = jest.fn();
  });

  it("returns parsed location data on a successful fetch", async () => {
    (globalThis.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        lat: 12.9716,
        lng: 77.5946,
        updatedAt: 1700000000000,
        userName: "Priya Sharma",
        batteryLevel: 72,
        active: true,
      }),
    });

    const result = await getLiveLocation("trk_123");

    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://women-safety-3d446-default-rtdb.firebaseio.com/tracking_sessions/trk_123.json"
    );
    expect(result).toEqual({
      sessionId: "trk_123",
      userName: "Priya Sharma",
      lat: 12.9716,
      lng: 77.5946,
      updatedAt: 1700000000000,
      batteryLevel: 72,
      active: true,
      isSos: false,
    });
  });

  it("returns null when the session has no data yet", async () => {
    (globalThis.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => null });

    expect(await getLiveLocation("trk_new")).toBeNull();
  });

  it("returns null on a non-ok response instead of throwing", async () => {
    (globalThis.fetch as jest.Mock).mockResolvedValueOnce({ ok: false, json: async () => ({}) });

    expect(await getLiveLocation("trk_err")).toBeNull();
  });

  it("returns null on a network failure instead of throwing", async () => {
    (globalThis.fetch as jest.Mock).mockRejectedValueOnce(new Error("network down"));

    expect(await getLiveLocation("trk_neterr")).toBeNull();
  });
});

describe("liveLocationSharing — pushLocationUpdate", () => {
  beforeEach(() => {
    globalThis.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
  });

  it("never calls the removed /api/v1/gps/ping endpoint", async () => {
    await pushLocationUpdate("trk_123", "Priya Sharma", { lat: 12.9, lng: 77.5 }, true);

    for (const call of (globalThis.fetch as jest.Mock).mock.calls) {
      expect(String(call[0])).not.toContain("gps/ping");
    }
  });
});

type Setup = { token: string | null; uid?: string | null; post?: jest.Mock };

function load({ token, uid = null, post }: Setup) {
  jest.resetModules();
  const emit = jest.fn();
  const apiPost = post ?? jest.fn().mockResolvedValue({ data: { ok: true } });
  const watchRef: { cb: ((p: any) => void) | null } = { cb: null };
  jest.doMock("./firebaseConfig", () => ({ auth: { currentUser: uid ? { uid } : null } }));
  jest.doMock("../infrastructure/auth/firebaseAuthService", () => ({
    firebaseAuthService: { getIdToken: jest.fn().mockResolvedValue(token) },
  }));
  jest.doMock("./incidentSyncService", () => ({ emitIncidentEvent: emit }));
  jest.doMock("./trackingLinkService", () => ({ getShareUrl: jest.fn().mockResolvedValue("https://x/t/1") }));
  jest.doMock("./profileService", () => ({ getCachedProfile: () => ({ full_name: "Priya" }) }));
  jest.doMock("../api/safetyCircleApi", () => ({
    safetyCircleApi: { emitSafetyEvent: jest.fn().mockResolvedValue(undefined) },
  }));
  jest.doMock("../api/apiClient", () => ({ apiClient: { post: apiPost } }));
  jest.doMock("expo-battery", () => ({ getBatteryLevelAsync: jest.fn().mockResolvedValue(0.5) }));
  jest.doMock("expo-location", () => ({
    Accuracy: { Balanced: 3, BestForNavigation: 6 },
    requestForegroundPermissionsAsync: jest.fn().mockResolvedValue({ status: "granted" }),
    getCurrentPositionAsync: jest.fn().mockResolvedValue({
      coords: { latitude: 10, longitude: 20, accuracy: 8, speed: -1, heading: null },
    }),
    watchPositionAsync: jest.fn().mockImplementation(async (_o: any, cb: any) => {
      watchRef.cb = cb;
      return { remove: jest.fn() };
    }),
  }));
  const mod = require("./liveLocationSharing");
  // Set after require: loading the module graph can reinstall the runtime's own fetch.
  const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return { mod, emit, apiPost, fetchMock, watchRef };
}

describe("liveLocationSharing - backend relay", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const liveCalls = (post: jest.Mock) => post.mock.calls.filter((c) => c[0] === "/api/v1/tracking/live");

  it("appends ?auth and ownerUid to RTDB when a Firebase token exists, and also relays", async () => {
    const { mod, fetchMock, apiPost } = load({ token: "fb-token", uid: "uid-1" });
    await mod.pushLocationUpdate("sos-1234567890abcdef", "P", { lat: 1, lng: 2 }, true);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "https://women-safety-3d446-default-rtdb.firebaseio.com/tracking_sessions/sos-1234567890abcdef.json?auth=fb-token"
    );
    expect(JSON.parse(init.body).ownerUid).toBe("uid-1");
    expect(apiPost).toHaveBeenCalledWith(
      "/api/v1/tracking/live",
      expect.objectContaining({ session_id: "sos-1234567890abcdef", lat: 1, lng: 2, active: true }),
      expect.objectContaining({ timeout: expect.any(Number) })
    );
  });

  it("password-session user: relay each tick with real fields, no RTDB, no failure event", async () => {
    const { mod, emit, apiPost, fetchMock, watchRef } = load({ token: "aegis_session.abc" });
    await mod.startLiveLocationSharing("sess-1", "Priya");
    // initial fix: accuracy real, speed -1 and heading null omitted
    expect(liveCalls(apiPost)).toHaveLength(1);
    expect(liveCalls(apiPost)[0][1]).toEqual({
      session_id: "sess-1",
      lat: 10,
      lng: 20,
      accuracy: 8,
      battery: 50,
      active: true,
      user_name: "Priya",
    });
    watchRef.cb!({ coords: { latitude: 11, longitude: 21, accuracy: 5, speed: 1.5, heading: 90 } });
    await jest.advanceTimersByTimeAsync(4500);
    expect(liveCalls(apiPost)).toHaveLength(2);
    expect(liveCalls(apiPost)[1][1]).toMatchObject({
      lat: 11,
      lng: 21,
      accuracy: 5,
      speed: 1.5,
      heading: 90,
      active: true,
    });
    await jest.advanceTimersByTimeAsync(4500);
    expect(liveCalls(apiPost)).toHaveLength(3);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "LIVE_SHARING_FAILED" }));
    await mod.stopLiveLocationSharing("sess-1");
  });

  it("stop sends active:false with the last known coords and no later active:true", async () => {
    const { mod, apiPost, watchRef } = load({ token: "aegis_session.abc" });
    await mod.startLiveLocationSharing("sess-2", "Priya");
    watchRef.cb!({ coords: { latitude: 12, longitude: 22, accuracy: 4, speed: null, heading: null } });
    await mod.stopLiveLocationSharing("sess-2");
    const calls = liveCalls(apiPost);
    expect(calls[calls.length - 1][1]).toMatchObject({ session_id: "sess-2", lat: 12, lng: 22, active: false });
    const n = calls.length;
    await jest.advanceTimersByTimeAsync(20000);
    expect(liveCalls(apiPost)).toHaveLength(n);
  });

  it("a tick in flight when stop happens does not publish active:true afterwards", async () => {
    const { mod, apiPost } = load({ token: "aegis_session.abc" });
    const pending = mod.pushLocationUpdate("sess-3", "P", { lat: 1, lng: 2 }, true);
    await mod.stopLiveLocationSharing("sess-3"); // no coords ever -> relay skipped
    await pending;
    await jest.advanceTimersByTimeAsync(10);
    expect(liveCalls(apiPost).filter((c) => c[1].active === true)).toHaveLength(0);
  });

  it("stop with no fix ever skips the relay call", async () => {
    const { mod, apiPost } = load({ token: "aegis_session.abc" });
    await mod.stopLiveLocationSharing("sess-4");
    expect(liveCalls(apiPost)).toHaveLength(0);
  });

  it("drops a tick while the previous relay request is still in flight", async () => {
    let release: () => void = () => {};
    const post = jest.fn().mockImplementation(() => new Promise<void>((r) => (release = r)));
    const { mod } = load({ token: "aegis_session.abc", post });
    void mod.pushLocationUpdate("sess-5", "P", { lat: 1, lng: 2 }, true);
    await jest.advanceTimersByTimeAsync(5);
    await mod.pushLocationUpdate("sess-5", "P", { lat: 1, lng: 2 }, true);
    expect(post).toHaveBeenCalledTimes(1);
    release();
    await jest.advanceTimersByTimeAsync(5);
    await mod.pushLocationUpdate("sess-5", "P", { lat: 1, lng: 2 }, true);
    expect(post).toHaveBeenCalledTimes(2);
    release();
  });

  it("relay failure does not throw; failure event only when both paths fail", async () => {
    const a = load({ token: "aegis_session.abc", post: jest.fn().mockRejectedValue(new Error("boom")) });
    await expect(a.mod.pushLocationUpdate("sess-6", "P", { lat: 1, lng: 2 }, true)).resolves.toBeUndefined();
    await jest.advanceTimersByTimeAsync(5);
    expect(a.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "LIVE_SHARING_FAILED" }));

    const b = load({ token: "fb-token", uid: "u", post: jest.fn().mockRejectedValue(new Error("boom")) });
    await b.mod.pushLocationUpdate("sess-7", "P", { lat: 1, lng: 2 }, true);
    await jest.advanceTimersByTimeAsync(5);
    expect(b.emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "LIVE_SHARING_FAILED" }));
  });
});
