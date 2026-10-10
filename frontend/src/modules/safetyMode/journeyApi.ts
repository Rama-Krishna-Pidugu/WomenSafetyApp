/**
 * journeyApi.ts — thin client for the Safe Journey + behavior endpoints with a persistent
 * offline queue (same idea as incidentSyncService). Paths/fields follow
 * docs/superpowers/specs/2026-10-09-safe-journey-design.md exactly.
 *
 * Queued: start, events, escalate, end, behavior batches (all idempotent server-side via
 * journey id / client_event_id). NOT queued: pings (stale by the time they could be replayed).
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { apiClient } from '../../api/apiClient';
import { API_ENDPOINTS } from '../../api/apiEndpoints';
import { logger } from '../../utils/logger';
import { startSafetyPhotoCapture, stopSafetyPhotoCapture } from '../privacy/safetyPhotoCapture';

export const JOURNEY_QUEUE_KEY = '@aegis_journey_queue_v1';
const MAX_QUEUE = 500;

export interface JourneyStartBody {
  id: string;
  destination: { name?: string; lat: number; lng: number };
  origin: { lat: number; lng: number };
  route: Array<[number, number]>;
  planned_eta_at: string;
  notify_contact_ids?: string[];
  thresholds?: Record<string, number>;
}

export interface JourneyStartResponse {
  id: string;
  status: string;
  thresholds?: Record<string, number>;
  tracking?: { code: string; url: string };
  started_at?: string;
}

export interface JourneyEventBody {
  type: string;
  severity?: 'INFO' | 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  data?: Record<string, unknown>;
  occurred_at?: string;
  client_event_id?: string;
}

export interface BehaviorEventBody {
  signal: string;
  score?: number;
  severity?: string;
  data?: Record<string, unknown>;
  journey_id?: string;
  incident_id?: string;
  occurred_at?: string;
  client_event_id?: string;
}

export interface QueuedCall {
  id: string;
  url: string;
  body: unknown;
}

function isRetryable(err: any): boolean {
  const status = err?.response?.status ?? err?.status;
  if (status === undefined || status === null) return true; // network / timeout
  return status >= 500 || status === 408 || status === 429 || status === 401;
}

export function newClientEventId(prefix = 'jev'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function readQueue(): Promise<QueuedCall[]> {
  try {
    const raw = await AsyncStorage.getItem(JOURNEY_QUEUE_KEY);
    return raw ? (JSON.parse(raw) as QueuedCall[]) : [];
  } catch {
    return [];
  }
}

async function writeQueue(q: QueuedCall[]): Promise<void> {
  try {
    await AsyncStorage.setItem(JOURNEY_QUEUE_KEY, JSON.stringify(q.slice(-MAX_QUEUE)));
  } catch (err) {
    logger.warn('[journeyApi] could not persist queue', err);
  }
}

async function enqueue(call: QueuedCall): Promise<void> {
  const q = await readQueue();
  q.push(call);
  await writeQueue(q);
}

let flushing = false;

/** Replay queued calls in order; stops at the first retryable failure. Returns calls sent. */
export async function flushJourneyQueue(): Promise<number> {
  if (flushing) return 0;
  flushing = true;
  let sent = 0;
  try {
    const q = await readQueue();
    const remaining: QueuedCall[] = [];
    let blocked = false;
    for (const call of q) {
      if (blocked) {
        remaining.push(call);
        continue;
      }
      try {
        await apiClient.post(call.url, call.body);
        sent++;
      } catch (err) {
        if (isRetryable(err)) {
          blocked = true;
          remaining.push(call);
        } else {
          logger.warn(`[journeyApi] dropping permanently failing call ${call.url}`);
        }
      }
    }
    await writeQueue(remaining);
  } finally {
    flushing = false;
  }
  return sent;
}

export async function getQueuedCount(): Promise<number> {
  return (await readQueue()).length;
}

async function postQueued(url: string, body: unknown): Promise<boolean> {
  try {
    await apiClient.post(url, body);
    void flushJourneyQueue();
    return true;
  } catch (err) {
    if (isRetryable(err)) {
      await enqueue({ id: newClientEventId('q'), url, body });
    } else {
      logger.warn(`[journeyApi] ${url} rejected`, (err as any)?.response?.data ?? err);
    }
    return false;
  }
}

function activeSosIncidentId(): string | undefined {
  try {
    // lazy: the orchestrator pulls in native modules
    return require('../../services/sosOrchestratorService').getActiveIncidentId?.() ?? undefined;
  } catch {
    return undefined;
  }
}

export const journeyApi = {
  /** Returns the server response, or null when offline (the start call is then queued). */
  async start(body: JourneyStartBody): Promise<JourneyStartResponse | null> {
    try {
      const res = await apiClient.post<JourneyStartResponse>(API_ENDPOINTS.JOURNEYS, body);
      void flushJourneyQueue();
      return res.data;
    } catch (err) {
      if (isRetryable(err)) {
        await enqueue({ id: newClientEventId('q'), url: API_ENDPOINTS.JOURNEYS, body });
      } else {
        logger.warn('[journeyApi] start rejected', (err as any)?.response?.data ?? err);
      }
      return null;
    }
  },

  /** Pings are best-effort and never queued. */
  async ping(
    journeyId: string,
    body: { lat: number; lng: number; accuracy?: number; speed?: number; battery?: number; ts?: string }
  ): Promise<{ status: string; watchdog_stage?: number } | null> {
    try {
      const res = await apiClient.post(API_ENDPOINTS.journeyPing(journeyId), body);
      return res.data;
    } catch {
      return null;
    }
  },

  event(journeyId: string, body: JourneyEventBody): Promise<boolean> {
    return postQueued(API_ENDPOINTS.journeyEvents(journeyId), {
      ...body,
      client_event_id: body.client_event_id ?? newClientEventId(),
      occurred_at: body.occurred_at ?? new Date().toISOString(),
    });
  },

  /**
   * Stage 3 also sends the evidence incident id and, when the backend opens the 15-minute photo
   * window, starts the automatic safety-photo capture for that incident.
   */
  async escalate(
    journeyId: string,
    body: { stage: 2 | 3; reason: string; lat?: number; lng?: number; incident_id?: string }
  ): Promise<boolean> {
    if (body.stage !== 3) return postQueued(API_ENDPOINTS.journeyEscalate(journeyId), body);
    const payload = { ...body, incident_id: body.incident_id ?? activeSosIncidentId() };
    try {
      const res = await apiClient.post<{ photo_window?: { incident_id?: string } | null }>(
        API_ENDPOINTS.journeyEscalate(journeyId),
        payload
      );
      void flushJourneyQueue();
      const incidentId = res.data?.photo_window?.incident_id;
      if (incidentId) void startSafetyPhotoCapture(incidentId);
      return true;
    } catch (err) {
      if (isRetryable(err)) {
        await enqueue({ id: newClientEventId('q'), url: API_ENDPOINTS.journeyEscalate(journeyId), body: payload });
      } else {
        logger.warn('[journeyApi] escalate rejected', (err as any)?.response?.data ?? err);
      }
      return false;
    }
  },

  end(
    journeyId: string,
    body: { status: 'ARRIVED' | 'CANCELLED' | 'SOS'; lat?: number; lng?: number; incident_id?: string }
  ): Promise<boolean> {
    // an SOS-ended journey keeps capturing until the SOS itself is cancelled (or the 15 min cap)
    if (body.status !== 'SOS') stopSafetyPhotoCapture('journey ended');
    return postQueued(API_ENDPOINTS.journeyEnd(journeyId), body);
  },

  behavior(events: BehaviorEventBody[]): Promise<boolean> {
    return postQueued(API_ENDPOINTS.BEHAVIOR_EVENTS, { events });
  },
};
