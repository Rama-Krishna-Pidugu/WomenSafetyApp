import { getLiveLocation, pushLocationUpdate } from "./liveLocationSharing";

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

  it("writes only to Firebase RTDB — no call to the removed /api/v1/gps/ping endpoint", async () => {
    await pushLocationUpdate("trk_123", "Priya Sharma", { lat: 12.9, lng: 77.5 }, true);

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining("https://women-safety-3d446-default-rtdb.firebaseio.com/tracking_sessions/trk_123.json"),
      expect.objectContaining({ method: "PUT" })
    );
  });
});

describe("liveLocationSharing - RTDB auth", () => {
  it("appends ?auth and ownerUid when a Firebase token exists", async () => {
    jest.resetModules();
    jest.doMock("./firebaseConfig", () => ({ auth: { currentUser: { uid: "uid-1" } } }));
    jest.doMock("../infrastructure/auth/firebaseAuthService", () => ({
      firebaseAuthService: { getIdToken: jest.fn().mockResolvedValue("fb-token") },
    }));
    jest.doMock("./incidentSyncService", () => ({ emitIncidentEvent: jest.fn() }));
    const mod = require("./liveLocationSharing");
    // Set after require: loading the module graph can reinstall the runtime's own fetch.
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await mod.pushLocationUpdate("sos-1234567890abcdef", "P", { lat: 1, lng: 2 }, true);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "https://women-safety-3d446-default-rtdb.firebaseio.com/tracking_sessions/sos-1234567890abcdef.json?auth=fb-token"
    );
    expect(JSON.parse(init.body).ownerUid).toBe("uid-1");
  });

  it("reports LIVE_SHARING_FAILED for aegis_session tokens", async () => {
    jest.resetModules();
    const emit = jest.fn();
    jest.doMock("./firebaseConfig", () => ({ auth: { currentUser: null } }));
    jest.doMock("../infrastructure/auth/firebaseAuthService", () => ({
      firebaseAuthService: { getIdToken: jest.fn().mockResolvedValue("aegis_session.abc") },
    }));
    jest.doMock("./incidentSyncService", () => ({ emitIncidentEvent: emit }));
    globalThis.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    const mod = require("./liveLocationSharing");
    await mod.pushLocationUpdate("sos-x", "P", { lat: 1, lng: 2 }, true);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "LIVE_SHARING_FAILED" }));
  });
});
