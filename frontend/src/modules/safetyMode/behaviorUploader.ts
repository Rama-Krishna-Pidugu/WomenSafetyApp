/**
 * behaviorUploader.ts — batches behavior events (module 18) and uploads them to
 * POST /behavior/events (<= 100 per request, offline-queued by journeyApi).
 */

import { journeyApi, BehaviorEventBody, newClientEventId } from './journeyApi';

const MAX_BATCH = 100;
const FLUSH_AT = 20;
const FLUSH_INTERVAL_MS = 30_000;

export class BehaviorUploader {
  private buf: BehaviorEventBody[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private journeyId: string) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), FLUSH_INTERVAL_MS);
  }

  add(e: Omit<BehaviorEventBody, 'journey_id' | 'client_event_id' | 'occurred_at'> & { occurred_at?: string }): void {
    this.buf.push({
      ...e,
      journey_id: this.journeyId,
      client_event_id: newClientEventId('bev'),
      occurred_at: e.occurred_at ?? new Date().toISOString(),
    });
    if (this.buf.length >= FLUSH_AT) void this.flush();
  }

  async flush(): Promise<void> {
    while (this.buf.length > 0) {
      const batch = this.buf.splice(0, MAX_BATCH);
      await journeyApi.behavior(batch);
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
  }
}
