/**
 * Mic gating: listening happens ONLY during a Safe Journey, is released the moment an SOS starts,
 * and resumes after the SOS only if the journey is still active.
 */
jest.mock('react-native', () => ({
  Platform: { OS: 'android', Version: 33 },
  NativeModules: {},
  NativeEventEmitter: jest.fn(),
  PermissionsAndroid: {},
}));
jest.mock('./voicePermissions', () => ({
  requestMicrophonePermissions: jest.fn().mockResolvedValue({ granted: true }),
}));
jest.mock('./safetyForegroundBridge', () => {
  const listeners: Array<(d: any) => void> = [];
  return {
  safetyForegroundBridge: {
    __listeners: listeners,
    onVoiceTranscript: jest.fn(() => jest.fn()),
    onNotificationAction: jest.fn(() => jest.fn()),
    onRecognitionStateChange: jest.fn(() => jest.fn()),
    onEmergencyKeyword: jest.fn((l: (d: any) => void) => {
      listeners.push(l);
      return jest.fn();
    }),
    updateLanguage: jest.fn().mockResolvedValue(true),
    pauseListening: jest.fn().mockResolvedValue(true),
    resumeListening: jest.fn().mockResolvedValue(true),
    startSafetyService: jest.fn().mockResolvedValue(true),
    stopSafetyService: jest.fn().mockResolvedValue(true),
  },
  };
});

import { ExpoSpeechRecognitionModule } from 'expo-speech-recognition';
import { voiceRecognitionService } from './voiceRecognitionService';
import { safetyForegroundBridge } from './safetyForegroundBridge';
import { setVoiceJourneyActive } from './journeyGate';
import { notifySosStarted, notifySosEnded, __resetSosSignal } from './sosSignal';
import { pauseVoiceListeningForSos, resumeVoiceListeningAfterSos } from './voiceListeningControl';

const bridge = safetyForegroundBridge as jest.Mocked<typeof safetyForegroundBridge>;
const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

beforeEach(async () => {
  jest.clearAllMocks();
  __resetSosSignal();
  setVoiceJourneyActive(false);
  await voiceRecognitionService.shutdownForJourneyEnd();
  jest.clearAllMocks();
});

describe('voice listening gating', () => {
  it('never listens when no journey is active', async () => {
    await expect(voiceRecognitionService.startListening('en-US', true)).rejects.toThrow(/Safe Journey/);
    await expect(voiceRecognitionService.startListening('en-US', false)).rejects.toThrow(/Safe Journey/);
    expect(ExpoSpeechRecognitionModule.start).not.toHaveBeenCalled();
    expect(bridge.updateLanguage).not.toHaveBeenCalled();
  });

  it('listens once a journey is active', async () => {
    setVoiceJourneyActive(true);
    await voiceRecognitionService.startListening('en-US', true);
    expect(bridge.updateLanguage).toHaveBeenCalledWith('en-US');
    expect(voiceRecognitionService.getRecognitionState()).toBe('LISTENING');
  });

  it('stops listening when the native service reports a trigger keyword', async () => {
    setVoiceJourneyActive(true);
    await voiceRecognitionService.startListening('en-US', true);
    (bridge as any).__listeners.forEach((l: any) => l({ keyword: 'help', transcript: 'help', language: 'en-US', confidence: 0.95 }));
    await flush();
    expect(voiceRecognitionService.isPausedForSos()).toBe(true);
    expect(bridge.pauseListening).toHaveBeenCalled();
    expect(ExpoSpeechRecognitionModule.abort).toHaveBeenCalled();
    expect(voiceRecognitionService.getRecognitionState()).toBe('IDLE');
  });

  it('releases the mic when the SOS starts and does not restart while the SOS runs', async () => {
    setVoiceJourneyActive(true);
    await voiceRecognitionService.startListening('en-US', true);
    notifySosStarted();
    await flush();
    expect(voiceRecognitionService.isPausedForSos()).toBe(true);
    expect(bridge.pauseListening).toHaveBeenCalledTimes(1);

    // A restart attempt while the SOS owns the mic must be a no-op.
    bridge.updateLanguage.mockClear();
    await voiceRecognitionService.startListening('en-US', true);
    expect(bridge.updateLanguage).not.toHaveBeenCalled();
  });

  it('resumes after the SOS ends if the journey is still active', async () => {
    setVoiceJourneyActive(true);
    await voiceRecognitionService.startListening('en-US', true);
    notifySosStarted();
    await flush();
    notifySosEnded();
    await flush();
    expect(bridge.resumeListening).toHaveBeenCalledTimes(1);
    expect(voiceRecognitionService.isPausedForSos()).toBe(false);
    expect(voiceRecognitionService.getRecognitionState()).toBe('LISTENING');
  });

  it('does NOT resume after the SOS ends if the journey ended meanwhile', async () => {
    setVoiceJourneyActive(true);
    await voiceRecognitionService.startListening('en-US', true);
    notifySosStarted();
    await flush();
    setVoiceJourneyActive(false);
    notifySosEnded();
    await flush();
    expect(bridge.resumeListening).not.toHaveBeenCalled();
    expect(voiceRecognitionService.getRecognitionState()).toBe('IDLE');
  });

  it('exported helpers pause and resume', async () => {
    setVoiceJourneyActive(true);
    await voiceRecognitionService.startListening('en-US', true);
    await pauseVoiceListeningForSos();
    expect(voiceRecognitionService.isPausedForSos()).toBe(true);
    expect(await resumeVoiceListeningAfterSos()).toBe(true);
    expect(bridge.resumeListening).toHaveBeenCalled();
  });

  it('pausing outside a journey is a no-op (nothing to release)', async () => {
    await pauseVoiceListeningForSos();
    expect(bridge.pauseListening).not.toHaveBeenCalled();
    expect(voiceRecognitionService.isPausedForSos()).toBe(false);
  });

  it('journey end stops listening and clears the SOS pause', async () => {
    setVoiceJourneyActive(true);
    await voiceRecognitionService.startListening('en-US', true);
    notifySosStarted();
    await flush();
    setVoiceJourneyActive(false);
    await voiceRecognitionService.shutdownForJourneyEnd();
    expect(voiceRecognitionService.isPausedForSos()).toBe(false);
    expect(ExpoSpeechRecognitionModule.stop).toHaveBeenCalled();
  });
});
