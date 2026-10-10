import {
  OverpassService,
  OVERPASS_ENDPOINTS,
  buildOverpassQuery,
  classifyElement,
  resetOverpassState,
} from "../overpassService";
import { isOpenNow } from "../openingHours";

const ok = (elements: any[]) => ({ ok: true, json: async () => ({ elements }) });

describe("OverpassService (Module 13)", () => {
  beforeEach(() => {
    resetOverpassState();
    (globalThis as any).fetch = jest.fn();
  });

  it("builds one combined query covering every category", () => {
    const q = buildOverpassQuery(12.9, 77.5, 5000, ["POLICE", "HOSPITAL"]);
    expect(q).toContain('"amenity"="police"');
    expect(q).toContain('"amenity"="hospital"');
    expect(q).toContain("around:5000,12.90000,77.50000");
  });

  it("makes a single request for all categories and classifies the result", async () => {
    (globalThis as any).fetch.mockResolvedValue(
      ok([
        { id: 1, type: "node", lat: 1, lon: 1, tags: { amenity: "police" } },
        { id: 2, type: "node", lat: 1, lon: 1, tags: { amenity: "hospital" } },
        { id: 3, type: "node", lat: 1, lon: 1, tags: { shop: "bakery" } },
      ])
    );
    const res = await OverpassService.queryEmergencyPois(1, 1, 1000);
    expect((globalThis as any).fetch).toHaveBeenCalledTimes(1);
    expect(res.map((r) => r.inferredCategory)).toEqual(["POLICE", "HOSPITAL"]);
  });

  it("tries mirrors sequentially and rejects when all fail", async () => {
    (globalThis as any).fetch.mockRejectedValue(new Error("boom"));
    await expect(OverpassService.queryEmergencyPois(1, 1, 1000)).rejects.toThrow("All Overpass mirrors failed");
    expect((globalThis as any).fetch).toHaveBeenCalledTimes(OVERPASS_ENDPOINTS.length);
  });

  it("falls over to the next mirror and cools down the failed one", async () => {
    (globalThis as any).fetch.mockRejectedValueOnce(new Error("429")).mockResolvedValue(ok([]));
    await OverpassService.queryEmergencyPois(1, 1, 1000);
    expect((globalThis as any).fetch.mock.calls[1][0]).toBe(OVERPASS_ENDPOINTS[1]);
    await OverpassService.queryEmergencyPois(2, 2, 1000);
    expect((globalThis as any).fetch.mock.calls[2][0]).toBe(OVERPASS_ENDPOINTS[1]);
  });

  it("classifies women's support and NGO tags", () => {
    expect(classifyElement({ social_facility: "shelter" })).toBe("WOMEN_SUPPORT");
    expect(classifyElement({ amenity: "social_facility", name: "Mahila Mandal" })).toBe("WOMEN_SUPPORT");
    expect(classifyElement({ office: "ngo" })).toBe("NGO");
  });
});

describe("isOpenNow", () => {
  const at = (iso: string) => new Date(iso);
  it("handles 24/7, ranges, off days and unknown formats", () => {
    expect(isOpenNow("24/7")).toBe(true);
    expect(isOpenNow(undefined)).toBeUndefined();
    expect(isOpenNow("sunrise-sunset")).toBeUndefined();
    const mon10 = at("2026-10-05T10:00:00");
    const mon20 = at("2026-10-05T20:00:00");
    expect(isOpenNow("Mo-Fr 09:00-17:00", mon10)).toBe(true);
    expect(isOpenNow("Mo-Fr 09:00-17:00", mon20)).toBe(false);
    expect(isOpenNow("Mo-Fr 09:00-17:00; Mo off", mon10)).toBe(false);
    expect(isOpenNow("Mo-Su 22:00-06:00", at("2026-10-05T02:00:00"))).toBe(true);
  });
});
