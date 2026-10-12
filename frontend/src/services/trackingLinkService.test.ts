const mockStore: Record<string, string> = {};
jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async (k: string) => mockStore[k] ?? null),
    setItem: jest.fn(async (k: string, v: string) => { mockStore[k] = v; }),
  },
}));
jest.mock("../api/apiClient", () => ({ apiClient: { post: jest.fn(), get: jest.fn() } }));

import { apiClient } from "../api/apiClient";
import { generateTrackingSessionId, getShareUrl, refreshTrackingBaseUrl, TRACKING_BASE_URL_CACHE_KEY } from "./trackingLinkService";

describe("trackingLinkService", () => {
  const KEYS = ["EXPO_PUBLIC_TRACKING_BASE_URL", "EXPO_PUBLIC_API_URL"];
  const OLD: Record<string, string | undefined> = {};
  beforeAll(() => KEYS.forEach((k) => (OLD[k] = process.env[k])));
  beforeEach(() => {
    jest.clearAllMocks();
    Object.keys(mockStore).forEach((k) => delete mockStore[k]);
    process.env.EXPO_PUBLIC_TRACKING_BASE_URL = "https://env.example";
    process.env.EXPO_PUBLIC_API_URL = "https://api.example";
  });
  afterAll(() => KEYS.forEach((k) => { if (OLD[k] === undefined) delete process.env[k]; else process.env[k] = OLD[k]; }));

  it("returns the backend url and caches its origin", async () => {
    (apiClient.post as jest.Mock).mockResolvedValue({ data: { code: "abc", url: "https://x.example/t/abc" } });
    const url = await getShareUrl("s1", { journeyId: "j1", incidentId: "i1" });
    expect(url).toBe("https://x.example/t/abc");
    expect((apiClient.post as jest.Mock).mock.calls[0][0]).toBe("/api/v1/tracking/links");
    expect((apiClient.post as jest.Mock).mock.calls[0][1]).toEqual({ session_id: "s1", journey_id: "j1", incident_id: "i1" });
    expect(mockStore[TRACKING_BASE_URL_CACHE_KEY]).toBe("https://x.example");
  });

  it("falls back to cached base url when the call fails", async () => {
    mockStore[TRACKING_BASE_URL_CACHE_KEY] = "https://cached.example/";
    (apiClient.post as jest.Mock).mockRejectedValue(new Error("offline"));
    expect(await getShareUrl("s2")).toBe("https://cached.example/track.html?sessionId=s2");
  });

  it("falls back to env base url when nothing cached", async () => {
    (apiClient.post as jest.Mock).mockRejectedValue(new Error("offline"));
    expect(await getShareUrl("s3")).toBe("https://env.example/track.html?sessionId=s3");
  });

  it("passes a short timeout through", async () => {
    (apiClient.post as jest.Mock).mockResolvedValue({ data: { url: "https://x.example/t/a" } });
    await getShareUrl("s4", { timeoutMs: 3000 });
    expect((apiClient.post as jest.Mock).mock.calls[0][2].timeout).toBe(3000);
  });

  it("refreshTrackingBaseUrl caches base_url", async () => {
    (apiClient.get as jest.Mock).mockResolvedValue({ data: { base_url: "https://b.example" } });
    expect(await refreshTrackingBaseUrl()).toBe("https://b.example");
    expect(mockStore[TRACKING_BASE_URL_CACHE_KEY]).toBe("https://b.example");
  });

  it("generateTrackingSessionId is long enough for the RTDB rule and unique", () => {
    const a = generateTrackingSessionId();
    const b = generateTrackingSessionId("sos");
    expect(a).toMatch(/^trk_[A-Za-z0-9_-]{16,}$/);
    expect(b.startsWith("sos_")).toBe(true);
    expect(a).not.toBe(generateTrackingSessionId());
  });
});
