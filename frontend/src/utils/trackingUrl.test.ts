const KEYS = ["EXPO_PUBLIC_TRACKING_BASE_URL", "EXPO_PUBLIC_API_URL"] as const;

function load() {
  let fn!: typeof import("./trackingUrl").getPublicTrackingUrl;
  jest.isolateModules(() => {
    ({ getPublicTrackingUrl: fn } = require("./trackingUrl"));
  });
  return fn;
}

describe("trackingUrl", () => {
  const original: Record<string, string | undefined> = {};
  beforeEach(() => {
    KEYS.forEach((k) => {
      original[k] = process.env[k];
      delete process.env[k];
    });
  });
  afterEach(() => {
    KEYS.forEach((k) => {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    });
  });

  it("prefers EXPO_PUBLIC_TRACKING_BASE_URL", () => {
    process.env.EXPO_PUBLIC_TRACKING_BASE_URL = "https://track.example.com";
    process.env.EXPO_PUBLIC_API_URL = "https://api.example.com";
    expect(load()("trk_123")).toBe("https://track.example.com/track.html?sessionId=trk_123");
  });

  it("falls back to EXPO_PUBLIC_API_URL (trailing slash trimmed)", () => {
    process.env.EXPO_PUBLIC_API_URL = "https://api.example.com/";
    expect(load()("trk_123")).toBe("https://api.example.com/track.html?sessionId=trk_123");
  });

  it("uses an obviously-fake placeholder when nothing is configured", () => {
    expect(load()("trk_123")).toBe(
      "https://SET_EXPO_PUBLIC_TRACKING_BASE_URL.example/track.html?sessionId=trk_123"
    );
  });
});
