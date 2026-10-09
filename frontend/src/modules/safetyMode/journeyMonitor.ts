/**
 * journeyMonitor.ts — pure, deterministic journey deviation engine.
 *
 * No timers, no I/O: every method takes the clock as an argument so it can be unit-tested.
 * Inputs : location fixes, planned route polyline, destination, thresholds.
 * Outputs: edge-triggered Signals (raised once until the condition clears).
 */

import { haversineM, pointToPolylineM, LatLng } from './utils/geo';
import { JourneyThresholds, DEFAULT_JOURNEY_THRESHOLDS } from './journeyThresholds';

export interface LocationFix {
  lat: number;
  lng: number;
  accuracy?: number | null;
  speed?: number | null;
  /** epoch ms */
  ts: number;
}

export type SignalType =
  | 'OFF_ROUTE'
  | 'MOVING_AWAY'
  | 'STATIONARY'
  | 'GPS_LOST'
  | 'ETA_OVERDUE'
  | 'ARRIVED'
  | 'REROUTE_NEEDED'
  // fed from src/modules/behavior and voice
  | 'RUNNING'
  | 'SUDDEN_STOP'
  | 'IMPACT'
  | 'VOICE_DISTRESS';

export interface Signal {
  type: SignalType;
  ts: number;
  data?: Record<string, unknown>;
}

/** Strong signals count towards "2 strong signals => stage 2". */
export const STRONG_SIGNALS: ReadonlySet<SignalType> = new Set<SignalType>([
  'OFF_ROUTE',
  'MOVING_AWAY',
  'STATIONARY',
  'ETA_OVERDUE',
  'IMPACT',
  'VOICE_DISTRESS',
]);

export interface MonitorOptions {
  route: LatLng[];
  destination: { lat: number; lng: number };
  /** planned arrival, epoch ms */
  plannedEtaMs: number;
  /** planned journey duration in seconds (for the 25% ETA grace rule) */
  plannedDurationS?: number;
  thresholds?: Partial<JourneyThresholds>;
  startedAtMs?: number;
}

export interface MonitorStatus {
  state: 'on_route' | 'off_route' | 'unknown';
  distanceToRouteM: number | null;
  distanceToDestinationM: number | null;
  effectiveCorridorM: number | null;
  lastFixTs: number | null;
  gpsLost: boolean;
  snoozedUntil: number | null;
}

const STATIONARY_RADIUS_M = 25;
const REROUTE_COOLDOWN_MS = 120_000;

export class JourneyMonitor {
  private route: LatLng[];
  private readonly dest: { lat: number; lng: number };
  private plannedEtaMs: number;
  private readonly durationS: number;
  private th: JourneyThresholds;

  private lastFix: LocationFix | null = null;
  private lastDistRoute: number | null = null;
  private lastEffCorridor: number | null = null;
  private lastDistDest: number | null = null;

  private offSince: number | null = null;
  private offRaised = false;
  private awayRaised = false;
  private gpsLostRaised = false;
  private etaRaised = false;
  private arrived = false;
  private stationaryRaised = false;
  private stationaryAnchor: { lat: number; lng: number; since: number } | null = null;
  private lastRerouteAt = -Infinity;
  private snoozedUntil: number | null = null;
  private readonly startedAt: number;

  /** [ts, distance-to-destination] of accurate fixes, newest last */
  private distHistory: Array<[number, number]> = [];

  constructor(opts: MonitorOptions) {
    this.route = opts.route.slice();
    this.dest = opts.destination;
    this.plannedEtaMs = opts.plannedEtaMs;
    this.durationS = opts.plannedDurationS ?? 0;
    this.th = { ...DEFAULT_JOURNEY_THRESHOLDS, ...(opts.thresholds ?? {}) } as JourneyThresholds;
    this.startedAt = opts.startedAtMs ?? 0;
  }

  getThresholds(): JourneyThresholds {
    return this.th;
  }

  setThresholds(t: Partial<JourneyThresholds>): void {
    this.th = { ...this.th, ...t };
  }

  /** Replace the polyline (after a reroute) and clear off-route state. */
  setRoute(route: LatLng[], plannedEtaMs?: number): void {
    this.route = route.slice();
    if (plannedEtaMs) this.plannedEtaMs = plannedEtaMs;
    this.offSince = null;
    this.offRaised = false;
    this.awayRaised = false;
    this.distHistory = [];
  }

  getRoute(): LatLng[] {
    return this.route;
  }

  /** Suppress deviation signals (off-route / moving-away / stationary) until `untilMs`. */
  snooze(untilMs: number): void {
    this.snoozedUntil = untilMs;
    this.offSince = null;
    this.offRaised = false;
    this.awayRaised = false;
    this.stationaryRaised = false;
    this.stationaryAnchor = null;
  }

  /** Re-arm off-route after a failed reroute so the user still gets escalated. */
  forceOffRoute(now: number): Signal[] {
    if (this.offRaised) return [];
    this.offRaised = true;
    return [this.offRouteSignal(now)];
  }

  isSnoozed(now: number): boolean {
    return this.snoozedUntil !== null && now < this.snoozedUntil;
  }

  getStatus(now: number): MonitorStatus {
    return {
      state:
        this.lastDistRoute === null ? 'unknown' : this.offSince !== null || this.offRaised ? 'off_route' : 'on_route',
      distanceToRouteM: this.lastDistRoute,
      distanceToDestinationM: this.lastDistDest,
      effectiveCorridorM: this.lastEffCorridor,
      lastFixTs: this.lastFix?.ts ?? null,
      gpsLost: this.gpsLostRaised,
      snoozedUntil: this.isSnoozed(now) ? this.snoozedUntil : null,
    };
  }

  getPlannedEtaMs(): number {
    return this.plannedEtaMs;
  }

  // ─── fixes ────────────────────────────────────────────────────────────────

  ingestFix(fix: LocationFix): Signal[] {
    const signals: Signal[] = [];
    const now = fix.ts;

    this.lastFix = fix;
    if (this.gpsLostRaised) this.gpsLostRaised = false; // GPS is back

    const acc = fix.accuracy ?? 0;
    // Too-inaccurate fixes never move deviation state (avoid urban-canyon false alarms).
    if (acc > this.th.min_accuracy_m) return signals;

    const distDest = haversineM(fix.lat, fix.lng, this.dest.lat, this.dest.lng);
    this.lastDistDest = distDest;
    this.distHistory.push([now, distDest]);
    const horizon = now - Math.max(this.th.regress_window_s * 2000, 180_000);
    while (this.distHistory.length > 2 && this.distHistory[0][0] < horizon) this.distHistory.shift();

    // Arrival wins over everything else.
    if (!this.arrived && distDest <= this.th.arrival_radius_m) {
      this.arrived = true;
      signals.push({ type: 'ARRIVED', ts: now, data: { distance_to_destination_m: Math.round(distDest) } });
      return signals;
    }
    if (this.arrived) return signals;

    const distRoute = pointToPolylineM(fix.lat, fix.lng, this.route);
    const corridor = Math.max(this.th.corridor_m, 2 * acc);
    this.lastDistRoute = distRoute;
    this.lastEffCorridor = corridor;

    if (this.isSnoozed(now)) return signals;
    this.snoozedUntil = null;

    // off-route corridor with hold
    if (distRoute > corridor) {
      if (this.offSince === null) this.offSince = now;
      const heldS = (now - this.offSince) / 1000;
      if (heldS >= this.th.off_route_hold_s && !this.offRaised) {
        const progress = this.progressTowardDestination(now);
        if (progress >= this.th.reroute_progress_m) {
          // Detour with steady progress: re-plan rather than alarm.
          if (now - this.lastRerouteAt >= REROUTE_COOLDOWN_MS) {
            this.lastRerouteAt = now;
            signals.push({
              type: 'REROUTE_NEEDED',
              ts: now,
              data: { distance_from_route_m: Math.round(distRoute), progress_m: Math.round(progress) },
            });
          }
        } else {
          this.offRaised = true;
          signals.push(this.offRouteSignal(now, distRoute, corridor));
        }
      }
    } else {
      this.offSince = null;
      this.offRaised = false;
      this.awayRaised = false;
    }

    // moving away (only meaningful while off the route)
    if (this.offSince !== null && !this.awayRaised) {
      const increase = this.regressionMeters(now);
      if (increase >= this.th.regress_m) {
        this.awayRaised = true;
        signals.push({
          type: 'MOVING_AWAY',
          ts: now,
          data: { net_increase_m: Math.round(increase), window_s: this.th.regress_window_s },
        });
      }
    }

    // stationary far from destination
    const radius = Math.max(STATIONARY_RADIUS_M, 2 * acc);
    if (
      !this.stationaryAnchor ||
      haversineM(fix.lat, fix.lng, this.stationaryAnchor.lat, this.stationaryAnchor.lng) > radius
    ) {
      this.stationaryAnchor = { lat: fix.lat, lng: fix.lng, since: now };
      this.stationaryRaised = false;
    } else if (
      !this.stationaryRaised &&
      now - this.stationaryAnchor.since >= this.th.stationary_min * 60_000 &&
      distDest > this.th.stationary_far_m
    ) {
      this.stationaryRaised = true;
      signals.push({
        type: 'STATIONARY',
        ts: now,
        data: { minutes: this.th.stationary_min, distance_to_destination_m: Math.round(distDest) },
      });
    }

    return signals;
  }

  // ─── time-driven signals ──────────────────────────────────────────────────

  tick(now: number): Signal[] {
    const signals: Signal[] = [];
    if (this.arrived) return signals;

    const lastTs = this.lastFix?.ts ?? this.startedAt;
    if (lastTs && !this.gpsLostRaised && now - lastTs >= this.th.gps_lost_s * 1000) {
      this.gpsLostRaised = true;
      signals.push({ type: 'GPS_LOST', ts: now, data: { silent_s: Math.round((now - lastTs) / 1000) } });
    }

    const graceMs = Math.max(this.th.eta_grace_min * 60_000, 0.25 * this.durationS * 1000);
    if (!this.etaRaised && now > this.plannedEtaMs + graceMs) {
      this.etaRaised = true;
      signals.push({
        type: 'ETA_OVERDUE',
        ts: now,
        data: { overdue_min: Math.round((now - this.plannedEtaMs) / 60_000) },
      });
    }
    return signals;
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  private offRouteSignal(now: number, distRoute?: number, corridor?: number): Signal {
    return {
      type: 'OFF_ROUTE',
      ts: now,
      data: {
        distance_from_route_m: Math.round(distRoute ?? this.lastDistRoute ?? 0),
        corridor_m: Math.round(corridor ?? this.lastEffCorridor ?? this.th.corridor_m),
        held_s: this.offSince !== null ? Math.round((now - this.offSince) / 1000) : 0,
      },
    };
  }

  /** Metres closer to the destination over the regress window (positive = progress). */
  private progressTowardDestination(now: number): number {
    return -this.regressionMeters(now, true);
  }

  /** Net increase in distance-to-destination over regress_window_s (negative = getting closer). */
  private regressionMeters(now: number, allowShort = false): number {
    const h = this.distHistory;
    if (h.length < 2) return 0;
    const windowMs = this.th.regress_window_s * 1000;
    const cutoff = now - windowMs;
    let ref = h[h.length - 1];
    for (const sample of h) {
      if (sample[0] >= cutoff) {
        ref = sample;
        break;
      }
    }
    const span = now - ref[0];
    if (span < windowMs * (allowShort ? 0.5 : 0.8)) return 0;
    return h[h.length - 1][1] - ref[1];
  }
}
