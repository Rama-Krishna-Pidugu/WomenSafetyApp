/**
 * Module 19: GPS history. Records throttled GPS points for an active SOS incident and
 * POSTs them to /incidents/{id}/locations. Fed by the orchestrator's existing location
 * watcher (no second watcher / permission prompt). Offline-safe via an AsyncStorage queue.
 * Never throws into the caller and never logs coordinates.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { apiClient } from "../api/apiClient";
import { API_ENDPOINTS } from "../api/apiEndpoints";
import { isRetryableSyncError } from "./syncErrors";

export const GPS_QUEUE_KEY = "aegis_pending_gps_trail";
export const MOVING_INTERVAL_MS = 10_000;
export const STILL_INTERVAL_MS = 30_000;
export const MAX_BATCH = 20;
export const MAX_QUEUE = 500;
export const HARD_CAP_MS = 6 * 60 * 60 * 1000;
const MOVING_SPEED_MS = 0.5;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;

export interface GpsFix {
  latitude: number;
  longitude: number;
  accuracy?: number | null;
  speed?: number | null;
  heading?: number | null;
  timestamp?: number;
}

interface QueuedPoint {
  incidentId: string;
  latitude: number;
  longitude: number;
  accuracy?: number;
  speed?: number;
  heading?: number;
  timestamp: string;
}

const num = (v: number | null | undefined): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

class GpsTrailService {
  private incidentId: string | null = null;
  private startedAt = 0;
  private lastAcceptedAt = 0;
  private lastKey: string | null = null;
  private lastSpeed = 0;
  private flushing = false;
  private failures = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private capTimer: ReturnType<typeof setTimeout> | null = null;

  start(incidentId: string): void {
    if (this.incidentId === incidentId) return;
    this.clearTimers();
    this.incidentId = incidentId;
    this.startedAt = Date.now();
    this.lastAcceptedAt = 0;
    this.lastKey = null;
    this.lastSpeed = 0;
    this.failures = 0;
    this.capTimer = setTimeout(() => void this.stop(incidentId), HARD_CAP_MS);
    void this.flush();
  }

  isActive(): boolean {
    return this.incidentId !== null;
  }

  /** Offer a fix from the location watcher. Throttled and de-duplicated; fire-and-forget. */
  async recordPoint(incidentId: string, fix: GpsFix): Promise<void> {
    try {
      if (this.incidentId !== incidentId) return;
      const now = Date.now();
      if (now - this.startedAt >= HARD_CAP_MS) {
        await this.stop(incidentId);
        return;
      }
      if (!Number.isFinite(fix.latitude) || !Number.isFinite(fix.longitude)) return;

      const key = `${fix.latitude.toFixed(6)},${fix.longitude.toFixed(6)}`;
      if (key === this.lastKey) return;
      const speed = num(fix.speed);
      const moving = (speed ?? this.lastSpeed) > MOVING_SPEED_MS;
      const interval = moving ? MOVING_INTERVAL_MS : STILL_INTERVAL_MS;
      if (this.lastAcceptedAt && now - this.lastAcceptedAt < interval) return;

      this.lastAcceptedAt = now;
      this.lastKey = key;
      this.lastSpeed = speed ?? 0;
      await this.enqueue({
        incidentId,
        latitude: fix.latitude,
        longitude: fix.longitude,
        accuracy: num(fix.accuracy),
        speed,
        heading: num(fix.heading),
        timestamp: new Date(fix.timestamp ?? now).toISOString(),
      });
      void this.flush();
    } catch {
      // Best-effort: GPS history must never affect the SOS flow.
    }
  }

  /** Stop sampling (cancel / resolve / end / hard cap) and make a final flush attempt. */
  async stop(incidentId?: string): Promise<void> {
    if (incidentId && this.incidentId !== incidentId) return;
    this.incidentId = null;
    if (this.capTimer) clearTimeout(this.capTimer);
    this.capTimer = null;
    await this.flush();
  }

  /** Send queued points in order, up to MAX_BATCH per round. Safe to call any time. */
  async flush(): Promise<number> {
    if (this.flushing) return 0;
    this.flushing = true;
    let sent = 0;
    try {
      for (;;) {
        const queue = await this.readQueue();
        if (queue.length === 0) break;
        const batch = queue.slice(0, MAX_BATCH);
        let okCount = 0;
        for (const p of batch) {
          try {
            await apiClient.post(`${API_ENDPOINTS.INCIDENTS}/${p.incidentId}/locations`, {
              latitude: p.latitude,
              longitude: p.longitude,
              accuracy: p.accuracy,
              speed: p.speed,
              heading: p.heading,
              timestamp: p.timestamp,
            });
            okCount++;
          } catch (err) {
            if (isRetryableSyncError(err)) break; // offline / 5xx: keep order, retry later
            okCount++; // rejected for good (4xx): park (drop) this point and keep going
          }
        }
        if (okCount > 0) {
          // Re-read so points enqueued during the POSTs are kept.
          const latest = await this.readQueue();
          await this.writeQueue(latest.slice(okCount));
          sent += okCount;
        }
        if (okCount < batch.length) {
          this.scheduleRetry();
          return sent;
        }
      }
      this.failures = 0;
    } catch {
      this.scheduleRetry();
    } finally {
      this.flushing = false;
    }
    return sent;
  }

  async getPendingCount(): Promise<number> {
    return (await this.readQueue()).length;
  }

  private scheduleRetry(): void {
    if (this.retryTimer) return;
    this.failures++;
    const delay = Math.min(BACKOFF_BASE_MS * 2 ** (this.failures - 1), BACKOFF_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flush();
    }, delay);
  }

  private clearTimers(): void {
    if (this.capTimer) clearTimeout(this.capTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.capTimer = null;
    this.retryTimer = null;
  }

  private async enqueue(point: QueuedPoint): Promise<void> {
    const queue = await this.readQueue();
    queue.push(point);
    await this.writeQueue(queue.length > MAX_QUEUE ? queue.slice(queue.length - MAX_QUEUE) : queue);
  }

  private async readQueue(): Promise<QueuedPoint[]> {
    try {
      const raw = await AsyncStorage.getItem(GPS_QUEUE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private async writeQueue(queue: QueuedPoint[]): Promise<void> {
    try {
      await AsyncStorage.setItem(GPS_QUEUE_KEY, JSON.stringify(queue));
    } catch {
      // Storage unavailable: drop silently.
    }
  }
}

export const gpsTrailService = new GpsTrailService();
