import { JourneyMonitor, LocationFix } from './journeyMonitor';
import { pointToPolylineM, haversineM } from './utils/geo';
import { mergeThresholds, DEFAULT_JOURNEY_THRESHOLDS } from './journeyThresholds';

// Route runs due east along lat 12.9 from lng 77.600 to 77.700 (~10.8 km).
const ROUTE: Array<[number, number]> = [
  [12.9, 77.6],
  [12.9, 77.7],
];
const DEST = { lat: 12.9, lng: 77.7 };
const T0 = 1_700_000_000_000;

function mk(extra: Partial<ConstructorParameters<typeof JourneyMonitor>[0]> = {}) {
  return new JourneyMonitor({
    route: ROUTE,
    destination: DEST,
    plannedEtaMs: T0 + 3600_000,
    plannedDurationS: 3600,
    startedAtMs: T0,
    ...extra,
  });
}

const fix = (lat: number, lng: number, tSec: number, accuracy = 10): LocationFix => ({
  lat,
  lng,
  accuracy,
  ts: T0 + tSec * 1000,
});

describe('geo', () => {
  it('measures point-to-polyline distance', () => {
    // 0.002 deg lat ~ 222 m north of the line
    const d = pointToPolylineM(12.902, 77.65, ROUTE);
    expect(d).toBeGreaterThan(215);
    expect(d).toBeLessThan(230);
    expect(pointToPolylineM(12.9, 77.65, ROUTE)).toBeLessThan(1);
  });
  it('clamps to segment ends', () => {
    const d = pointToPolylineM(12.9, 77.59, ROUTE);
    expect(Math.abs(d - haversineM(12.9, 77.59, 12.9, 77.6))).toBeLessThan(2);
  });
});

describe('thresholds', () => {
  it('has contract defaults and merges overrides, ignoring junk', () => {
    expect(DEFAULT_JOURNEY_THRESHOLDS.corridor_m).toBe(120);
    expect(DEFAULT_JOURNEY_THRESHOLDS.off_route_hold_s).toBe(45);
    const m = mergeThresholds({ corridor_m: 200 }, { off_route_hold_s: 'x', regress_m: -5 }, null);
    expect(m.corridor_m).toBe(200);
    expect(m.off_route_hold_s).toBe(45);
    expect(m.regress_m).toBe(150);
  });
});

describe('JourneyMonitor off-route', () => {
  it('stays quiet on the route', () => {
    const m = mk();
    for (let t = 0; t < 120; t += 5) {
      expect(m.ingestFix(fix(12.9, 77.62 + t * 0.0001, t))).toEqual([]);
    }
    expect(m.getStatus(T0).state).toBe('on_route');
  });

  it('raises OFF_ROUTE only after the hold period', () => {
    const m = mk();
    // 222 m off, stationary-ish (no progress): holds for 45 s
    expect(m.ingestFix(fix(12.902, 77.65, 0))).toEqual([]);
    expect(m.ingestFix(fix(12.902, 77.65, 30))).toEqual([]);
    const sigs = m.ingestFix(fix(12.902, 77.65, 46));
    expect(sigs.map((s) => s.type)).toEqual(['OFF_ROUTE']);
    // edge-triggered
    expect(m.ingestFix(fix(12.902, 77.65, 60))).toEqual([]);
  });

  it('a brief excursion shorter than the hold does not alarm and re-arms', () => {
    const m = mk();
    m.ingestFix(fix(12.902, 77.65, 0));
    m.ingestFix(fix(12.9, 77.65, 20)); // back on route
    expect(m.ingestFix(fix(12.902, 77.65, 40))).toEqual([]);
    expect(m.ingestFix(fix(12.902, 77.65, 80))).toEqual([]); // only 40 s since new breach
    expect(m.ingestFix(fix(12.902, 77.65, 90)).map((s) => s.type)).toEqual(['OFF_ROUTE']);
  });

  it('effective corridor widens to 2x accuracy', () => {
    const m = mk();
    // 222 m off but accuracy 50 -> corridor = max(120, 100) = 120 still off
    // use route offset ~ 110 m (0.001 deg) with accuracy 50 -> corridor 120 -> inside
    m.ingestFix(fix(12.901, 77.65, 0, 50));
    expect(m.ingestFix(fix(12.901, 77.65, 100, 50))).toEqual([]);
    // custom corridor 60, acc 45 -> eff 90 < 110 -> off; acc 45 ok (<=50)
    const m2 = mk({ thresholds: { corridor_m: 60 } });
    m2.ingestFix(fix(12.901, 77.65, 0, 45));
    // 110 m > max(60, 90)=90 -> breach, raised after hold
    const out = m2.ingestFix(fix(12.901, 77.65, 50, 45));
    expect(out.map((s) => s.type)).toEqual(['OFF_ROUTE']);
    // acc 55 -> eff would be 110, but fix is ignored entirely (>min_accuracy)
    const m3 = mk();
    m3.ingestFix(fix(12.902, 77.65, 0, 10));
    expect(m3.ingestFix(fix(12.902, 77.65, 100, 80))).toEqual([]);
  });

  it('ignores low-accuracy fixes for deviation logic', () => {
    const m = mk();
    for (let t = 0; t <= 200; t += 10) {
      expect(m.ingestFix(fix(12.91, 77.65, t, 120))).toEqual([]);
    }
  });
});

describe('JourneyMonitor moving away / reroute', () => {
  it('raises MOVING_AWAY when off route and distance to destination grows', () => {
    const m = mk();
    // off route and heading west (away from dest at lng 77.7), 15 m/s-ish
    const sigs: string[] = [];
    for (let t = 0; t <= 120; t += 10) {
      const out = m.ingestFix(fix(12.902, 77.65 - t * 0.0002, t));
      out.forEach((s) => sigs.push(s.type));
    }
    expect(sigs).toContain('MOVING_AWAY');
    expect(sigs).toContain('OFF_ROUTE');
  });

  it('requests a reroute (not an alarm) when off the corridor but progressing to the destination', () => {
    const m = mk();
    const sigs: string[] = [];
    // parallel detour 222 m north, advancing east ~0.0003 deg (32 m) per 10 s
    for (let t = 0; t <= 100; t += 10) {
      m.ingestFix(fix(12.902, 77.62 + t * 0.00003 * 1, t));
    }
    // speed up so progress >= 100 m in the window
    const m2 = mk();
    for (let t = 0; t <= 100; t += 10) {
      const out = m2.ingestFix(fix(12.902, 77.62 + t * 0.0002, t));
      out.forEach((s) => sigs.push(s.type));
    }
    expect(sigs).toContain('REROUTE_NEEDED');
    expect(sigs).not.toContain('OFF_ROUTE');
  });

  it('after setRoute the new polyline is the reference and state is cleared', () => {
    const m = mk();
    for (let t = 0; t <= 100; t += 10) m.ingestFix(fix(12.902, 77.62 + t * 0.0002, t));
    m.setRoute([
      [12.902, 77.6],
      [12.902, 77.7],
    ]);
    const out = m.ingestFix(fix(12.902, 77.65, 110));
    expect(out).toEqual([]);
    expect(m.getStatus(T0).state).toBe('on_route');
  });

  it('forceOffRoute raises OFF_ROUTE once (failed reroute fallback)', () => {
    const m = mk();
    expect(m.forceOffRoute(T0).map((s) => s.type)).toEqual(['OFF_ROUTE']);
    expect(m.forceOffRoute(T0)).toEqual([]);
  });
});

describe('JourneyMonitor stationary / gps / eta / arrival', () => {
  it('raises STATIONARY after stationary_min minutes far from destination', () => {
    const m = mk();
    const sigs: string[] = [];
    for (let t = 0; t <= 6 * 60; t += 15) {
      m.ingestFix(fix(12.9, 77.65, t)).forEach((s) => sigs.push(s.type));
    }
    expect(sigs).toEqual(['STATIONARY']);
  });

  it('does not raise STATIONARY near the destination', () => {
    const m = mk();
    const sigs: string[] = [];
    // 150 m from destination (outside 60 m arrival radius, inside 200 m far limit)
    for (let t = 0; t <= 7 * 60; t += 15) {
      m.ingestFix(fix(12.9, 77.6986, t)).forEach((s) => sigs.push(s.type));
    }
    expect(sigs).not.toContain('STATIONARY');
  });

  it('GPS lost after 60 s without a fix, clears on next fix', () => {
    const m = mk();
    m.ingestFix(fix(12.9, 77.6, 0));
    expect(m.tick(T0 + 30_000)).toEqual([]);
    expect(m.tick(T0 + 61_000).map((s) => s.type)).toEqual(['GPS_LOST']);
    expect(m.tick(T0 + 90_000)).toEqual([]);
    m.ingestFix(fix(12.9, 77.601, 100));
    expect(m.getStatus(T0).gpsLost).toBe(false);
    expect(m.tick(T0 + 170_000).map((s) => s.type)).toEqual(['GPS_LOST']);
  });

  it('ETA overdue uses max(grace, 25% of duration)', () => {
    const m = mk({ plannedEtaMs: T0 + 3600_000, plannedDurationS: 3600 }); // 25% = 15 min > 10 min
    m.ingestFix(fix(12.9, 77.6, 0));
    const eta = T0 + 3600_000;
    expect(m.tick(eta + 12 * 60_000).filter((s) => s.type === 'ETA_OVERDUE')).toEqual([]);
    expect(m.tick(eta + 16 * 60_000).filter((s) => s.type === 'ETA_OVERDUE')).toHaveLength(1);
    expect(m.tick(eta + 20 * 60_000).filter((s) => s.type === 'ETA_OVERDUE')).toHaveLength(0);
  });

  it('arrival within arrival_radius_m', () => {
    const m = mk();
    expect(m.ingestFix(fix(12.9, 77.6996, 0)).map((s) => s.type)).toEqual(['ARRIVED']); // ~43 m
  });
});

describe('JourneyMonitor snooze', () => {
  it('suppresses deviation signals while snoozed, resumes after', () => {
    const m = mk();
    m.snooze(T0 + 10 * 60_000);
    const sigs: string[] = [];
    for (let t = 0; t <= 300; t += 15) m.ingestFix(fix(12.902, 77.65, t)).forEach((s) => sigs.push(s.type));
    expect(sigs).toEqual([]);
    for (let t = 601; t <= 700; t += 15) m.ingestFix(fix(12.902, 77.65, t)).forEach((s) => sigs.push(s.type));
    expect(sigs).toContain('OFF_ROUTE');
  });
});
