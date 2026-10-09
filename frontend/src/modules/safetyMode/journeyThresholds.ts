/**
 * Journey thresholds. Defaults mirror the API contract
 * (docs/superpowers/specs/2026-10-09-safe-journey-design.md); the server returns the merged set
 * on POST /journeys and that response is merged over these defaults. Per-journey overrides
 * can be passed in JourneyConfig.thresholds.
 */

export interface JourneyThresholds {
  corridor_m: number;
  off_route_hold_s: number;
  regress_m: number;
  regress_window_s: number;
  stationary_min: number;
  stationary_far_m: number;
  eta_grace_min: number;
  prompt_timeout_s: number;
  sos_countdown_s: number;
  min_accuracy_m: number;
  ping_interval_s: number;
  watchdog_no_contact_min: number;
  watchdog_overdue_min: number;
  arrival_radius_m: number;
  // client-only tuning (not part of the server contract)
  gps_lost_s: number;
  reroute_progress_m: number;
  snooze_min: number;
  fine_cooldown_s: number;
}

export const DEFAULT_JOURNEY_THRESHOLDS: JourneyThresholds = {
  corridor_m: 120,
  off_route_hold_s: 45,
  regress_m: 150,
  regress_window_s: 90,
  stationary_min: 5,
  stationary_far_m: 200,
  eta_grace_min: 10,
  prompt_timeout_s: 45,
  sos_countdown_s: 5,
  min_accuracy_m: 50,
  ping_interval_s: 15,
  watchdog_no_contact_min: 5,
  watchdog_overdue_min: 10,
  arrival_radius_m: 60,
  gps_lost_s: 60,
  reroute_progress_m: 100,
  snooze_min: 10,
  fine_cooldown_s: 300,
};

/** Merge layers left-to-right, ignoring non-finite / non-positive values. */
export function mergeThresholds(
  ...layers: Array<object | null | undefined>
): JourneyThresholds {
  const out: JourneyThresholds = { ...DEFAULT_JOURNEY_THRESHOLDS };
  for (const layer of layers) {
    if (!layer) continue;
    for (const key of Object.keys(DEFAULT_JOURNEY_THRESHOLDS) as Array<keyof JourneyThresholds>) {
      const v = (layer as Record<string, unknown>)[key];
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        out[key] = v;
      }
    }
  }
  return out;
}
