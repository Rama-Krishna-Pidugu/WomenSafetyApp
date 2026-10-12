/**
 * Module 19: Incident Timeline & Complete Incident History
 *
 * Central persistent event history system connecting to FastAPI backend
 * (/api/v1/incidents) with offline AsyncStorage queueing & idempotency.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { apiClient } from "../api/apiClient";
import { API_ENDPOINTS } from "../api/apiEndpoints";
import { IncidentEventType, EventSource, IncidentEventRecord, EVENT_DISPLAY_CONFIG } from "../data/incidentEvents";
import { logger } from '../utils/logger';
import { gpsTrailService, GPS_QUEUE_KEY } from "./gpsTrailService";
import { isRetryableSyncError } from "./syncErrors";
import { networkMonitor } from "../api/networkMonitor";
import { registerAuthResetHandler } from "../infrastructure/auth/firebaseAuthService";
import { AppState } from "react-native";

const STORAGE_PENDING_EVENTS_KEY = "aegis_pending_timeline_events";
const STORAGE_INCIDENTS_CACHE_KEY = "aegis_incidents_cache";
/** Queued /emergency/incidents/sync calls (SOS start with first GPS fix, SOS end): replayed in order. */
const STORAGE_PENDING_SYNCS_KEY = "aegis_pending_incident_syncs";
const MAX_PENDING = 500;

export interface IncidentDto {
  id: string;
  clientIncidentId?: string;
  userId: string;
  triggerSource: string;
  status: "CREATED" | "ACTIVE" | "RESOLVED" | "CLOSED" | string;
  dangerScore: number;
  latitude?: number | null;
  longitude?: number | null;
  destinationName?: string | null;
  notes?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  createdAt: string;
}

export interface TimelineEventDto {
  id: string;
  incidentId: string;
  userId: string;
  eventType: IncidentEventType;
  source: EventSource | string;
  severity: "INFO" | "LOW" | "MEDIUM" | "HIGH" | "CRITICAL" | string;
  title?: string;
  description?: string;
  metadata?: Record<string, unknown>;
  clientTimestamp?: string;
  serverTimestamp: string;
  createdAt: string;
}

export interface PendingTimelineEvent {
  clientEventId: string;
  incidentId: string;
  eventType: IncidentEventType;
  source: string;
  severity?: string;
  title: string;
  description?: string;
  metadata?: Record<string, unknown>;
  clientTimestamp: number;
}

class IncidentSyncService {
  /**
   * Create or register an incident on the backend
   */
  async createIncident(payload: {
    clientIncidentId: string;
    triggerSource: string;
    latitude?: number;
    longitude?: number;
    notes?: string;
    dangerScore?: number;
  }): Promise<IncidentDto | null> {
    try {
      const res = await apiClient.post<IncidentDto>(API_ENDPOINTS.INCIDENTS, payload);
      return res.data;
    } catch (err) {
      console.warn("[IncidentSyncService] Failed to create incident on server (offline mode):", err);
      return null;
    }
  }

  /**
   * Fetch all historical incidents for the current authenticated user
   */
  async fetchUserIncidents(): Promise<{ incidents: IncidentDto[]; isOffline: boolean }> {
    try {
      const res = await apiClient.get<IncidentDto[]>(API_ENDPOINTS.INCIDENTS);
      if (Array.isArray(res.data)) {
        await AsyncStorage.setItem(STORAGE_INCIDENTS_CACHE_KEY, JSON.stringify(res.data));
        return { incidents: res.data, isOffline: false };
      }
    } catch (err) {
      console.warn("[IncidentSyncService] Error fetching incidents from server, using local cache:", err);
    }

    // Fallback to local cached incidents
    try {
      const raw = await AsyncStorage.getItem(STORAGE_INCIDENTS_CACHE_KEY);
      if (raw) {
        return { incidents: JSON.parse(raw), isOffline: true };
      }
    } catch {}

    return { incidents: [], isOffline: true };
  }

  /**
   * Fetch full authoritative chronological timeline for an incident
   */
  async fetchIncidentTimeline(incidentId: string): Promise<{ events: TimelineEventDto[]; isOffline: boolean }> {
    try {
      const url = `${API_ENDPOINTS.INCIDENTS}/${incidentId}/timeline`;
      const res = await apiClient.get<TimelineEventDto[]>(url);
      if (Array.isArray(res.data)) {
        return { events: res.data, isOffline: false };
      }
    } catch (err) {
      console.warn(`[IncidentSyncService] Error fetching timeline for ${incidentId}:`, err);
    }

    // Return any locally queued events for this incident if server unreachable
    const pending = await this.getPendingEvents();
    const incidentPending = pending
      .filter((p) => p.incidentId === incidentId)
      .map((p) => ({
        id: p.clientEventId,
        incidentId: p.incidentId,
        userId: "local-user",
        eventType: p.eventType,
        source: p.source,
        severity: p.severity || "INFO",
        title: p.title,
        description: p.description,
        metadata: p.metadata,
        clientTimestamp: new Date(p.clientTimestamp).toISOString(),
        serverTimestamp: new Date(p.clientTimestamp).toISOString(),
        createdAt: new Date(p.clientTimestamp).toISOString(),
      }));

    return { events: incidentPending, isOffline: true };
  }

  /**
   * Log a new timeline event with idempotency and offline queueing
   */
  async logTimelineEvent(payload: {
    incidentId: string;
    eventType: IncidentEventType;
    source?: string;
    severity?: "INFO" | "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
    title: string;
    description?: string;
    metadata?: Record<string, unknown>;
    clientEventId?: string;
    occurredAt?: number;
  }): Promise<void> {
    const clientEventId = payload.clientEventId || `evt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const eventBody = {
      clientEventId,
      eventType: payload.eventType,
      source: payload.source || "SOS",
      severity: payload.severity || "INFO",
      title: payload.title,
      description: payload.description,
      metadata: payload.metadata,
      clientTimestamp: new Date(payload.occurredAt ?? Date.now()).toISOString(),
    };

    try {
      const url = `${API_ENDPOINTS.INCIDENTS}/${payload.incidentId}/timeline`;
      await apiClient.post(url, eventBody);
    } catch (err) {
      if (!isRetryableSyncError(err)) {
        // The server rejected this event for good (4xx): queueing it would only re-fail forever.
        console.warn("[IncidentSyncService] Timeline event rejected by server, dropping:", err);
        return;
      }
      console.warn("[IncidentSyncService] Server unreachable, queueing timeline event for offline retry:", err);
      await this.queuePendingEvent({
        clientEventId,
        incidentId: payload.incidentId,
        eventType: payload.eventType,
        source: payload.source || "SOS",
        severity: payload.severity,
        title: payload.title,
        description: payload.description,
        metadata: payload.metadata,
        clientTimestamp: payload.occurredAt ?? Date.now(),
      });
    }
  }

  /**
   * Canonical event emitter: {type, occurredAt, incidentId, data}. Never throws and is
   * safe to call from any module (SOS pipeline, recorders, live sharing, uploads).
   */
  async emitEvent(evt: {
    type: IncidentEventType;
    incidentId: string;
    data?: Record<string, unknown>;
    occurredAt?: number;
    source?: EventSource | string;
    severity?: "INFO" | "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  }): Promise<void> {
    try {
      await this.logTimelineEvent({
        incidentId: evt.incidentId,
        eventType: evt.type,
        source: evt.source,
        severity: evt.severity,
        title: EVENT_DISPLAY_CONFIG[evt.type]?.title ?? evt.type,
        metadata: evt.data,
        occurredAt: evt.occurredAt ?? Date.now(),
      });
    } catch (err) {
      console.warn(`[IncidentSyncService] emitEvent(${evt.type}) failed:`, err);
    }
  }

  /**
   * Offline Queue: Add event to pending storage
   */
  private async queuePendingEvent(event: PendingTimelineEvent): Promise<void> {
    try {
      const list = await this.getPendingEvents();
      list.push(event);
      await AsyncStorage.setItem(
        STORAGE_PENDING_EVENTS_KEY,
        JSON.stringify(list.length > MAX_PENDING ? list.slice(list.length - MAX_PENDING) : list)
      );
    } catch (err) {
      logger.error("[IncidentSyncService] Error saving pending event:", err);
    }
  }

  /**
   * Offline Queue: Read all pending events
   */
  async getPendingEvents(): Promise<PendingTimelineEvent[]> {
    try {
      const raw = await AsyncStorage.getItem(STORAGE_PENDING_EVENTS_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }

  /**
   * Lifecycle sync (SOS start with the first GPS fix / SOS end): POSTs /emergency/incidents/sync,
   * which creates or closes the incident row and fires the Safety Circle push. Idempotent on the
   * server; queued and replayed when the failure is retryable (offline), dropped when the server
   * rejects it for good.
   */
  async syncLifecycle(payload: Record<string, unknown>): Promise<boolean> {
    try {
      await apiClient.post(API_ENDPOINTS.EMERGENCY_INCIDENTS_SYNC, payload);
      return true;
    } catch (err) {
      if (!isRetryableSyncError(err)) {
        console.warn("[IncidentSyncService] Lifecycle sync rejected by server, dropping:", err);
        return false;
      }
      console.warn("[IncidentSyncService] Lifecycle sync failed, queued for retry:", err);
      try {
        const raw = await AsyncStorage.getItem(STORAGE_PENDING_SYNCS_KEY);
        const list: Record<string, unknown>[] = raw ? JSON.parse(raw) : [];
        list.push(payload);
        await AsyncStorage.setItem(
          STORAGE_PENDING_SYNCS_KEY,
          JSON.stringify(list.length > MAX_PENDING ? list.slice(list.length - MAX_PENDING) : list)
        );
      } catch (qErr) {
        logger.error("[IncidentSyncService] Error saving pending lifecycle sync:", qErr);
      }
      return false;
    }
  }

  private syncing = false;

  /**
   * Retry syncing everything that is queued: lifecycle syncs first (the incident row must exist),
   * then timeline events, then GPS points. Non-retryable 4xx entries are parked (dropped);
   * retryable ones stay queued.
   */
  async syncPendingEvents(): Promise<number> {
    if (this.syncing) return 0;
    this.syncing = true;
    try {
      let syncedCount = 0;

      try {
        const raw = await AsyncStorage.getItem(STORAGE_PENDING_SYNCS_KEY);
        const syncs: Record<string, unknown>[] = raw ? JSON.parse(raw) : [];
        if (syncs.length > 0) {
          const keep: Record<string, unknown>[] = [];
          for (const payload of syncs) {
            if (keep.length > 0) {
              keep.push(payload); // preserve order behind an entry that is still failing
              continue;
            }
            try {
              await apiClient.post(API_ENDPOINTS.EMERGENCY_INCIDENTS_SYNC, payload);
              syncedCount++;
            } catch (err) {
              if (isRetryableSyncError(err)) keep.push(payload);
            }
          }
          await AsyncStorage.setItem(STORAGE_PENDING_SYNCS_KEY, JSON.stringify(keep));
        }
      } catch {
        /* storage unavailable */
      }

      const list = await this.getPendingEvents();
      const remaining: PendingTimelineEvent[] = [];
      for (const item of list) {
        try {
          const url = `${API_ENDPOINTS.INCIDENTS}/${item.incidentId}/timeline`;
          await apiClient.post(url, {
            clientEventId: item.clientEventId,
            eventType: item.eventType,
            source: item.source,
            severity: item.severity || "INFO",
            title: item.title,
            description: item.description,
            metadata: item.metadata,
            clientTimestamp: new Date(item.clientTimestamp).toISOString(),
          });
          syncedCount++;
        } catch (err) {
          if (isRetryableSyncError(err)) remaining.push(item);
          // else: parked - a permanently rejected event must not sit in the queue forever
        }
      }
      if (list.length > 0) {
        await AsyncStorage.setItem(STORAGE_PENDING_EVENTS_KEY, JSON.stringify(remaining));
      }
      void gpsTrailService.flush().catch(() => undefined);
      return syncedCount;
    } finally {
      this.syncing = false;
    }
  }

  /** Drops every per-user local queue/cache (called on sign-out or account switch). */
  async clearLocalQueues(): Promise<void> {
    try {
      await Promise.all(
        [STORAGE_PENDING_EVENTS_KEY, STORAGE_PENDING_SYNCS_KEY, STORAGE_INCIDENTS_CACHE_KEY, GPS_QUEUE_KEY].map((k) =>
          AsyncStorage.removeItem(k)
        )
      );
    } catch {
      /* best effort */
    }
  }
}

export const incidentSyncService = new IncidentSyncService();

// Sign-out / account switch: queued events belong to the previous user and must not be replayed.
if (typeof registerAuthResetHandler === "function") {
  registerAuthResetHandler(() => incidentSyncService.clearLocalQueues());
}

let syncStarted = false;
/**
 * Drains the offline queues now, on every connectivity regain and on app foreground. Idempotent;
 * call at app start and again once auth is ready (a drain before sign-in just stays queued).
 */
export function startIncidentSyncService(): void {
  if (!syncStarted) {
    syncStarted = true;
    try {
      networkMonitor.onNetworkChange((online) => {
        if (online) void incidentSyncService.syncPendingEvents().catch(() => undefined);
      });
    } catch (err) {
      console.warn("[IncidentSyncService] Could not subscribe to network changes:", err);
    }
    try {
      AppState.addEventListener("change", (state) => {
        if (state === "active") void incidentSyncService.syncPendingEvents().catch(() => undefined);
      });
    } catch (err) {
      console.warn("[IncidentSyncService] Could not subscribe to app state changes:", err);
    }
  }
  void incidentSyncService.syncPendingEvents().catch(() => undefined);
}

/** Backward compatible helpers */
export async function emitIncidentEvent(evt: Parameters<IncidentSyncService["emitEvent"]>[0]): Promise<void> {
  return incidentSyncService.emitEvent(evt);
}

export async function syncIncidentEvent(payload: any): Promise<void> {
  if (payload.clientIncidentId) {
    await incidentSyncService.logTimelineEvent({
      incidentId: payload.clientIncidentId,
      eventType: (payload.step as IncidentEventType) || "LOCATION_UPDATED",
      source: payload.source || "SOS",
      title: payload.step || "Safety event",
      description: payload.stepData ? JSON.stringify(payload.stepData) : undefined,
      metadata: payload.stepData,
      occurredAt: typeof payload.occurredAt === "number" ? payload.occurredAt : undefined,
    });
  }
}

/** SOS start (with the first GPS fix) / end: /emergency/incidents/sync, queued if offline. */
export async function syncIncidentLifecycle(payload: any): Promise<void> {
  await incidentSyncService.syncLifecycle(payload);
}

export async function fetchIncidentHistory(firebaseUid?: string): Promise<any[]> {
  const result = await incidentSyncService.fetchUserIncidents();
  return result.incidents.map((inc) => ({
    id: inc.id,
    clientIncidentId: inc.clientIncidentId || inc.id,
    source: inc.triggerSource,
    status: inc.status.toLowerCase(),
    startedAt: inc.startedAt || inc.createdAt,
    endedAt: inc.endedAt,
    latitude: inc.latitude,
    longitude: inc.longitude,
  }));
}
