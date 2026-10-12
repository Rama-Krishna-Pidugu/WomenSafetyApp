const mockStore: Record<string, string> = {};
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async (k: string) => (k in mockStore ? mockStore[k] : null)),
    setItem: jest.fn(async (k: string, v: string) => {
      mockStore[k] = v;
    }),
    removeItem: jest.fn(async (k: string) => {
      delete mockStore[k];
    }),
  },
}));

jest.mock('../journeyApi', () => ({
  journeyApi: {
    start: jest.fn(),
    ping: jest.fn().mockResolvedValue({ status: 'ACTIVE' }),
    event: jest.fn().mockResolvedValue(true),
    escalate: jest.fn().mockResolvedValue(true),
    end: jest.fn().mockResolvedValue(true),
    behavior: jest.fn().mockResolvedValue(true),
  },
  flushJourneyQueue: jest.fn().mockResolvedValue(0),
  getQueuedCount: jest.fn().mockResolvedValue(0),
  newClientEventId: () => 'cid',
}));
jest.mock('../../location/services/locationService', () => ({
  locationService: {
    getCurrentLocation: jest.fn(),
    startLocationTracking: jest.fn().mockResolvedValue(undefined),
    stopLocationTracking: jest.fn(),
  },
}));
jest.mock('../../location/services/safeRouteService', () => ({
  safeRouteService: { fetchSafeRoutes: jest.fn() },
}));
jest.mock('../../voice/services/voiceRecognitionService', () => ({
  voiceRecognitionService: {
    getCurrentLanguage: () => 'en-US',
    stopListening: jest.fn().mockResolvedValue(undefined),
    startListening: jest.fn().mockResolvedValue(undefined),
    shutdownForJourneyEnd: jest.fn().mockResolvedValue(undefined),
    resetForNewJourney: jest.fn(),
    pauseForSos: jest.fn().mockResolvedValue(undefined),
    resumeAfterSos: jest.fn().mockResolvedValue(true),
  },
}));
jest.mock('../../voice/services/voicePermissions', () => ({
  requestMicrophonePermissions: jest.fn().mockResolvedValue({ granted: true }),
}));
jest.mock('../../voice/services/safetyForegroundBridge', () => ({
  safetyForegroundBridge: {
    onNotificationAction: jest.fn(),
    onEmergencyKeyword: jest.fn(),
    onVoiceTranscript: jest.fn(),
    onRecognitionStateChange: jest.fn(() => jest.fn()),
    startSafetyService: jest.fn().mockResolvedValue(undefined),
    stopSafetyService: jest.fn().mockResolvedValue(undefined),
    isServiceRunning: jest.fn().mockResolvedValue(false),
  },
}));
jest.mock('../../behavior/services/BehaviorAnalysisService', () => ({
  BehaviorAnalysisService: {
    startMonitoring: jest.fn().mockResolvedValue(undefined),
    stopMonitoring: jest.fn(),
    ingestLocation: jest.fn(),
    subscribe: jest.fn(() => jest.fn()),
  },
}));
jest.mock('../../../services/sosNativeService', () => ({ sendSilentSms: jest.fn().mockResolvedValue(true) }));
jest.mock('../../../services/sosOrchestratorService', () => ({
  getActiveIncidentId: jest.fn(() => null),
  triggerSOS: jest.fn().mockResolvedValue('inc-1'),
}));
jest.mock('../../../services/trackingLinkService', () => ({
  getOfflineShareUrl: jest.fn(async (id: string) => `https://offline.example/track.html?sessionId=${id}`),
}));
jest.mock('../../../services/profileService', () => ({
  getCachedProfile: jest.fn(() => ({ full_name: 'Priya' })),
}));
jest.mock('../../../infrastructure/auth/firebaseAuthService', () => ({
  firebaseAuthService: { getCurrentUserId: jest.fn().mockResolvedValue('uid-1') },
}));
jest.mock('react-native', () => ({
  Vibration: { vibrate: jest.fn() },
  Platform: { OS: 'android' },
}));

import { journeyService, ACTIVE_JOURNEY_STORAGE_KEY } from './journeyService';
import { journeyApi } from '../journeyApi';
import { locationService } from '../../location/services/locationService';
import { safeRouteService } from '../../location/services/safeRouteService';
import { sendSilentSms } from '../../../services/sosNativeService';
import { triggerSOS } from '../../../services/sosOrchestratorService';
import { getSosCountdownState, fireSosCountdown, cancelSosCountdown, __resetSosCountdownStore } from '../sosCountdownStore';
import type { JourneyConfig } from '../types/journey.types';
import { voiceRecognitionService } from '../../voice/services/voiceRecognitionService';
import { requestMicrophonePermissions } from '../../voice/services/voicePermissions';
import { safetyForegroundBridge } from '../../voice/services/safetyForegroundBridge';
import { isVoiceJourneyActive } from '../../voice/services/journeyGate';
import { notifySosEnded, __resetSosSignal } from '../../voice/services/sosSignal';

const api = journeyApi as jest.Mocked<typeof journeyApi>;
const T0 = 1_700_000_000_000;

const config: JourneyConfig = {
  destination: { name: 'Home', address: '100 Ft Road', lat: 12.9, lng: 77.7 },
  transport: 'cab',
  contacts: [
    { id: 'c1', name: 'Amma', relation: 'MOTHER', phone: '+91 99999 11111' },
    { id: 'c2', name: 'Dad', relation: 'FATHER', phone: '+919999922222' },
  ],
};

const ROUTE = [
  [12.9, 77.6],
  [12.9, 77.7],
];

function setup() {
  (locationService.getCurrentLocation as jest.Mock).mockResolvedValue({
    coordinates: { latitude: 12.9, longitude: 77.6, accuracy: 8 },
    timestamp: new Date(T0).toISOString(),
  });
  (safeRouteService.fetchSafeRoutes as jest.Mock).mockResolvedValue({
    routes: [{ id: 'r1', points: ROUTE, durationS: 3600 }],
    source: 'osrm',
  });
  api.start.mockResolvedValue({
    id: 'srv',
    status: 'ACTIVE',
    thresholds: { corridor_m: 150, off_route_hold_s: 45, prompt_timeout_s: 45 },
    tracking: { code: 'abc123', url: 'https://x.example/t/abc123' },
  });
}

const iso = (offsetSec = 0) => new Date(Date.now() + offsetSec * 1000).toISOString();

beforeEach(() => {
  jest.useFakeTimers({ now: T0 });
  Object.keys(mockStore).forEach((k) => delete mockStore[k]);
  jest.clearAllMocks();
  __resetSosCountdownStore();
  setup();
});

afterEach(() => {
  journeyService.endJourney();
  jest.useRealTimers();
});

describe('JourneyService start', () => {
  it('posts the contract body, merges server thresholds, sends exactly one start SMS, persists', async () => {
    const j = await journeyService.startJourney(config, 'uid-1');
    expect(j.journeyId).toMatch(/^journey_/);

    const body = api.start.mock.calls[0][0];
    expect(body).toMatchObject({
      destination: { name: 'Home', lat: 12.9, lng: 77.7 },
      origin: { lat: 12.9, lng: 77.6 },
      route: ROUTE,
      notify_contact_ids: ['c1', 'c2'],
    });
    expect(new Date(body.planned_eta_at).getTime()).toBe(T0 + 3600_000);

    expect(sendSilentSms).toHaveBeenCalledTimes(1);
    const [phones, msg] = (sendSilentSms as jest.Mock).mock.calls[0];
    expect(phones).toEqual(['+9199999 11111'.replace(' ', ''), '+919999922222'].map((p) => p.replace(/\s+/g, '')));
    expect(msg).toContain('Priya started a journey to Home');
    expect(msg).toContain('ETA');
    expect(msg).toContain('Track: https://x.example/t/abc123');

    // server thresholds win
    expect(j.monitoring?.thresholds.corridor_m).toBe(150);
    expect(j.monitoring?.trackingUrl).toBe('https://x.example/t/abc123');

    expect(mockStore[ACTIVE_JOURNEY_STORAGE_KEY]).toBeTruthy();
    expect(locationService.startLocationTracking).toHaveBeenCalled();
  });

  it('refuses a destination without coordinates', async () => {
    await expect(
      journeyService.startJourney({ ...config, destination: { name: 'X', address: 'y' } }, 'uid-1')
    ).rejects.toThrow(/coordinates/);
  });

  it('falls back to a straight-line route + offline tracking url when offline', async () => {
    (safeRouteService.fetchSafeRoutes as jest.Mock).mockResolvedValue(null);
    api.start.mockResolvedValue(null);
    const j = await journeyService.startJourney(config, 'uid-1');
    expect(j.monitoring?.route).toHaveLength(2);
    expect(j.monitoring?.trackingUrl).toContain('offline.example');
    expect(api.start.mock.calls[0][0].route).toHaveLength(2);
  });
});

describe('voice distress -> SOS', () => {
  it('exact phrase -> 5 s SOS countdown -> triggerSOS("VOICE"), logged as JOURNEY_VOICE_DISTRESS', async () => {
    await journeyService.startJourney(config, 'uid-1');
    await journeyService.evaluateTranscript('help me', 'en-US', 'uid-1');

    const s = getSosCountdownState();
    expect(s.visible).toBe(true);
    expect(s.source).toBe('VOICE');
    expect(s.durationSecs).toBe(5);
    expect(api.event).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ type: 'JOURNEY_VOICE_DISTRESS' }));
    expect(triggerSOS).not.toHaveBeenCalled(); // nothing fires before the countdown ends

    await fireSosCountdown();
    expect(triggerSOS).toHaveBeenCalledWith('VOICE');
    expect(api.escalate).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ stage: 3 }));
    expect(journeyService.getActiveJourney()?.state).toBe('EMERGENCY');
  });

  it('cancelling the countdown does not trigger SOS and allows a later attempt', async () => {
    await journeyService.startJourney(config, 'uid-1');
    await journeyService.evaluateTranscript('help', 'en-US', 'uid-1');
    cancelSosCountdown();
    expect(triggerSOS).not.toHaveBeenCalled();
    jest.advanceTimersByTime(3000);
    await journeyService.evaluateTranscript('save me please', 'en-US', 'uid-1');
    expect(getSosCountdownState().visible).toBe(true);
  });

  it('weak match needs a second confirmation within 10 s', async () => {
    await journeyService.startJourney(config, 'uid-1');
    await journeyService.evaluateTranscript('so helpful', 'en-US', 'uid-1');
    expect(getSosCountdownState().visible).toBe(false);
    jest.advanceTimersByTime(4000);
    await journeyService.evaluateTranscript('very helpful', 'en-US', 'uid-1');
    expect(getSosCountdownState().visible).toBe(true);
  });

  it('weak match followed by another after 10 s only re-arms', async () => {
    await journeyService.startJourney(config, 'uid-1');
    await journeyService.evaluateTranscript('so helpful', 'en-US', 'uid-1');
    jest.advanceTimersByTime(11_000);
    await journeyService.evaluateTranscript('very helpful', 'en-US', 'uid-1');
    expect(getSosCountdownState().visible).toBe(false);
  });

  it('never uses a fake anonymous user id for SOS and ignores unrelated speech', async () => {
    await journeyService.startJourney(config, 'anonymous');
    await journeyService.evaluateTranscript('what a nice day', 'en-US', 'anonymous');
    expect(getSosCountdownState().visible).toBe(false);
  });
});

describe('staged escalation from GPS', () => {
  async function driveOffRoute() {
    await journeyService.startJourney(config, 'uid-1');
    journeyService.onLocation(12.902, 77.65, 10, iso());
    jest.advanceTimersByTime(46_000);
    journeyService.onLocation(12.902, 77.65, 10, iso());
  }

  it('off-route -> stage 1 prompt (event logged), then stage 2 escalate + SMS with link, then SOS countdown', async () => {
    await driveOffRoute();
    const j = journeyService.getActiveJourney()!;
    expect(j.monitoring?.prompt?.stage).toBe(1);
    expect(api.event).toHaveBeenCalledWith(j.journeyId, expect.objectContaining({ type: 'JOURNEY_OFF_ROUTE_DETECTED' }));
    expect(api.event).toHaveBeenCalledWith(j.journeyId, expect.objectContaining({ type: 'JOURNEY_CHECKIN_PROMPTED' }));

    (sendSilentSms as jest.Mock).mockClear();
    jest.advanceTimersByTime(50_000);
    expect(api.escalate).toHaveBeenCalledWith(j.journeyId, expect.objectContaining({ stage: 2 }));
    await Promise.resolve();
    await Promise.resolve();
    const smsCalls = (sendSilentSms as jest.Mock).mock.calls;
    expect(smsCalls).toHaveLength(1);
    expect(smsCalls[0][1]).toContain('may need help');
    expect(smsCalls[0][1]).toContain('https://x.example/t/abc123');
    expect(journeyService.getActiveJourney()!.monitoring?.prompt?.stage).toBe(2);

    jest.advanceTimersByTime(50_000);
    expect(getSosCountdownState()).toMatchObject({ visible: true, source: 'JOURNEY' });
    expect(triggerSOS).not.toHaveBeenCalled();
  });

  it('"I am fine" clears the prompt and logs JOURNEY_CHECKIN_OK without escalating', async () => {
    await driveOffRoute();
    journeyService.respondToPrompt('FINE');
    const j = journeyService.getActiveJourney()!;
    expect(j.monitoring?.prompt).toBeNull();
    expect(api.event).toHaveBeenCalledWith(j.journeyId, expect.objectContaining({ type: 'JOURNEY_CHECKIN_OK' }));
    jest.advanceTimersByTime(120_000);
    expect(api.escalate).not.toHaveBeenCalled();
  });

  it('snooze pauses deviation logic and logs JOURNEY_SNOOZED', async () => {
    await driveOffRoute();
    journeyService.respondToPrompt('SNOOZE');
    const j = journeyService.getActiveJourney()!;
    expect(api.event).toHaveBeenCalledWith(j.journeyId, expect.objectContaining({ type: 'JOURNEY_SNOOZED' }));
    journeyService.onLocation(12.902, 77.65, 10, iso(10));
    expect(journeyService.getActiveJourney()!.monitoring?.snoozedUntil).not.toBeNull();
  });

  it('uploads behavior events in batches (never one per fix)', async () => {
    await driveOffRoute();
    // behavior uploader is created per journey; signals recorded
    jest.advanceTimersByTime(31_000);
    expect(api.behavior).toHaveBeenCalled();
    const batch = api.behavior.mock.calls[0][0] as Array<{ signal: string; journey_id: string }>;
    expect(batch.some((e) => e.signal === 'ROUTE_DEVIATION')).toBe(true);
    expect(batch.every((e) => e.journey_id === journeyService.getActiveJourney()!.journeyId)).toBe(true);
  });

  it('steady progress while off the corridor re-plans instead of alarming', async () => {
    await journeyService.startJourney(config, 'uid-1');
    (safeRouteService.fetchSafeRoutes as jest.Mock).mockClear();
    for (let t = 0; t <= 100; t += 10) {
      journeyService.onLocation(12.902, 77.62 + t * 0.0002, 10, iso());
      jest.advanceTimersByTime(10_000);
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(safeRouteService.fetchSafeRoutes).toHaveBeenCalled();
    const id = journeyService.getActiveJourney()!.journeyId;
    expect(api.event).toHaveBeenCalledWith(id, expect.objectContaining({ type: 'JOURNEY_REROUTED' }));
    expect(api.event).not.toHaveBeenCalledWith(id, expect.objectContaining({ type: 'JOURNEY_OFF_ROUTE_DETECTED' }));
  });
});

describe('ping / end / resume', () => {
  it('pings every ping_interval_s', async () => {
    await journeyService.startJourney(config, 'uid-1');
    journeyService.onLocation(12.9, 77.62, 10, iso());
    jest.advanceTimersByTime(15_000);
    expect(api.ping).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ lat: 12.9, lng: 77.62 })
    );
  });

  it('endJourney sends /end CANCELLED and clears persistence', async () => {
    const j = await journeyService.startJourney(config, 'uid-1');
    journeyService.endJourney();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(api.end).toHaveBeenCalledWith(j.journeyId, expect.objectContaining({ status: 'CANCELLED' }));
    expect(mockStore[ACTIVE_JOURNEY_STORAGE_KEY]).toBeUndefined();
    expect(journeyService.getActiveJourney()).toBeNull();
  });

  it('arrival ends the journey with ARRIVED', async () => {
    const j = await journeyService.startJourney(config, 'uid-1');
    journeyService.onLocation(12.9, 77.6996, 8, iso());
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(api.end).toHaveBeenCalledWith(j.journeyId, expect.objectContaining({ status: 'ARRIVED' }));
  });

  it('resumeIfPersisted restores a journey without re-posting or re-sending the start SMS', async () => {
    const j = await journeyService.startJourney(config, 'uid-1');
    const saved = mockStore[ACTIVE_JOURNEY_STORAGE_KEY];
    // simulate process death: drop runtime state but keep storage
    (journeyService as any).clearTimers();
    (journeyService as any).activeJourney = null;
    (journeyService as any).monitor = null;
    mockStore[ACTIVE_JOURNEY_STORAGE_KEY] = saved;
    api.start.mockClear();
    (sendSilentSms as jest.Mock).mockClear();

    const resumed = await journeyService.resumeIfPersisted();
    expect(resumed?.journeyId).toBe(j.journeyId);
    expect(api.start).not.toHaveBeenCalled();
    expect(sendSilentSms).not.toHaveBeenCalled();
    expect(resumed?.monitoring?.destination.name).toBe('Home');
  });
});

describe('microphone gating', () => {
  it('refuses to start a journey (visibly) when the microphone is denied', async () => {
    (requestMicrophonePermissions as jest.Mock).mockResolvedValueOnce({ granted: false, message: 'Microphone permission was denied.' });
    await expect(journeyService.startJourney(config, 'uid-1')).rejects.toThrow(/denied/i);
    expect(api.start).not.toHaveBeenCalled();
    expect(safetyForegroundBridge.startSafetyService).not.toHaveBeenCalled();
    expect(isVoiceJourneyActive()).toBe(false);
  });

  it('opens the mic gate and starts listening with the journey, closes both when it ends', async () => {
    expect(isVoiceJourneyActive()).toBe(false);
    await journeyService.startJourney(config, 'uid-1');
    expect(isVoiceJourneyActive()).toBe(true);
    expect(safetyForegroundBridge.startSafetyService).toHaveBeenCalled();
    expect(voiceRecognitionService.startListening).toHaveBeenCalledWith('en-US', true);

    journeyService.endJourney();
    expect(isVoiceJourneyActive()).toBe(false);
    expect(voiceRecognitionService.shutdownForJourneyEnd).toHaveBeenCalled();
    expect(safetyForegroundBridge.stopSafetyService).toHaveBeenCalled();
  });

  it('releases the mic when the trigger word fires and when SOS fires; cancelling the countdown resumes', async () => {
    await journeyService.startJourney(config, 'uid-1');
    (voiceRecognitionService.pauseForSos as jest.Mock).mockClear();
    await journeyService.evaluateTranscript('help', 'en-US', 'uid-1');
    expect(voiceRecognitionService.pauseForSos).toHaveBeenCalled();
    cancelSosCountdown();
    expect(voiceRecognitionService.resumeAfterSos).toHaveBeenCalled();
  });

  it('does not leave a stale foreground service running when there is no journey to resume', async () => {
    (safetyForegroundBridge.isServiceRunning as jest.Mock).mockResolvedValueOnce(true);
    await journeyService.resumeIfPersisted();
    await Promise.resolve();
    await Promise.resolve();
    expect(safetyForegroundBridge.stopSafetyService).toHaveBeenCalled();
    expect(isVoiceJourneyActive()).toBe(false);
  });

  it('backstop: gives the mic back if no SOS incident exists 30 s after the SOS fired', async () => {
    await journeyService.startJourney(config, 'uid-1');
    await journeyService.evaluateTranscript('help', 'en-US', 'uid-1');
    fireSosCountdown();
    (voiceRecognitionService.resumeAfterSos as jest.Mock).mockClear();
    jest.advanceTimersByTime(40_000);
    expect(voiceRecognitionService.resumeAfterSos).toHaveBeenCalled();
    notifySosEnded();
    __resetSosSignal();
  });
});
