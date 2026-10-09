import {
  buildStatusLine,
  buildPillText,
  cleanPhone,
  computeTripMode,
  formatAgo,
  initialsOf,
  routeProgressPercent,
} from "./tripFormat";

describe("tripFormat", () => {
  const now = new Date(2026, 0, 1, 18, 28, 0).getTime();

  it("computes modes", () => {
    expect(computeTripMode({ hasFix: false, active: true })).toBe("waiting");
    expect(computeTripMode({ hasFix: true, active: true, updatedAt: now - 5000 }, now)).toBe("live");
    expect(computeTripMode({ hasFix: true, active: true, updatedAt: now - 61000 }, now)).toBe("stale");
    expect(computeTripMode({ hasFix: true, active: false, distanceKm: 0.05 }, now)).toBe("arrived");
    expect(computeTripMode({ hasFix: true, active: false, distanceKm: 3 }, now)).toBe("ended");
  });

  it("builds the status line", () => {
    expect(buildStatusLine({ mode: "live", etaMinutes: 12, distanceKm: 3.4, now })).toBe(
      "On the way · Arriving 18:40 · 12 min · 3.4 km"
    );
    expect(buildStatusLine({ mode: "stale", ageMs: 120000 })).toBe("Last seen 2 min ago");
    expect(buildStatusLine({ mode: "live", isSos: true })).toBe("🚨 SOS - needs help");
    expect(buildStatusLine({ mode: "ended", isSos: true })).toBe("Sharing ended");
    expect(buildStatusLine({ mode: "arrived" })).toBe("Arrived safely");
    expect(buildStatusLine({ mode: "waiting" })).toBe("Waiting for location");
  });

  it("formats misc", () => {
    expect(formatAgo(3000)).toBe("3s ago");
    expect(buildPillText("live", 3000)).toBe("Live · updated 3s ago");
    expect(routeProgressPercent(1, 4)).toBe(75);
    expect(routeProgressPercent(1, null)).toBeNull();
    expect(routeProgressPercent(null, null, "arrived")).toBe(100);
    expect(cleanPhone("+91 98765-43210")).toBe("+919876543210");
    expect(cleanPhone("javascript:1")).toBe("");
    expect(initialsOf("priya sharma")).toBe("PS");
  });
});
