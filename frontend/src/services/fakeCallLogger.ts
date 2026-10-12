/**
 * Fake Call Logger Service (Module 8)
 *
 * Non-blocking, resilient client-side event logging for Fake Call interactions.
 * Persists lifecycle events to the backend (/api/v1/fake-call/events) for
 * activity history, debugging, and analytics.
 *
 * Guarantees:
 * 1. Failures never interrupt or crash the Fake Call UI or audio flow.
 * 2. Deduplicates rapid taps, retries, and re-renders.
 * 3. Never sends passwords, auth tokens, or private conversational audio.
 */

import { apiClient } from "../api/apiClient";

export type FakeCallEventType =
  | "FAKE_CALL_SCHEDULED"
  | "FAKE_CALL_COUNTDOWN_STARTED"
  | "FAKE_CALL_CANCELLED"
  | "FAKE_CALL_INCOMING_DISPLAYED"
  | "FAKE_CALL_ANSWERED"
  | "FAKE_CALL_ENDED"
  | "FAKE_CALL_AUDIO_STARTED"
  | "FAKE_CALL_AUDIO_FAILED";

export interface FakeCallLogPayload {
  id?: string;
  session_id: string;
  event_type: FakeCallEventType;
  caller_name: string;
  delay_seconds?: number | null;
  status: "success" | "failure";
  error_details?: string | null;
  metadata?: Record<string, any>;
  occurred_at?: string;
}

function generateUUID(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Crypto = require("expo-crypto");
    if (Crypto?.randomUUID) {
      return Crypto.randomUUID();
    }
  } catch {
    // Fallback in environments without expo-crypto
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

class FakeCallLogger {
  private currentSessionId: string | null = null;
  private recentEvents: Map<string, number> = new Map();
  private readonly DEDUPE_WINDOW_MS = 2000;

  /**
   * Start a new fake call session or return the active session ID.
   */
  public startNewSession(): string {
    this.currentSessionId = generateUUID();
    return this.currentSessionId;
  }

  /**
   * Get the current active session ID, generating one if not set.
   */
  public getActiveSessionId(): string {
    if (!this.currentSessionId) {
      this.currentSessionId = generateUUID();
    }
    return this.currentSessionId;
  }

  /**
   * Explicitly set the active session ID (e.g. passed via navigation params).
   */
  public setSessionId(sessionId: string): void {
    if (sessionId && sessionId.trim()) {
      this.currentSessionId = sessionId;
    }
  }

  /**
   * Clear the active session upon call completion.
   */
  public clearSession(): void {
    this.currentSessionId = null;
  }

  /**
   * Internal deduplication guard. Returns true if duplicate within window.
   */
  private isDuplicate(sessionId: string, eventType: FakeCallEventType): boolean {
    const dedupeKey = `${sessionId}:${eventType}`;
    const now = Date.now();
    const lastTimestamp = this.recentEvents.get(dedupeKey);

    if (lastTimestamp && now - lastTimestamp < this.DEDUPE_WINDOW_MS) {
      return true;
    }

    this.recentEvents.set(dedupeKey, now);

    // Prune stale cache entries if too large
    if (this.recentEvents.size > 200) {
      for (const [key, timestamp] of this.recentEvents.entries()) {
        if (now - timestamp > 60000) {
          this.recentEvents.delete(key);
        }
      }
    }

    return false;
  }

  /**
   * Send log event to backend in a non-blocking, fail-safe manner.
   */
  public async sendEvent(payload: FakeCallLogPayload): Promise<boolean> {
    const sessionId = payload.session_id || this.getActiveSessionId();

    if (this.isDuplicate(sessionId, payload.event_type)) {
      console.log(`[FakeCallLogger] Deduplicated repeated event: ${payload.event_type} (${sessionId})`);
      return false;
    }

    const fullPayload: FakeCallLogPayload = {
      id: payload.id || generateUUID(),
      session_id: sessionId,
      event_type: payload.event_type,
      caller_name: payload.caller_name || "Unknown",
      delay_seconds: payload.delay_seconds ?? null,
      status: payload.status || "success",
      error_details: payload.error_details ? String(payload.error_details).substring(0, 2000) : null,
      metadata: payload.metadata || {},
      occurred_at: payload.occurred_at || new Date().toISOString(),
    };

    try {
      console.log(`[FakeCallLogger] Logging event: ${fullPayload.event_type} (caller: ${fullPayload.caller_name})`);
      await apiClient.post("/api/v1/fake-call/events", fullPayload);
      return true;
    } catch (err: any) {
      // Non-blocking: logging failures must NEVER interrupt or crash the UI or call flow
      console.warn(`[FakeCallLogger] Non-blocking warning: failed to post event ${fullPayload.event_type}:`, err?.message || err);
      return false;
    }
  }

  public async logScheduled(callerName: string, delaySeconds: number, sessionId?: string): Promise<boolean> {
    const sid = sessionId || this.startNewSession();
    return this.sendEvent({
      session_id: sid,
      event_type: "FAKE_CALL_SCHEDULED",
      caller_name: callerName,
      delay_seconds: delaySeconds,
      status: "success",
    });
  }

  public async logCountdownStarted(callerName: string, delaySeconds: number, sessionId?: string): Promise<boolean> {
    const sid = sessionId || this.getActiveSessionId();
    return this.sendEvent({
      session_id: sid,
      event_type: "FAKE_CALL_COUNTDOWN_STARTED",
      caller_name: callerName,
      delay_seconds: delaySeconds,
      status: "success",
    });
  }

  public async logCancelled(callerName: string, sessionId?: string): Promise<boolean> {
    const sid = sessionId || this.getActiveSessionId();
    const result = await this.sendEvent({
      session_id: sid,
      event_type: "FAKE_CALL_CANCELLED",
      caller_name: callerName,
      status: "success",
    });
    this.clearSession();
    return result;
  }

  public async logIncomingDisplayed(callerName: string, sessionId?: string): Promise<boolean> {
    const sid = sessionId || this.getActiveSessionId();
    return this.sendEvent({
      session_id: sid,
      event_type: "FAKE_CALL_INCOMING_DISPLAYED",
      caller_name: callerName,
      status: "success",
    });
  }

  public async logAnswered(callerName: string, sessionId?: string): Promise<boolean> {
    const sid = sessionId || this.getActiveSessionId();
    return this.sendEvent({
      session_id: sid,
      event_type: "FAKE_CALL_ANSWERED",
      caller_name: callerName,
      status: "success",
    });
  }

  public async logEnded(callerName: string, sessionId?: string, metadata?: Record<string, any>): Promise<boolean> {
    const sid = sessionId || this.getActiveSessionId();
    const result = await this.sendEvent({
      session_id: sid,
      event_type: "FAKE_CALL_ENDED",
      caller_name: callerName,
      status: "success",
      metadata: metadata || {},
    });
    this.clearSession();
    return result;
  }

  public async logAudioStarted(callerName: string, sessionId?: string, metadata?: Record<string, any>): Promise<boolean> {
    const sid = sessionId || this.getActiveSessionId();
    return this.sendEvent({
      session_id: sid,
      event_type: "FAKE_CALL_AUDIO_STARTED",
      caller_name: callerName,
      status: "success",
      metadata: metadata || {},
    });
  }

  public async logAudioFailed(callerName: string, error: any, sessionId?: string): Promise<boolean> {
    const sid = sessionId || this.getActiveSessionId();
    return this.sendEvent({
      session_id: sid,
      event_type: "FAKE_CALL_AUDIO_FAILED",
      caller_name: callerName,
      status: "failure",
      error_details: error instanceof Error ? error.message : String(error),
    });
  }
}

export const fakeCallLogger = new FakeCallLogger();
