const mockStore: Record<string, string> = {};
jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async (k: string) => (k in mockStore ? mockStore[k] : null)),
    setItem: jest.fn(async (k: string, v: string) => {
      mockStore[k] = v;
    }),
    removeItem: jest.fn(async (k: string) => {
      delete mockStore[k];
    }),
  },
}));
jest.mock("../api/apiClient", () => ({ apiClient: { post: jest.fn() } }));

import { apiClient } from "../api/apiClient";
import { gpsTrailService, GPS_QUEUE_KEY, HARD_CAP_MS, MAX_BATCH, MOVING_INTERVAL_MS } from "./gpsTrailService";

const post = apiClient.post as jest.Mock;
const fix = (i: number, speed = 2) => ({ latitude: 10 + i * 0.001, longitude: 20, speed, timestamp: Date.now() });
const advance = async (ms: number) => {
  jest.advanceTimersByTime(ms);
  await Promise.resolve();
};

beforeEach(async () => {
  jest.useFakeTimers();
  post.mockReset().mockResolvedValue({ data: {} });
  delete mockStore[GPS_QUEUE_KEY];
  await gpsTrailService.stop();
});
afterEach(async () => {
  await gpsTrailService.stop();
  jest.useRealTimers();
});

describe("gpsTrailService", () => {
  it("starts on activation and posts points for that incident only", async () => {
    gpsTrailService.start("inc-1");
    expect(gpsTrailService.isActive()).toBe(true);
    await gpsTrailService.recordPoint("other", fix(0));
    await gpsTrailService.recordPoint("inc-1", fix(1));
    await gpsTrailService.flush();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe("/api/v1/incidents/inc-1/locations");
    expect(post.mock.calls[0][1]).toMatchObject({ latitude: 10.001, longitude: 20, speed: 2 });
  });

  it("throttles, de-duplicates and keeps order in batches of at most 20", async () => {
    post.mockRejectedValue(new Error("offline"));
    gpsTrailService.start("inc-2");
    await gpsTrailService.recordPoint("inc-2", fix(1));
    await gpsTrailService.recordPoint("inc-2", fix(1)); // identical fix
    await advance(MOVING_INTERVAL_MS);
    await gpsTrailService.recordPoint("inc-2", fix(1)); // still identical
    await gpsTrailService.recordPoint("inc-2", fix(2)); // within interval after dedup? accepted (interval elapsed)
    expect(await gpsTrailService.getPendingCount()).toBe(2);

    for (let i = 3; i < 33; i++) {
      await advance(MOVING_INTERVAL_MS);
      await gpsTrailService.recordPoint("inc-2", fix(i));
    }
    post.mockReset().mockResolvedValue({ data: {} });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(post).toHaveBeenCalledTimes(32);
    const lats = post.mock.calls.map((c) => c[1].latitude);
    expect(lats).toEqual([...lats].sort((a, b) => a - b));
    expect(MAX_BATCH).toBe(20);
  });

  it("queues offline then flushes when connectivity returns", async () => {
    post.mockRejectedValue(new Error("offline"));
    gpsTrailService.start("inc-3");
    await gpsTrailService.recordPoint("inc-3", fix(1));
    expect(await gpsTrailService.getPendingCount()).toBe(1);
    post.mockReset().mockResolvedValue({ data: {} });
    await jest.advanceTimersByTimeAsync(5_000);
    expect(post).toHaveBeenCalledTimes(1);
    expect(await gpsTrailService.getPendingCount()).toBe(0);
  });

  it("stops on cancel and ignores later points", async () => {
    gpsTrailService.start("inc-4");
    await gpsTrailService.stop("inc-4");
    expect(gpsTrailService.isActive()).toBe(false);
    await gpsTrailService.recordPoint("inc-4", fix(1));
    expect(await gpsTrailService.getPendingCount()).toBe(0);
    expect(post).not.toHaveBeenCalled();
  });

  it("stops after the 6 hour hard cap", async () => {
    gpsTrailService.start("inc-5");
    await jest.advanceTimersByTimeAsync(HARD_CAP_MS + 1);
    expect(gpsTrailService.isActive()).toBe(false);
    await gpsTrailService.recordPoint("inc-5", fix(1));
    expect(post).not.toHaveBeenCalled();
  });
});
