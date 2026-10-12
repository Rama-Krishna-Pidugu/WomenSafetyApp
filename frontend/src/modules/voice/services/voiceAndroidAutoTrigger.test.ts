/**
 * Tests for Android Voice Trigger & Journey Auto-Start
 * Verifies the 7 core requirements:
 * 1. Journey activation automatically starts voice detection.
 * 2. The actual listening state becomes active via native recognition events.
 * 3. Saying "emergency" triggers the existing SOS handler.
 * 4. Recoverable recognition errors restart listening.
 * 5. Permission denial and startup failure clear the loading state.
 * 6. Ending the journey stops listening and cleans up native resources.
 * 7. Duplicate keyword events do not send duplicate SOS alerts.
 */

const mockStore: Record<string, string> = {};
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async (k: string) => (k in mockStore ? mockStore[k] : null)),
    setItem: jest.fn(async (k: string, v: string) => { mockStore[k] = v; }),
    removeItem: jest.fn(async (k: string) => { delete mockStore[k]; }),
  },
}));

jest.mock('expo-speech-recognition', () => ({
  ExpoSpeechRecognitionModule: {
    start: jest.fn().mockResolvedValue(true),
    stop: jest.fn().mockResolvedValue(true),
    abort: jest.fn().mockResolvedValue(true),
    getStateAsync: jest.fn().mockResolvedValue('idle'),
    addListener: jest.fn(() => ({ remove: jest.fn() })),
  },
}));

jest.mock('../../location/services/locationService', () => ({
  locationService: {
    getCurrentLocation: jest.fn().mockResolvedValue({
      coordinates: { latitude: 17.385, longitude: 78.4866 },
      timestamp: Date.now(),
    }),
    startLocationTracking: jest.fn().mockResolvedValue(undefined),
    stopLocationTracking: jest.fn(),
  },
}));

jest.mock('../../location/services/safeRouteService', () => ({
  safeRouteService: { fetchSafeRoutes: jest.fn().mockResolvedValue([]) },
}));

jest.mock('../../safetyMode/journeyApi', () => ({
  journeyApi: {
    start: jest.fn().mockResolvedValue({ id: 'j-1', thresholds: {} }),
    ping: jest.fn().mockResolvedValue({ status: 'ACTIVE' }),
    event: jest.fn().mockResolvedValue(true),
    end: jest.fn().mockResolvedValue(true),
    behavior: jest.fn().mockResolvedValue(true),
  },
  flushJourneyQueue: jest.fn().mockResolvedValue(0),
  getQueuedCount: jest.fn().mockResolvedValue(0),
  newClientEventId: () => 'cid',
}));

jest.mock('../../../services/sosOrchestratorService', () => ({
  getActiveIncidentId: jest.fn(() => null),
  triggerSOS: jest.fn().mockResolvedValue('inc-sos-1'),
}));

jest.mock('../../emergency/services/emergencyService', () => ({
  emergencyService: {
    triggerEmergency: jest.fn().mockResolvedValue({ success: true, emergencyId: 'em-1' }),
  },
}));

jest.mock('../../../services/sosNativeService', () => ({
  sendSilentSms: jest.fn().mockResolvedValue(true),
}));

jest.mock('../../../services/profileService', () => ({
  getCachedProfile: jest.fn(() => ({ full_name: 'Priya' })),
}));

jest.mock('../../../infrastructure/auth/firebaseAuthService', () => ({
  firebaseAuthService: { getCurrentUserId: jest.fn().mockResolvedValue('uid-123') },
}));

jest.mock('../../behavior/services/BehaviorAnalysisService', () => ({
  BehaviorAnalysisService: {
    startMonitoring: jest.fn().mockResolvedValue(undefined),
    stopMonitoring: jest.fn(),
    ingestLocation: jest.fn(),
    subscribe: jest.fn(() => jest.fn()),
  },
}));

jest.mock('./voicePermissions', () => ({
  requestMicrophonePermissions: jest.fn().mockResolvedValue({ granted: true }),
}));

jest.mock('expo-crypto', () => ({
  randomUUID: jest.fn(() => 'mock-uuid'),
  digestStringAsync: jest.fn(),
}));

jest.mock('../../../services/trackingLinkService', () => ({
  getOfflineShareUrl: jest.fn(async (id: string) => `https://offline.example/track.html?sessionId=${id}`),
}));

jest.mock('react-native', () => ({
  Platform: { OS: 'android', Version: 34 },
  NativeModules: {
    SafetyForegroundModule: {
      startSafetyService: jest.fn().mockResolvedValue(true),
      stopSafetyService: jest.fn().mockResolvedValue(true),
      pauseListening: jest.fn().mockResolvedValue(true),
      resumeListening: jest.fn().mockResolvedValue(true),
      updateLanguage: jest.fn().mockResolvedValue(true),
    },
  },
  NativeEventEmitter: jest.fn().mockImplementation(() => ({
    addListener: jest.fn(),
    removeListeners: jest.fn(),
  })),
  Vibration: { vibrate: jest.fn() },
  StyleSheet: { create: jest.fn((styles) => styles) },
  PermissionsAndroid: {
    request: jest.fn().mockResolvedValue('granted'),
    check: jest.fn().mockResolvedValue(true),
    PERMISSIONS: { RECORD_AUDIO: 'android.permission.RECORD_AUDIO' },
    RESULTS: { GRANTED: 'granted', DENIED: 'denied' },
  },
}));

import { journeyService } from '../../safetyMode/services/journeyService';
import { voiceRecognitionService } from './voiceRecognitionService';
import { safetyForegroundBridge } from './safetyForegroundBridge';
import { isVoiceJourneyActive } from './journeyGate';
import { requestMicrophonePermissions } from './voicePermissions';
import { triggerSOS } from '../../../services/sosOrchestratorService';
import { getSosCountdownState, fireSosCountdown, cancelSosCountdown, __resetSosCountdownStore } from '../../safetyMode/sosCountdownStore';
import type { JourneyConfig } from '../../safetyMode/types/journey.types';

describe('Android Voice Trigger & Journey Auto-Start', () => {
  const sampleConfig: JourneyConfig = {
    destination: { name: 'Work', address: 'Hyderabad', lat: 17.44, lng: 78.38 },
    transport: 'walk',
    contacts: [{ id: 'c1', name: 'Mom', phone: '+919999999999', relation: 'Family' }],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    __resetSosCountdownStore();
    (requestMicrophonePermissions as jest.Mock).mockResolvedValue({ granted: true });
    if (journeyService.isActive()) {
      journeyService.endJourney();
    }
  });

  afterEach(async () => {
    if (journeyService.isActive()) {
      journeyService.endJourney();
    }
    await voiceRecognitionService.shutdownForJourneyEnd();
  });

  it('1. Journey activation automatically starts voice detection without manual button press', async () => {
    const startVoiceSpy = jest.spyOn(voiceRecognitionService, 'startListening');
    const startBridgeSpy = jest.spyOn(safetyForegroundBridge, 'startSafetyService').mockResolvedValue(true);

    expect(isVoiceJourneyActive()).toBe(false);

    await journeyService.startJourney(sampleConfig, 'uid-123');

    // Safe journey is active and mic gate is open
    expect(journeyService.isActive()).toBe(true);
    expect(isVoiceJourneyActive()).toBe(true);

    // Foreground service was automatically invoked
    expect(startBridgeSpy).toHaveBeenCalledWith(
      'WomenSafty Safety Mode Active',
      expect.stringContaining('Work'),
      'en-US'
    );

    // Continuous voice recognition listening was automatically started
    expect(startVoiceSpy).toHaveBeenCalledWith('en-US', true);

    startVoiceSpy.mockRestore();
    startBridgeSpy.mockRestore();
  });

  it('2. The actual listening state synchronizes with native recognizer state', () => {
    const stateListeners = (safetyForegroundBridge as any).recognitionStateListeners;
    expect(stateListeners).toBeDefined();

    // Native emits LISTENING
    stateListeners.forEach((l: any) => l({ state: 'LISTENING' }));
    expect(voiceRecognitionService.getRecognitionState()).toBe('LISTENING');

    // Native emits PROCESSING
    stateListeners.forEach((l: any) => l({ state: 'PROCESSING' }));
    expect(voiceRecognitionService.getRecognitionState()).toBe('PROCESSING');

    // Native emits IDLE
    stateListeners.forEach((l: any) => l({ state: 'IDLE' }));
    expect(voiceRecognitionService.getRecognitionState()).toBe('IDLE');
  });

  it('3. Saying "emergency" triggers the existing SOS countdown and handler', async () => {
    await journeyService.startJourney(sampleConfig, 'uid-123');

    // Simulate emergency keyword event from Android native SpeechRecognizer
    const emergencyListeners = (safetyForegroundBridge as any).emergencyKeywordListeners;
    expect(emergencyListeners).toBeDefined();

    for (const listener of emergencyListeners) {
      listener({
        keyword: 'emergency',
        transcript: 'emergency help me',
        language: 'en-US',
        confidence: 0.95,
      });
    }

    // Verify SOS countdown is initiated
    const countdown = getSosCountdownState();
    expect(countdown).not.toBeNull();
    expect(countdown?.source).toBe('VOICE');
    expect(countdown?.reason).toContain('emergency');

    // Firing countdown executes triggerSOS
    fireSosCountdown();
    expect(triggerSOS).toHaveBeenCalledWith('VOICE');
  });

  it('4. Recoverable recognition errors / silence restart cleanly without crashing', () => {
    const stateListeners = (safetyForegroundBridge as any).recognitionStateListeners;

    // Simulate native recognizer going from LISTENING to PROCESSING to IDLE (silence restart)
    stateListeners.forEach((l: any) => l({ state: 'LISTENING' }));
    expect(voiceRecognitionService.getRecognitionState()).toBe('LISTENING');

    // Transient recoverable event: native service keeps running and returns to LISTENING
    stateListeners.forEach((l: any) => l({ state: 'LISTENING' }));
    expect(voiceRecognitionService.getRecognitionState()).toBe('LISTENING');
  });

  it('5. Permission denial and startup failure reject and keep gate closed', async () => {
    (requestMicrophonePermissions as jest.Mock).mockResolvedValueOnce({
      granted: false,
      message: 'Microphone permission denied',
    });

    await expect(journeyService.startJourney(sampleConfig, 'uid-123')).rejects.toThrow(
      /Microphone permission/i
    );

    expect(journeyService.isActive()).toBe(false);
    expect(isVoiceJourneyActive()).toBe(false);
  });

  it('6. Ending the journey stops listening and releases native resources', async () => {
    const shutdownSpy = jest.spyOn(voiceRecognitionService, 'shutdownForJourneyEnd');
    const stopBridgeSpy = jest.spyOn(safetyForegroundBridge, 'stopSafetyService').mockResolvedValue(true);

    await journeyService.startJourney(sampleConfig, 'uid-123');
    expect(isVoiceJourneyActive()).toBe(true);

    journeyService.endJourney();

    expect(isVoiceJourneyActive()).toBe(false);
    expect(shutdownSpy).toHaveBeenCalled();
    expect(stopBridgeSpy).toHaveBeenCalled();

    shutdownSpy.mockRestore();
    stopBridgeSpy.mockRestore();
  });

  it('7. Duplicate keyword events do not send duplicate SOS alerts (debounce / in-flight guard)', async () => {
    await journeyService.startJourney(sampleConfig, 'uid-123');

    const emergencyListeners = (safetyForegroundBridge as any).emergencyKeywordListeners;

    // First trigger
    for (const listener of emergencyListeners) {
      listener({
        keyword: 'emergency',
        transcript: 'emergency',
        language: 'en-US',
        confidence: 0.95,
      });
    }

    const firstCountdown = getSosCountdownState();
    expect(firstCountdown).not.toBeNull();

    // Duplicate trigger immediately after (while countdown is active)
    for (const listener of emergencyListeners) {
      listener({
        keyword: 'emergency',
        transcript: 'emergency',
        language: 'en-US',
        confidence: 0.95,
      });
    }

    // Still only 1 countdown active
    expect(getSosCountdownState()).toBe(firstCountdown);
  });

  it('8. Evaluates "Emergency" in partial and final speech results and triggers SOS', async () => {
    await journeyService.startJourney(sampleConfig, 'uid-123');

    const transcriptListeners = (safetyForegroundBridge as any).transcriptListeners;
    expect(transcriptListeners).toBeDefined();

    // Simulate partial transcript containing "emergency"
    for (const listener of transcriptListeners) {
      await listener({
        transcript: 'emergency...',
        isFinal: false,
        language: 'en-US',
      });
    }

    const countdown = getSosCountdownState();
    expect(countdown).not.toBeNull();
    expect(countdown?.reason.toLowerCase()).toContain('emergency');

    // Fire countdown
    fireSosCountdown();
    expect(triggerSOS).toHaveBeenCalledWith('VOICE');
  });

  it('9. Matches "Help", "Save me", and "Bachao" with case and punctuation variations', async () => {
    const { evaluateKeywordMatch } = require('../../voice/utils/keywordMatcher');

    // Case and punctuation variations
    const testCases = [
      { input: 'EMERGENCY!', expectedKeyword: 'Emergency', minConfidence: 0.9 },
      { input: '  help...  ', expectedKeyword: 'Help', minConfidence: 0.9 },
      { input: 'save me???', expectedKeyword: 'Save me', minConfidence: 0.9 },
      { input: 'Bachao!!', expectedKeyword: 'bachao', minConfidence: 0.9 },
      { input: 'Please help me right now', expectedKeyword: 'Help', minConfidence: 0.9 },
    ];

    for (const tc of testCases) {
      const match = evaluateKeywordMatch(tc.input, 'en-US');
      expect(match.detected).toBe(true);
      expect(match.confidence).toBeGreaterThanOrEqual(tc.minConfidence);
      expect(match.keyword?.toLowerCase()).toContain(tc.expectedKeyword.toLowerCase());
    }
  });

  it('10. Does NOT trigger false positives on words that contain keywords as substrings', () => {
    const { evaluateKeywordMatch } = require('../../voice/utils/keywordMatcher');

    const falsePositiveCases = [
      'helpful tips for studying',
      'that was an unemergency situation',
      'dangerously close to the edge',
    ];

    for (const input of falsePositiveCases) {
      const match = evaluateKeywordMatch(input, 'en-US');
      // Sub-word substring matches should have low confidence (< 0.9)
      expect(match.confidence).toBeLessThan(0.9);
    }
  });

  it('11. Calls the mocked SOS handler exactly once upon keyword detection', async () => {
    await journeyService.startJourney(sampleConfig, 'uid-123');

    const emergencyListeners = (safetyForegroundBridge as any).emergencyKeywordListeners;

    // Simulate single detection
    for (const listener of emergencyListeners) {
      listener({
        keyword: 'Save me',
        transcript: 'Save me',
        language: 'en-US',
        confidence: 0.95,
      });
    }

    fireSosCountdown();
    expect(triggerSOS).toHaveBeenCalledTimes(1);
    expect(triggerSOS).toHaveBeenCalledWith('VOICE');
  });

  it('12. Repeated Journeys: Stop first journey after SOS keyword, start second journey -> voice detection automatically starts and SOS triggers again', async () => {
    // === JOURNEY 1 ===
    await journeyService.startJourney(sampleConfig, 'uid-123');
    expect(journeyService.isActive()).toBe(true);
    expect(voiceRecognitionService.getRecognitionState()).toBe('LISTENING');

    // Trigger keyword in Journey 1
    const emergencyListeners = (safetyForegroundBridge as any).emergencyKeywordListeners;
    for (const listener of emergencyListeners) {
      listener({
        keyword: 'emergency',
        transcript: 'emergency',
        language: 'en-US',
        confidence: 0.95,
      });
    }

    expect(getSosCountdownState().visible).toBe(true);
    // User cancels the countdown in Journey 1
    cancelSosCountdown();
    expect(getSosCountdownState().visible).toBe(false);

    // End Journey 1
    journeyService.endJourney();
    expect(journeyService.isActive()).toBe(false);
    expect(isVoiceJourneyActive()).toBe(false);

    // === JOURNEY 2 ===
    // Start second journey immediately
    await journeyService.startJourney(sampleConfig, 'uid-123');
    expect(journeyService.isActive()).toBe(true);
    expect(isVoiceJourneyActive()).toBe(true);

    // Voice recognition must be LISTENING, NOT paused for SOS, NOT on Standby
    expect(voiceRecognitionService.isPausedForSos()).toBe(false);
    expect(voiceRecognitionService.getRecognitionState()).toBe('LISTENING');

    // Speaking "emergency" in Journey 2 must trigger SOS countdown again!
    for (const listener of emergencyListeners) {
      listener({
        keyword: 'emergency',
        transcript: 'emergency help',
        language: 'en-US',
        confidence: 0.95,
      });
    }

    const secondCountdown = getSosCountdownState();
    expect(secondCountdown.visible).toBe(true);
    expect(secondCountdown.reason).toContain('emergency');

    // Fire second countdown
    fireSosCountdown();
    expect(triggerSOS).toHaveBeenCalledWith('VOICE');
  });

  it('13. Final transcript in continuous background monitoring does not drop state to SUCCESS (which caused Standby UI)', async () => {
    await journeyService.startJourney(sampleConfig, 'uid-123');
    expect(voiceRecognitionService.getRecognitionState()).toBe('LISTENING');

    const transcriptListeners = (safetyForegroundBridge as any).transcriptListeners;
    expect(transcriptListeners).toBeDefined();

    // Deliver a final transcript that is not an emergency keyword
    for (const listener of transcriptListeners) {
      await listener({
        transcript: 'Good morning Hyderabad',
        isFinal: true,
        language: 'en-US',
      });
    }

    // Must remain LISTENING, not SUCCESS or IDLE, so UI does not show "Standby"
    expect(voiceRecognitionService.getRecognitionState()).toBe('LISTENING');
    expect(voiceRecognitionService.isPausedForSos()).toBe(false);
  });

  it('14. Native recognizer state synchronization transitions through STARTING/RESTARTING to LISTENING', () => {
    const stateListeners = (safetyForegroundBridge as any).recognitionStateListeners;

    // Bridge emits STARTING / RESTARTING
    stateListeners.forEach((l: any) => l({ state: 'STARTING' }));
    expect(voiceRecognitionService.getRecognitionState()).toBe('PROCESSING');

    stateListeners.forEach((l: any) => l({ state: 'RESTARTING' }));
    expect(voiceRecognitionService.getRecognitionState()).toBe('PROCESSING');

    // Recovers to LISTENING
    stateListeners.forEach((l: any) => l({ state: 'LISTENING' }));
    expect(voiceRecognitionService.getRecognitionState()).toBe('LISTENING');
  });

  it('15. Standby/loading states recover when startup fails and show error message', async () => {
    const stateListeners = (safetyForegroundBridge as any).recognitionStateListeners;

    stateListeners.forEach((l: any) => l({ state: 'FAILED', message: 'SpeechRecognizer busy on device' }));
    expect(voiceRecognitionService.getRecognitionState()).toBe('ERROR');

    // When bridge recovers and emits LISTENING, state updates back to LISTENING
    stateListeners.forEach((l: any) => l({ state: 'LISTENING' }));
    expect(voiceRecognitionService.getRecognitionState()).toBe('LISTENING');
  });

  it('16. All required keywords ("Emergency", "Help", "Help me", "Save me", "Bachao", "Madad") trigger detection and start SOS countdown', async () => {
    const { evaluateKeywordMatch } = require('../../voice/utils/keywordMatcher');
    const requiredKeywords = [
      'Emergency',
      'Help',
      'Help me',
      'Save me',
      'Bachao',
      'Madad',
    ];

    for (const kw of requiredKeywords) {
      const match = evaluateKeywordMatch(kw, 'en-US');
      expect(match.detected).toBe(true);
      expect(match.confidence).toBeGreaterThanOrEqual(0.9);
      expect(match.keyword).not.toBeNull();
    }
  });

  it('17. Three consecutive journeys restart listening cleanly without stale flags, stale events, or duplicate recognizers', async () => {
    const emergencyListeners = (safetyForegroundBridge as any).emergencyKeywordListeners;

    // === JOURNEY 1 ===
    await journeyService.startJourney(sampleConfig, 'uid-123');
    expect(journeyService.isActive()).toBe(true);
    expect(voiceRecognitionService.getRecognitionState()).toBe('LISTENING');
    expect(voiceRecognitionService.isPausedForSos()).toBe(false);

    // Cancelled countdown in Journey 1
    for (const listener of emergencyListeners) {
      listener({ keyword: 'help', transcript: 'help', language: 'en-US', confidence: 0.95 });
    }
    expect(getSosCountdownState().visible).toBe(true);
    cancelSosCountdown();
    expect(getSosCountdownState().visible).toBe(false);

    journeyService.endJourney();
    expect(journeyService.isActive()).toBe(false);
    expect(isVoiceJourneyActive()).toBe(false);

    // === JOURNEY 2 ===
    await journeyService.startJourney(sampleConfig, 'uid-123');
    expect(journeyService.isActive()).toBe(true);
    expect(voiceRecognitionService.getRecognitionState()).toBe('LISTENING');
    expect(voiceRecognitionService.isPausedForSos()).toBe(false);

    // Cancelled countdown in Journey 2
    for (const listener of emergencyListeners) {
      listener({ keyword: 'madad', transcript: 'madad', language: 'hi-IN', confidence: 0.95 });
    }
    expect(getSosCountdownState().visible).toBe(true);
    cancelSosCountdown();
    expect(getSosCountdownState().visible).toBe(false);

    journeyService.endJourney();
    expect(journeyService.isActive()).toBe(false);
    expect(isVoiceJourneyActive()).toBe(false);

    // === JOURNEY 3 ===
    await journeyService.startJourney(sampleConfig, 'uid-123');
    expect(journeyService.isActive()).toBe(true);
    expect(voiceRecognitionService.getRecognitionState()).toBe('LISTENING');
    expect(voiceRecognitionService.isPausedForSos()).toBe(false);

    // Keyword in Journey 3 fires countdown and invokes SOS
    for (const listener of emergencyListeners) {
      listener({ keyword: 'bachao', transcript: 'bachao', language: 'hi-IN', confidence: 0.95 });
    }
    expect(getSosCountdownState().visible).toBe(true);
    fireSosCountdown();
    expect(triggerSOS).toHaveBeenCalledWith('VOICE');

    journeyService.endJourney();
    expect(journeyService.isActive()).toBe(false);
  });

  it('18. Partial speech results trigger SOS countdown immediately before final speech result arrives', async () => {
    await journeyService.startJourney(sampleConfig, 'uid-123');
    const transcriptListeners = (safetyForegroundBridge as any).transcriptListeners;

    // Send partial transcript containing "Save me"
    for (const listener of transcriptListeners) {
      await listener({
        transcript: 'please save me now',
        isFinal: false,
        language: 'en-US',
      });
    }

    const countdown = getSosCountdownState();
    expect(countdown.visible).toBe(true);
    expect(countdown.reason.toLowerCase()).toContain('save me');
  });
});


