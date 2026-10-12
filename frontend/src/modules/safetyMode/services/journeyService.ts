/**
 * Journey Service — Safe Journey orchestration (phone side).
 *
 * Owns:
 *   - journey lifecycle (start / resume / end) and the backend contract
 *     (POST /journeys, /ping, /events, /escalate, /end — see
 *     docs/superpowers/specs/2026-10-09-safe-journey-design.md)
 *   - live GPS -> JourneyMonitor (pure deviation engine) -> EscalationMachine (staged)
 *   - behavior detectors (running / sudden stop / impact) as extra signals + batched upload
 *   - voice distress -> cancellable 5 s SOS countdown -> triggerSOS('VOICE')
 *   - persistence of the active journey (survives app restart) and offline queueing
 *
 * It never calls the old emergencyService and never auto-notifies contacts without the
 * staged flow: contacts get ONE SMS at start and ONE on stage-2 escalation; SOS goes through
 * the normal SOS pipeline (triggerSOS) after a cancellable countdown.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { Vibration, Platform } from 'react-native';
import { emergencyService } from '../../../services/emergencyService';
import {
  ActiveJourney,
  JourneyConfig,
  JourneyEmergencyEvent,
  JourneyMonitoring,
  JourneyPrompt,
} from '../types/journey.types';
import { locationService } from '../../location/services/locationService';
import { safeRouteService } from '../../location/services/safeRouteService';
import { keywordDetectionService } from '../../voice/services/keywordDetectionService';
import { voiceRecognitionService } from '../../voice/services/voiceRecognitionService';
import { requestMicrophonePermissions } from '../../voice/services/voicePermissions';
import { safetyForegroundBridge } from '../../voice/services/safetyForegroundBridge';
import { setVoiceJourneyActive } from '../../voice/services/journeyGate';
import { notifySosStarted, notifySosEnded, onSosEnded } from '../../voice/services/sosSignal';
import { pauseVoiceListeningForSos, resumeVoiceListeningAfterSos } from '../../voice/services/voiceListeningControl';
import { SupportedLanguage } from '../../voice/types/voiceRecognition.types';
import { BehaviorAnalysisService } from '../../behavior/services/BehaviorAnalysisService';
import type { BehaviorReport } from '../../behavior/types/behavior.types';
import { sendSilentSms } from '../../../services/sosNativeService';
import { getActiveIncidentId } from '../../../services/sosOrchestratorService';
import { getOfflineShareUrl } from '../../../services/trackingLinkService';
import { getCachedProfile } from '../../../services/profileService';
import { firebaseAuthService } from '../../../infrastructure/auth/firebaseAuthService';
import { logger } from '../../../utils/logger';
import { JourneyMonitor, LocationFix, Signal, SignalType } from '../journeyMonitor';
import { EscalationMachine, EscalationEffect, PromptResponse } from '../journeyEscalation';
import { mergeThresholds, JourneyThresholds } from '../journeyThresholds';
import { VoiceDistressGate } from '../voiceDistressGate';
import { journeyApi, flushJourneyQueue, getQueuedCount } from '../journeyApi';
import { BehaviorUploader } from '../behaviorUploader';
import { requestSosCountdown } from '../sosCountdownStore';
import { haversineM, LatLng } from '../utils/geo';

type JourneyEventListener = (journey: ActiveJourney | null) => void;

export const ACTIVE_JOURNEY_STORAGE_KEY = '@aegis_active_journey_v1';
const MAX_PERSISTED_AGE_MS = 24 * 3600 * 1000;
const TICK_MS = 5000;
/** If no SOS incident exists this long after the SOS fired, assume it ended and give the mic back. */
const SOS_MIC_BACKSTOP_MS = 30_000;
const SPEED_MPS: Record<string, number> = { walk: 1.4, bike: 6, cab: 8, transit: 6 };

interface PersistedJourney {
  journeyId: string;
  config: JourneyConfig;
  startedAt: string;
  origin: { lat: number; lng: number };
  destination: { name: string; lat: number; lng: number };
  route: LatLng[];
  plannedEtaMs: number;
  plannedDurationS: number;
  trackingUrl: string | null;
  thresholds: JourneyThresholds;
  startSmsSent: boolean;
  sosTriggered: boolean;
}

/** Maps monitor signals to the backend's allowed journey event types. */
const JOURNEY_EVENT_FOR_SIGNAL: Partial<Record<SignalType, string>> = {
  OFF_ROUTE: 'JOURNEY_OFF_ROUTE_DETECTED',
  MOVING_AWAY: 'JOURNEY_MOVING_AWAY',
  STATIONARY: 'JOURNEY_STATIONARY',
  GPS_LOST: 'JOURNEY_GPS_LOST',
  ETA_OVERDUE: 'JOURNEY_ETA_OVERDUE',
};

/** Maps monitor signals to behavior-event signal names (POST /behavior/events). */
const BEHAVIOR_SIGNAL_FOR: Partial<Record<SignalType, string>> = {
  OFF_ROUTE: 'ROUTE_DEVIATION',
  MOVING_AWAY: 'MOVING_AWAY',
  STATIONARY: 'STATIONARY',
  GPS_LOST: 'GPS_LOST',
  RUNNING: 'RUNNING',
  SUDDEN_STOP: 'SUDDEN_STOP',
  IMPACT: 'IMPACT',
  VOICE_DISTRESS: 'VOICE_DISTRESS',
};

const BEHAVIOR_TYPE_TO_SIGNAL: Record<string, string> = {
  RUNNING_DETECTED: 'RUNNING',
  SUDDEN_STOP: 'SUDDEN_STOP',
  POSSIBLE_DEVICE_DROP_OR_FALL: 'IMPACT',
  UNUSUAL_INACTIVITY: 'STATIONARY',
  DIRECTION_CHANGE_PATTERN: 'DIRECTION_CHANGE',
  UNUSUAL_MOVEMENT_PATTERN: 'UNUSUAL_MOVEMENT',
};
/** Behavior signals that feed the escalation engine (the rest are only uploaded). */
const ESCALATING_BEHAVIOR = new Set(['RUNNING', 'SUDDEN_STOP', 'IMPACT']);

function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
}

export class JourneyService {
  private static instance: JourneyService;

  private activeJourney: ActiveJourney | null = null;
  private listeners: JourneyEventListener[] = [];
  private currentUserId: string = '';

  private monitor: JourneyMonitor | null = null;
  private escalation: EscalationMachine | null = null;
  private uploader: BehaviorUploader | null = null;
  private gate = new VoiceDistressGate(10_000);
  private persisted: PersistedJourney | null = null;

  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private unsubBehavior: (() => void) | null = null;
  private seenBehaviorIds = new Set<string>();
  private lastBehaviorSignalAt: Record<string, number> = {};
  private lastFix: LocationFix | null = null;
  private sosPending = false;
  private rerouting = false;
  private ending = false;

  /** Tracks the last speech transcript evaluated to avoid duplicate evaluation */
  private lastEvaluatedText: string = '';
  private lastEvaluatedAt = 0;
  /** When the current SOS fired (0 = none). Used only as a backstop to resume voice listening. */
  private sosFiredAt = 0;

  private constructor() {
    logger.info('[JourneyService] Initialized with foreground safety & background voice monitoring.');
    this.bindNotificationActions();
    // SOS finished (cancelSOS -> notifySosEnded): allow a new voice SOS in the same journey.
    onSosEnded(() => {
      this.sosFiredAt = 0;
      if (this.activeJourney) {
        this.sosPending = false;
        this.gate.reset();
      }
    });
  }

  public static getInstance(): JourneyService {
    if (!JourneyService.instance) {
      JourneyService.instance = new JourneyService();
    }
    return JourneyService.instance;
  }

  // ─── identity ───────────────────────────────────────────────────────────────

  /** Signed-in Firebase uid. Never falls back to a fake 'anonymous' id. */
  private async resolveUserId(provided?: string): Promise<string> {
    const given = (provided ?? '').trim();
    if (given && given !== 'anonymous') return given;
    try {
      const uid = await firebaseAuthService.getCurrentUserId();
      if (uid) return uid;
    } catch (err) {
      logger.warn('[JourneyService] could not read current user id', err);
    }
    logger.error('[JourneyService] No signed-in user: journey backend calls will be rejected (401).');
    return '';
  }

  // ─── native bridge wiring ───────────────────────────────────────────────────

  private bindNotificationActions(): void {
    safetyForegroundBridge.onNotificationAction(async (action) => {
      if (action === 'TRIGGER_SOS') {
        if (this.isActive() && this.activeJourney) {
          logger.info('[JourneyService] SOS requested via notification action button.');
          this.beginSosCountdown('BUTTON', 'SOS button on the safety notification');
        }
      } else if (action === 'END_JOURNEY') {
        logger.info('[JourneyService] End journey triggered via Notification action button.');
        this.endJourney();
      }
    });

    // Emergency keyword detected by the native background SpeechRecognizer.
    safetyForegroundBridge.onEmergencyKeyword(async (data) => {
      if (!this.isActive() || !this.activeJourney) return;
      const confidence = data.confidence || 0.95;
      const transitMs = (data as any).nativeDetectedAtMs ? Date.now() - (data as any).nativeDetectedAtMs : 0;
      logger.info(`[VoiceTriggerTiming] Keyword "${data.keyword}" native->JS bridge latency: ${transitMs}ms`);

      const decision = this.gate.observe({ detected: true, confidence }, Date.now());
      if (decision !== 'trigger') {
        logger.info(`[JourneyService] Native keyword "${data.keyword}" (${Math.round(confidence * 100)}%) awaiting confirmation.`);
        // Native already released the mic on the keyword; nothing fires yet, so listen again.
        void resumeVoiceListeningAfterSos();
        return;
      }
      await this.handleVoiceDistress({
        keyword: data.keyword,
        recognizedText: data.transcript,
        confidence,
        language: (data.language as SupportedLanguage) || 'en-US',
        nativeDetectedAtMs: (data as any).nativeDetectedAtMs,
      });
    });

    // Forward transcripts received natively from the foreground service
    safetyForegroundBridge.onVoiceTranscript(async (data) => {
      if (this.isActive()) {
        await this.evaluateTranscript(
          data.transcript,
          (data.language as SupportedLanguage) || 'en-US',
          this.currentUserId
        );
      }
    });
  }

  // ─── Journey Lifecycle ──────────────────────────────────────────────────────

  private inFlightStartPromise: Promise<ActiveJourney> | null = null;

  public async startJourney(config: JourneyConfig, userId: string, language?: SupportedLanguage): Promise<ActiveJourney> {
    if (this.inFlightStartPromise) {
      logger.info('[JourneyService] startJourney already in flight; returning pending promise.');
      return this.inFlightStartPromise;
    }

    const promise = (async () => {
        if (this.activeJourney) {
          logger.warn('[JourneyService] startJourney called while a journey is active; ending the previous one.');
          this.endJourney('CANCELLED');
        }

        const dest = config.destination;
        if (typeof dest.lat !== 'number' || typeof dest.lng !== 'number') {
          throw new Error('Journey destination needs coordinates (lat/lng).');
        }

        // Voice SOS protection is a core part of a journey: verify the microphone up front and fail
        // visibly (the caller surfaces this error) instead of silently running without it.
        const mic = await requestMicrophonePermissions();
        if (!mic.granted) {
          throw new Error(
            mic.message || 'Microphone permission is required to start a Safe Journey (voice SOS protection).'
          );
        }

        this.currentUserId = await this.resolveUserId(userId);
        const journeyId = `journey_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const startedAt = new Date().toISOString();

        // Origin = current position.
        const here = await locationService.getCurrentLocation();
        if (!here) throw new Error('Current location unavailable; please check GPS permissions and try again.');
        const origin = { lat: here.coordinates.latitude, lng: here.coordinates.longitude };

        // Planned route: safeRouteService, else a straight line with a speed-based ETA.
        const { route, durationS } = await this.planRoute(origin, { lat: dest.lat, lng: dest.lng }, dest.name, config.transport);
        const plannedEtaMs = Date.now() + durationS * 1000;

        // Thresholds: defaults <- per-journey overrides, then replaced by the server's merged set.
        let thresholds = mergeThresholds(config.thresholds);

        const started = await journeyApi.start({
          id: journeyId,
          destination: { name: dest.name, lat: dest.lat, lng: dest.lng },
          origin,
          route,
          planned_eta_at: new Date(plannedEtaMs).toISOString(),
          notify_contact_ids: config.contacts.map((c) => c.id),
          thresholds: config.thresholds as Record<string, number> | undefined,
        });
        if (started?.thresholds) thresholds = mergeThresholds(thresholds, started.thresholds);

        let trackingUrl: string | null = started?.tracking?.url ?? null;
        if (!trackingUrl) {
          try {
            trackingUrl = await getOfflineShareUrl(journeyId);
          } catch {
            trackingUrl = null;
          }
        }

        this.persisted = {
          journeyId,
          config,
          startedAt,
          origin,
          destination: { name: dest.name, lat: dest.lat, lng: dest.lng },
          route,
          plannedEtaMs,
          plannedDurationS: durationS,
          trackingUrl,
          thresholds,
          startSmsSent: false,
          sosTriggered: false,
        };

        logger.info(
          `[JourneyService] Journey started | id: ${journeyId} | destination: ${dest.name} | contacts: ${config.contacts.length} | server: ${started ? 'ok' : 'offline/queued'}`
        );

        await this.activate(this.persisted, language);

        // ONE SMS to the chosen contacts at journey start.
        void this.sendStartSms();

        await this.persist();
        this.notifyListeners();
        return this.activeJourney as unknown as ActiveJourney;
    })();

    this.inFlightStartPromise = promise;
    try {
      return await promise;
    } finally {
      this.inFlightStartPromise = null;
    }
  }

  /** Called on app start: restore an interrupted journey without re-sending the start SMS/POST. */
  public async resumeIfPersisted(language?: SupportedLanguage): Promise<ActiveJourney | null> {
    if (this.activeJourney) return this.activeJourney;
    let saved: PersistedJourney | null = null;
    try {
      const raw = await AsyncStorage.getItem(ACTIVE_JOURNEY_STORAGE_KEY);
      saved = raw ? (JSON.parse(raw) as PersistedJourney) : null;
    } catch {
      saved = null;
    }
    const expired = !!saved && Date.now() - new Date(saved.startedAt).getTime() > MAX_PERSISTED_AGE_MS;
    if (!saved || expired) {
      if (expired) await AsyncStorage.removeItem(ACTIVE_JOURNEY_STORAGE_KEY).catch(() => {});
      // No journey to resume: a leftover foreground service (e.g. after a crash) must not keep the mic.
      setVoiceJourneyActive(false);
      void safetyForegroundBridge.isServiceRunning().then((running) => {
        if (running) return safetyForegroundBridge.stopSafetyService();
      }).catch(() => {});
      return null;
    }
    this.currentUserId = await this.resolveUserId();
    this.persisted = saved;
    logger.info(`[JourneyService] Resuming persisted journey ${saved.journeyId}`);
    await this.activate(saved, language);
    void flushJourneyQueue();
    this.notifyListeners();
    return this.activeJourney;
  }

  /** Builds runtime state (monitor, machine, timers, GPS, voice) from persisted data. */
  private async activate(p: PersistedJourney, language?: SupportedLanguage): Promise<void> {
    const now = Date.now();
    this.monitor = new JourneyMonitor({
      route: p.route,
      destination: p.destination,
      plannedEtaMs: p.plannedEtaMs,
      plannedDurationS: p.plannedDurationS,
      thresholds: p.thresholds,
      startedAtMs: now,
    });
    this.escalation = new EscalationMachine(p.thresholds);
    this.uploader = new BehaviorUploader(p.journeyId);
    this.uploader.start();
    this.gate.reset();
    this.seenBehaviorIds.clear();
    this.lastBehaviorSignalAt = {};
    this.lastFix = null;
    this.sosPending = false;
    this.rerouting = false;
    this.ending = false;
    this.lastEvaluatedText = '';

    this.activeJourney = {
      journeyId: p.journeyId,
      config: p.config,
      startedAt: p.startedAt,
      state: p.sosTriggered ? 'EMERGENCY' : 'ACTIVE',
      locationHistory: [],
      emergencyEvents: [],
    };
    this.refreshMonitoring(now);

    const activeLang = language || voiceRecognitionService.getCurrentLanguage() || 'en-US';

    // Voice + foreground service. The mic gate opens ONLY for the lifetime of the journey.
    this.sosFiredAt = 0;
    voiceRecognitionService.resetForNewJourney?.();
    await voiceRecognitionService.stopListening().catch(() => {});
    const mic = await requestMicrophonePermissions().catch(() => ({ granted: false }));
    if (mic.granted) {
      setVoiceJourneyActive(true);
      try {
        await safetyForegroundBridge.startSafetyService(
          'WomenSafty Safety Mode Active',
          `Journey to ${p.destination.name} · Voice SOS & GPS active`,
          activeLang
        );
      } catch (fgErr) {
        logger.warn('[JourneyService] Failed to start foreground service:', fgErr);
      }
      try {
        await voiceRecognitionService.startListening(activeLang, true);
        void journeyApi.event(p.journeyId, {
          type: 'VOICE_RECOGNITION_STARTED',
          severity: 'INFO',
          data: { language: activeLang, continuous: true },
        });
      } catch (voiceErr) {
        logger.warn('[JourneyService] Voice recognition start skipped/failed on journey start:', voiceErr);
        void journeyApi.event(p.journeyId, {
          type: 'VOICE_RECOGNITION_FAILED',
          severity: 'MEDIUM',
          data: { error: String(voiceErr), language: activeLang },
        });
      }
    } else {
      // Resumed journey whose mic permission was revoked: keep GPS protection, no mic, no service.
      logger.warn('[JourneyService] Microphone permission missing: voice SOS disabled for this journey.');
    }

    // Behavior detectors (running / sudden stop / impact) as additional signals.
    try {
      await BehaviorAnalysisService.startMonitoring({
        destinationLat: p.destination.lat,
        destinationLng: p.destination.lng,
      });
      this.unsubBehavior?.();
      this.unsubBehavior = BehaviorAnalysisService.subscribe((report) => this.onBehaviorReport(report));
    } catch (err) {
      logger.warn('[JourneyService] Behavior monitoring unavailable:', err);
    }

    // Live GPS
    await locationService.startLocationTracking((locationData) => {
      this.onLocation(
        locationData.coordinates.latitude,
        locationData.coordinates.longitude,
        locationData.coordinates.accuracy ?? undefined,
        locationData.timestamp
      );
    });

    this.tickTimer = setInterval(() => this.onTick(), TICK_MS);
    this.pingTimer = setInterval(() => void this.sendPing(), p.thresholds.ping_interval_s * 1000);
  }

  public endJourney(status: 'ARRIVED' | 'CANCELLED' = 'CANCELLED'): void {
    if (!this.activeJourney || this.ending) return;
    this.ending = true;
    try {
      const { journeyId } = this.activeJourney;
      const wasSos = this.persisted?.sosTriggered === true;
      const last = this.lastFix;
      const uploader = this.uploader;

      this.activeJourney.state = 'ENDED';
      // Close the mic gate FIRST so nothing can re-open the microphone while we tear down.
      setVoiceJourneyActive(false);
      this.sosFiredAt = 0;
      this.sosPending = false;
      locationService.stopLocationTracking();
      this.clearTimers();
      this.unsubBehavior?.();
      this.unsubBehavior = null;
      BehaviorAnalysisService.stopMonitoring();
      this.lastEvaluatedText = '';

      voiceRecognitionService.shutdownForJourneyEnd().catch((err) => {
        logger.warn('[JourneyService] Error stopping voice recognition on end journey:', err);
      });
      safetyForegroundBridge.stopSafetyService().catch((err) => {
        logger.warn('[JourneyService] Error stopping foreground service on end journey:', err);
      });

      const finalStatus: 'ARRIVED' | 'CANCELLED' | 'SOS' = wasSos ? 'SOS' : status;
      const incidentId = wasSos ? getActiveIncidentId() ?? undefined : undefined;
      void (async () => {
        try {
          await uploader?.stop();
          await journeyApi.end(journeyId, {
            status: finalStatus,
            lat: last?.lat,
            lng: last?.lng,
            incident_id: incidentId,
          });
        } catch (err) {
          logger.warn('[JourneyService] end-of-journey upload failed (queued where possible)', err);
        }
      })();
      AsyncStorage.removeItem(ACTIVE_JOURNEY_STORAGE_KEY).catch(() => {});

      logger.info(`[JourneyService] Journey ended | id: ${journeyId} | status: ${finalStatus}`);

      this.notifyListeners();
      this.activeJourney = null;
      this.monitor = null;
      this.escalation = null;
      this.uploader = null;
      this.persisted = null;
      this.notifyListeners();
    } finally {
      this.ending = false;
    }
  }

  public isActive(): boolean {
    return this.activeJourney?.state === 'ACTIVE' || this.activeJourney?.state === 'EMERGENCY';
  }

  public getActiveJourney(): ActiveJourney | null {
    return this.activeJourney;
  }

  // ─── Route planning ─────────────────────────────────────────────────────────

  private async planRoute(
    origin: { lat: number; lng: number },
    dest: { lat: number; lng: number },
    name: string,
    transport: string
  ): Promise<{ route: LatLng[]; durationS: number }> {
    try {
      const res = await safeRouteService.fetchSafeRoutes({
        origin: { latitude: origin.lat, longitude: origin.lng },
        destination: { latitude: dest.lat, longitude: dest.lng },
        destinationName: name,
        maxRoutes: 1,
      });
      const best = res?.routes?.[0];
      if (best && best.points.length >= 2) {
        return { route: best.points as LatLng[], durationS: Math.max(60, best.durationS) };
      }
    } catch (err) {
      logger.warn('[JourneyService] safe route unavailable, using straight line', err);
    }
    const straight = haversineM(origin.lat, origin.lng, dest.lat, dest.lng) * 1.3;
    const speed = SPEED_MPS[transport] ?? 6;
    return {
      route: [
        [origin.lat, origin.lng],
        [dest.lat, dest.lng],
      ],
      durationS: Math.max(120, Math.round(straight / speed)),
    };
  }

  // ─── Live location / ticks / pings ─────────────────────────────────────────

  /** Exposed for tests and for screens that own a GPS watcher. */
  public onLocation(lat: number, lng: number, accuracy: number | undefined, timestampIso?: string): void {
    if (!this.activeJourney || !this.monitor) return;
    const ts = timestampIso ? new Date(timestampIso).getTime() || Date.now() : Date.now();
    const prev = this.lastFix;
    const speed = prev && ts > prev.ts ? (haversineM(prev.lat, prev.lng, lat, lng) / (ts - prev.ts)) * 1000 : undefined;
    const fix: LocationFix = { lat, lng, accuracy, speed, ts };
    this.lastFix = fix;

    this.activeJourney.locationHistory.push({ latitude: lat, longitude: lng, timestamp: new Date(ts).toISOString() });
    if (this.activeJourney.locationHistory.length > 500) this.activeJourney.locationHistory.shift();

    BehaviorAnalysisService.ingestLocation({
      latitude: lat,
      longitude: lng,
      speedMps: speed ?? 0,
      accuracyMeters: accuracy ?? 10,
      timestampMs: ts,
    });

    this.handleSignals(this.monitor.ingestFix(fix), ts);
    this.refreshMonitoring(ts);
    this.notifyListeners();
  }

  private onTick(): void {
    if (!this.activeJourney || !this.monitor || !this.escalation) return;
    const now = Date.now();
    if (this.sosFiredAt && now - this.sosFiredAt > SOS_MIC_BACKSTOP_MS && !getActiveIncidentId()) {
      logger.info('[JourneyService] No active SOS incident after fire: returning microphone to voice listening.');
      this.sosFiredAt = 0;
      notifySosEnded();
      void resumeVoiceListeningAfterSos();
    }
    this.handleSignals(this.monitor.tick(now), now);
    this.applyEffects(this.escalation.tick(now), now);
    this.refreshMonitoring(now);
    this.notifyListeners();
  }

  private async sendPing(): Promise<void> {
    if (!this.activeJourney || !this.lastFix) return;
    const f = this.lastFix;
    await journeyApi.ping(this.activeJourney.journeyId, {
      lat: f.lat,
      lng: f.lng,
      accuracy: f.accuracy ?? undefined,
      speed: f.speed ?? undefined,
      ts: new Date(f.ts).toISOString(),
    });
    // Replays anything queued while offline (start, events, escalations).
    void flushJourneyQueue();
  }

  // ─── Signals & escalation ──────────────────────────────────────────────────

  private handleSignals(signals: Signal[], now: number): void {
    if (!this.activeJourney || !this.escalation) return;
    for (const sig of signals) {
      if (sig.type === 'ARRIVED') {
        logger.info('[JourneyService] Arrived at destination.');
        this.endJourney('ARRIVED');
        return;
      }
      if (sig.type === 'REROUTE_NEEDED') {
        void this.reroute(now);
        continue;
      }
      this.recordSignal(sig);
      if (this.sosPending) continue;
      this.applyEffects(this.escalation.onSignal(sig, now), now);
    }
  }

  private recordSignal(sig: Signal): void {
    const id = this.activeJourney?.journeyId;
    if (!id) return;
    const evt = JOURNEY_EVENT_FOR_SIGNAL[sig.type];
    if (evt) {
      void journeyApi.event(id, {
        type: evt,
        severity: sig.type === 'GPS_LOST' ? 'LOW' : 'MEDIUM',
        data: sig.data,
        occurred_at: new Date(sig.ts).toISOString(),
      });
    }
    const behaviorSignal = BEHAVIOR_SIGNAL_FOR[sig.type];
    if (behaviorSignal) {
      this.uploader?.add({
        signal: behaviorSignal,
        severity: STRONG_LIKE.has(sig.type) ? 'MEDIUM' : 'LOW',
        data: sig.data,
        occurred_at: new Date(sig.ts).toISOString(),
      });
    }
  }

  private applyEffects(effects: EscalationEffect[], now: number): void {
    const j = this.activeJourney;
    if (!j) return;
    for (const e of effects) {
      switch (e.type) {
        case 'SHOW_PROMPT':
          Vibration.vibrate([0, 500, 300, 500]);
          void journeyApi.event(j.journeyId, {
            type: 'JOURNEY_CHECKIN_PROMPTED',
            severity: e.stage === 2 ? 'HIGH' : 'MEDIUM',
            data: { stage: e.stage, reason: e.reason },
          });
          break;
        case 'HIDE_PROMPT':
          break;
        case 'ESCALATE_STAGE2':
          void this.escalateStage2(e.reason);
          break;
        case 'SNOOZE':
          this.monitor?.snooze(now + e.ms);
          void journeyApi.event(j.journeyId, { type: 'JOURNEY_SNOOZED', data: { minutes: Math.round(e.ms / 60000) } });
          break;
        case 'RESPONSE_LOGGED':
          if (e.response === 'FINE') {
            void journeyApi.event(j.journeyId, { type: 'JOURNEY_CHECKIN_OK', severity: 'INFO' });
          }
          break;
        case 'START_SOS_COUNTDOWN':
          this.beginSosCountdown('JOURNEY', e.reason, e.countdownS);
          break;
      }
    }
  }

  /** The user's answer to the "Are you OK?" modal. */
  public respondToPrompt(response: PromptResponse): void {
    if (!this.escalation) return;
    const now = Date.now();
    this.applyEffects(this.escalation.respond(response, now), now);
    this.refreshMonitoring(now);
    this.notifyListeners();
  }

  /** Stage 2: backend push to the circle + one device SMS with the tracking link. */
  private async escalateStage2(reason: string): Promise<void> {
    const j = this.activeJourney;
    if (!j) return;
    const f = this.lastFix;
    await journeyApi.escalate(j.journeyId, { stage: 2, reason, lat: f?.lat, lng: f?.lng });
    const name = getCachedProfile()?.full_name?.trim() || 'Your contact';
    const url = this.persisted?.trackingUrl;
    await this.smsContacts(`${name} may need help: ${reason}.${url ? ` Track: ${url}` : ''}`);
  }

  /** Cancellable countdown, then the normal SOS pipeline (triggerSOS(source)). */
  private beginSosCountdown(source: 'VOICE' | 'JOURNEY' | 'BUTTON', reason: string, durationSecs = 5): void {
    const j = this.activeJourney;
    if (!j || this.sosPending) return;
    this.sosPending = true;
    void journeyApi.event(j.journeyId, {
      type: 'SOS_COUNTDOWN_STARTED',
      severity: 'HIGH',
      data: { source, reason, duration_s: durationSecs },
    });
    const shown = requestSosCountdown({
      source,
      durationSecs,
      reason,
      onFire: () => this.onSosFired(source, reason),
      onCancel: () => {
        this.sosPending = false;
        this.escalation?.reset();
        this.gate.reset();
        logger.info('[JourneyService] SOS countdown cancelled by user.');
        // The mic was released when the trigger word fired; no SOS will run, so take it back.
        void resumeVoiceListeningAfterSos();
        if (this.activeJourney) {
          void journeyApi.event(this.activeJourney.journeyId, {
            type: 'SOS_COUNTDOWN_CANCELLED',
            severity: 'INFO',
            data: { source, reason, via: 'sos_countdown_cancel' },
          });
          void journeyApi.event(this.activeJourney.journeyId, { type: 'JOURNEY_CHECKIN_OK', data: { via: 'sos_countdown_cancel' } });
        }
      },
    });
    if (!shown) this.sosPending = false;
  }

  private onSosFired(source: string, reason: string): void {
    const j = this.activeJourney;
    if (!j) return;
    j.state = 'EMERGENCY';
    // SOS owns the microphone now (video recorder). Release the voice listener.
    this.sosFiredAt = Date.now();
    notifySosStarted();
    void pauseVoiceListeningForSos();
    if (this.persisted) {
      this.persisted.sosTriggered = true;
      void this.persist();
    }
    const f = this.lastFix;
    const event: JourneyEmergencyEvent = {
      emergencyId: `sos-${j.journeyId}`,
      journeyId: j.journeyId,
      detectedKeyword: reason,
      recognizedText: reason,
      confidence: 1,
      language: 'en-US',
      timestamp: new Date().toISOString(),
      location: { latitude: f?.lat ?? 0, longitude: f?.lng ?? 0 },
    };
    j.emergencyEvents.push(event);
    void journeyApi.escalate(j.journeyId, { stage: 3, reason: `${source}: ${reason}`, lat: f?.lat, lng: f?.lng });
    this.notifyListeners();
  }

  // ─── Reroute ───────────────────────────────────────────────────────────────

  private async reroute(now: number): Promise<void> {
    const j = this.activeJourney;
    const p = this.persisted;
    const f = this.lastFix;
    if (!j || !p || !f || !this.monitor || this.rerouting) return;
    this.rerouting = true;
    try {
      const res = await safeRouteService.fetchSafeRoutes({
        origin: { latitude: f.lat, longitude: f.lng },
        destination: { latitude: p.destination.lat, longitude: p.destination.lng },
        destinationName: p.destination.name,
        maxRoutes: 1,
      });
      const best = res?.routes?.[0];
      if (!best || best.points.length < 2) {
        // Could not re-plan: fall back to alarming so the user is still protected.
        if (this.monitor) this.handleSignals(this.monitor.forceOffRoute(now), now);
        return;
      }
      const etaMs = Date.now() + best.durationS * 1000;
      this.monitor.setRoute(best.points as LatLng[], Math.max(etaMs, p.plannedEtaMs));
      p.route = best.points as LatLng[];
      p.plannedEtaMs = this.monitor.getPlannedEtaMs();
      void this.persist();
      void journeyApi.event(j.journeyId, {
        type: 'JOURNEY_REROUTED',
        severity: 'INFO',
        data: { points: best.points.length, duration_s: best.durationS },
      });
      this.refreshMonitoring(now);
      this.notifyListeners();
    } catch (err) {
      logger.warn('[JourneyService] reroute failed', err);
      if (this.monitor) this.handleSignals(this.monitor.forceOffRoute(now), now);
    } finally {
      this.rerouting = false;
    }
  }

  // ─── Behavior module integration ───────────────────────────────────────────

  private onBehaviorReport(report: BehaviorReport): void {
    if (!this.activeJourney || !this.escalation) return;
    const now = Date.now();
    for (const evt of report.activeEvents ?? []) {
      if (this.seenBehaviorIds.has(evt.id)) continue;
      this.seenBehaviorIds.add(evt.id);
      const signal = BEHAVIOR_TYPE_TO_SIGNAL[evt.type] ?? evt.type;
      // Per-signal 60 s cooldown so a sustained pattern is one event, not hundreds.
      if (now - (this.lastBehaviorSignalAt[signal] ?? 0) < 60_000) continue;
      this.lastBehaviorSignalAt[signal] = now;

      this.uploader?.add({
        signal,
        score: Math.round(evt.confidence * 100) / 100,
        severity: evt.severity === 'high' ? 'HIGH' : evt.severity === 'medium' ? 'MEDIUM' : 'LOW',
        data: { description: evt.description, risk_delta: evt.riskScoreDelta },
        occurred_at: new Date(evt.timestampMs || now).toISOString(),
      });
      if (ESCALATING_BEHAVIOR.has(signal) && !this.sosPending) {
        this.applyEffects(this.escalation.onSignal({ type: signal as SignalType, ts: now, data: { description: evt.description } }, now), now);
      }
    }
  }

  // ─── Voice Transcript Evaluation ───────────────────────────────────────────

  public async evaluateTranscript(
    transcript: string,
    language: SupportedLanguage,
    userId: string,
    threshold: number = 0.6
  ): Promise<void> {
    if (!this.isActive() || this.sosPending) return;
    if (!transcript || transcript.trim().length === 0) return;
    const now = Date.now();
    // Identical text within 2 s is the same utterance re-delivered (partial -> final).
    if (transcript === this.lastEvaluatedText && now - this.lastEvaluatedAt < 2000) return;
    this.lastEvaluatedText = transcript;
    this.lastEvaluatedAt = now;

    const result = keywordDetectionService.detectKeywords(transcript, language, threshold);
    const decision = this.gate.observe(result, now);
    if (decision === 'pending') {
      logger.info(`[JourneyService] Weak distress match "${result.keyword}" (${Math.round(result.confidence * 100)}%); waiting for confirmation.`);
      return;
    }
    if (decision !== 'trigger' || !result.keyword) return;

    if (userId && userId !== 'anonymous') this.currentUserId = userId;
    await this.handleVoiceDistress({
      keyword: result.keyword,
      recognizedText: transcript,
      confidence: result.confidence,
      language: (result.language as SupportedLanguage) || language,
    });
  }

  private async handleVoiceDistress(opts: {
    keyword: string;
    recognizedText: string;
    confidence: number;
    language: SupportedLanguage;
    nativeDetectedAtMs?: number;
  }): Promise<void> {
    const j = this.activeJourney;
    if (!j || this.sosPending) return;
    // Trigger word detected: stop listening and release the microphone right away.
    void pauseVoiceListeningForSos();
    const latencyMs = opts.nativeDetectedAtMs ? Date.now() - opts.nativeDetectedAtMs : 0;
    logger.warn(`[VoiceTriggerTiming] Voice SOS distress activated: "${opts.keyword}" (${Math.round(opts.confidence * 100)}%) in ${latencyMs}ms total latency.`);
    const f = this.lastFix;

    // Immediately notify emergencyService so EmergencyContext is updated
    void emergencyService.triggerEmergency('VOICE', {
      detectedKeyword: opts.keyword,
      recognizedText: opts.recognizedText,
      confidence: opts.confidence,
      language: opts.language,
      location: f ? { latitude: f.lat, longitude: f.lng, address: 'Live Journey Fix' } : undefined,
      journeyId: j.journeyId,
    }).catch((err) => {
      logger.warn('[JourneyService] emergencyService notification note:', err);
    });

    void journeyApi.event(j.journeyId, {
      type: 'JOURNEY_VOICE_DISTRESS',
      severity: 'HIGH',
      data: { keyword: opts.keyword, confidence: opts.confidence, language: opts.language, lat: f?.lat, lng: f?.lng, latencyMs },
    });
    void journeyApi.event(j.journeyId, {
      type: 'VOICE_KEYWORD_DETECTED',
      severity: 'HIGH',
      data: { keyword: opts.keyword, confidence: opts.confidence, language: opts.language, lat: f?.lat, lng: f?.lng, latencyMs },
    });
    this.uploader?.add({
      signal: 'VOICE_DISTRESS',
      score: opts.confidence,
      severity: 'HIGH',
      data: { keyword: opts.keyword, language: opts.language },
    });
    this.beginSosCountdown('VOICE', `Voice distress: "${opts.keyword}"`, this.monitor?.getThresholds().sos_countdown_s ?? 5);
  }

  // ─── SMS ────────────────────────────────────────────────────────────────────

  private contactPhones(): string[] {
    return (this.persisted?.config.contacts ?? [])
      .map((c) => (c.phone ?? '').replace(/\s+/g, ''))
      .filter(Boolean);
  }

  private async smsContacts(message: string): Promise<boolean> {
    const phones = this.contactPhones();
    if (phones.length === 0) return false;
    try {
      return await sendSilentSms(phones, message);
    } catch (err) {
      logger.warn('[JourneyService] SMS failed', err);
      return false;
    }
  }

  private async sendStartSms(): Promise<void> {
    const p = this.persisted;
    if (!p || p.startSmsSent) return;
    const name = getCachedProfile()?.full_name?.trim() || 'Your contact';
    const msg =
      `${name} started a journey to ${p.destination.name}, ETA ${formatClock(p.plannedEtaMs)}.` +
      (p.trackingUrl ? ` Track: ${p.trackingUrl}` : '');
    const ok = await this.smsContacts(msg);
    p.startSmsSent = ok || this.contactPhones().length === 0;
    await this.persist();
  }

  // ─── Persistence / UI state ────────────────────────────────────────────────

  private async persist(): Promise<void> {
    if (!this.persisted) return;
    try {
      await AsyncStorage.setItem(ACTIVE_JOURNEY_STORAGE_KEY, JSON.stringify(this.persisted));
    } catch (err) {
      logger.warn('[JourneyService] could not persist active journey', err);
    }
  }

  private refreshMonitoring(now: number): void {
    const j = this.activeJourney;
    const p = this.persisted;
    if (!j || !p || !this.monitor || !this.escalation) return;
    const st = this.monitor.getStatus(now);
    const deadline = this.escalation.getPromptDeadline();
    const prompt: JourneyPrompt | null =
      deadline !== null && (this.escalation.stage === 1 || this.escalation.stage === 2)
        ? { stage: this.escalation.stage, deadlineMs: deadline, reason: '' }
        : null;
    const f = this.lastFix;
    const m: JourneyMonitoring = {
      destination: p.destination,
      route: this.monitor.getRoute(),
      plannedEtaMs: this.monitor.getPlannedEtaMs(),
      trackingUrl: p.trackingUrl,
      thresholds: { ...this.monitor.getThresholds() } as unknown as Record<string, number>,
      routeState: st.state,
      distanceToDestinationM: st.distanceToDestinationM,
      distanceToRouteM: st.distanceToRouteM,
      gpsLost: st.gpsLost,
      snoozedUntil: st.snoozedUntil,
      stage: this.escalation.stage,
      prompt,
      lastFix: f ? { lat: f.lat, lng: f.lng, accuracy: f.accuracy ?? null, ts: f.ts } : null,
      queuedCalls: j.monitoring?.queuedCalls ?? 0,
    };
    j.monitoring = m;
    const countPromise = getQueuedCount();
    if (countPromise && typeof countPromise.then === 'function') {
      void countPromise.then((n) => {
        if (this.activeJourney?.monitoring) this.activeJourney.monitoring.queuedCalls = n;
      });
    }
  }

  private clearTimers(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.tickTimer = null;
    this.pingTimer = null;
  }

  // ─── Observers ─────────────────────────────────────────────────────────────

  public onJourneyChange(listener: JourneyEventListener): () => void {
    this.listeners.push(listener);
    listener(this.activeJourney);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  private notifyListeners(): void {
    this.listeners.forEach((l) => l(this.activeJourney));
  }
}

const STRONG_LIKE = new Set<SignalType>(['OFF_ROUTE', 'MOVING_AWAY', 'STATIONARY', 'ETA_OVERDUE', 'IMPACT']);

export const journeyService = JourneyService.getInstance();
