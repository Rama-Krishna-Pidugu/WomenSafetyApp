/**
 * Reusable AI Voice Recognition Service
 * Built on expo-speech-recognition architecture (Expo Managed CNG Workflow) with native Android SafetyForegroundService bridge.
 * Handles Speech-to-Text lifecycle, multi-language switching (English, Telugu, Hindi), partial transcript streaming, and mic energy.
 */

import { Platform } from 'react-native';
import { ExpoSpeechRecognitionModule } from 'expo-speech-recognition';
import {
  SpeechRecognitionState,
  SupportedLanguage,
} from '../types/voiceRecognition.types';
import { requestMicrophonePermissions } from './voicePermissions';
import { safetyForegroundBridge } from './safetyForegroundBridge';
import { isVoiceJourneyActive } from './journeyGate';
import { onSosStarted, onSosEnded } from './sosSignal';
import { HardwareError } from '../../../errors/AppError';
import { logger } from '../../../utils/logger';

export class VoiceRecognitionService {
  private static instance: VoiceRecognitionService;

  private recognitionState: SpeechRecognitionState = 'IDLE';
  private currentLanguage: SupportedLanguage = 'en-US';
  private recognizedText: string = '';
  private partialText: string = '';
  private volumeLevel: number = 0; // 0 to 10
  private isContinuousMonitoring: boolean = false;
  private restartTimeout: any = null;
  /** True while an SOS owns the microphone (recorder). Listening is released and must not restart. */
  private sosPaused: boolean = false;

  private stateListeners: Set<(state: SpeechRecognitionState) => void> = new Set();
  private textListeners: Set<(text: string, partial: string) => void> = new Set();
  private volumeListeners: Set<(volume: number) => void> = new Set();
  private errorListeners: Set<(error: string | null) => void> = new Set();

  private subscriptions: Array<{ remove: () => void }> = [];

  private constructor() {
    logger.info('VoiceRecognitionService initialized with expo-speech-recognition and native safety bridge.');
    this.bindVoiceEvents();
    this.bindNativeForegroundBridgeEvents();
    this.bindSosLifecycle();
  }

  public static getInstance(): VoiceRecognitionService {
    if (!VoiceRecognitionService.instance) {
      VoiceRecognitionService.instance = new VoiceRecognitionService();
    }
    return VoiceRecognitionService.instance;
  }

  /**
   * Listen to native Android foreground service speech recognition transcripts & state changes
   */
  private bindNativeForegroundBridgeEvents(): void {
    if (Platform.OS === 'android') {
      safetyForegroundBridge.onVoiceTranscript((data) => {
        logger.info(`[VoiceRecognitionService] Received transcript from native foreground service: "${data.transcript}" (final=${data.isFinal}, lang=${data.language})`);
        if (data.language) {
          this.currentLanguage = data.language as SupportedLanguage;
        }
        if (data.isFinal) {
          this.recognizedText = data.transcript;
          this.partialText = '';
          this.updateState(this.isContinuousMonitoring ? 'LISTENING' : 'SUCCESS');
        } else {
          this.partialText = data.transcript;
          this.updateState('LISTENING');
        }
        this.notifyText();
      });

      safetyForegroundBridge.onRecognitionStateChange((data) => {
        logger.info(`[VoiceRecognitionService] Syncing native state: ${data.state} (msg: ${data.message || ''})`);
        const st = (data.state || '').toUpperCase();
        if (st === 'LISTENING') {
          this.updateState('LISTENING');
          this.notifyError(null);
        } else if (st === 'PROCESSING' || st === 'STARTING' || st === 'RESTARTING') {
          this.updateState('PROCESSING');
        } else if (st === 'FAILED' || st === 'ERROR') {
          this.updateState('ERROR');
          this.notifyError(data.message || 'Speech recognition encountered an error.');
        } else if (st === 'STOPPED' || st === 'IDLE') {
          if (!this.sosPaused && !this.isContinuousMonitoring && !isVoiceJourneyActive()) {
            this.updateState('IDLE');
          }
        }
      });
    }
  }

  /**
   * The mic is released the moment a trigger word fires or an SOS starts, and re-acquired only after
   * the SOS ends (and only if the journey is still active).
   */
  private bindSosLifecycle(): void {
    onSosStarted(() => {
      void this.pauseForSos();
    });
    onSosEnded(() => {
      void this.resumeAfterSos();
    });
    if (Platform.OS === 'android') {
      safetyForegroundBridge.onEmergencyKeyword(() => {
        void this.pauseForSos();
      });
    }
  }

  public isPausedForSos(): boolean {
    return this.sosPaused;
  }

  /** Release the microphone immediately (trigger word detected / SOS starting). Idempotent. */
  public async pauseForSos(): Promise<void> {
    if (this.sosPaused) return;
    if (!isVoiceJourneyActive()) return; // nothing is listening outside a journey
    logger.info('[VoiceRecognitionService] Pausing listening for SOS: microphone released.');
    this.sosPaused = true;
    // Keep isContinuousMonitoring semantics: auto-restart must not fire while paused.
    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }
    try {
      await ExpoSpeechRecognitionModule.abort();
    } catch (_err) {
      // safe ignore
    }
    if (Platform.OS === 'android') {
      await safetyForegroundBridge.pauseListening().catch(() => false);
    }
    this.recognizedText = '';
    this.partialText = '';
    this.notifyText();
    this.updateState('IDLE');
  }

  /** Resume after an SOS ended. No-op unless the journey is still active. Returns true if resumed. */
  public async resumeAfterSos(): Promise<boolean> {
    if (!this.sosPaused) return false;
    this.sosPaused = false;
    if (!isVoiceJourneyActive()) {
      logger.info('[VoiceRecognitionService] SOS ended but no journey is active: staying silent.');
      return false;
    }
    logger.info('[VoiceRecognitionService] SOS ended and journey still active: resuming listening.');
    try {
      if (Platform.OS === 'android') {
        this.isContinuousMonitoring = true;
        await safetyForegroundBridge.resumeListening();
        this.updateState('LISTENING');
      } else {
        await this.startListening(this.currentLanguage, true);
      }
      return true;
    } catch (err) {
      logger.warn('[VoiceRecognitionService] Could not resume listening after SOS:', err);
      return false;
    }
  }

  /** Journey ended: clear all pause state and make sure nothing keeps the mic. */
  public async shutdownForJourneyEnd(): Promise<void> {
    this.sosPaused = false;
    this.isContinuousMonitoring = false;
    await this.stopListening();
    if (Platform.OS === 'android') {
      await safetyForegroundBridge.stopSafetyService().catch(() => {});
    }
    this.updateState('IDLE');
  }

  /** Reset all journey-scoped state cleanly for a fresh journey start. */
  public resetForNewJourney(): void {
    logger.info('[VoiceRecognitionService] Resetting voice recognition state for new journey.');
    this.sosPaused = false;
    this.isContinuousMonitoring = false;
    this.recognizedText = '';
    this.partialText = '';
    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }
    this.notifyText();
    this.notifyError(null);
    this.updateState('IDLE');
  }

  /**
   * Bind expo-speech-recognition lifecycle event listeners (for foreground single-shot and iOS)
   */
  private bindVoiceEvents(): void {
    this.clearSubscriptions();

    if (ExpoSpeechRecognitionModule && typeof ExpoSpeechRecognitionModule.addListener === 'function') {
      const startSub = ExpoSpeechRecognitionModule.addListener('start', () => {
        logger.info('SpeechRecognition event: start');
        this.updateState('LISTENING');
        this.recognizedText = '';
        this.partialText = '';
        this.notifyText();
        this.notifyError(null);
      });

      const endSub = ExpoSpeechRecognitionModule.addListener('end', () => {
        logger.info('SpeechRecognition event: end');
        // Do not reset state to IDLE when continuous monitoring is active during a journey
        if (this.isContinuousMonitoring || isVoiceJourneyActive()) {
          logger.info('[VoiceRecognitionService] SpeechRecognition end event ignored in continuous journey mode.');
          if (Platform.OS !== 'android') {
            this.scheduleAutoRestart(300);
          }
          return;
        }

        if (this.recognizedText || this.partialText) {
          this.updateState('SUCCESS');
        } else {
          this.updateState('IDLE');
        }

        // Auto-restart on iOS or non-Android continuous mode
        if (this.isContinuousMonitoring && Platform.OS !== 'android') {
          this.scheduleAutoRestart(300);
        }
      });

      const resultSub = ExpoSpeechRecognitionModule.addListener('result', (event: any) => {
        logger.info('SpeechRecognition event: result', event);
        if (event.results && event.results.length > 0) {
          const transcript = event.results[0]?.transcript || '';
          if (event.isFinal) {
            this.recognizedText = transcript;
            this.partialText = '';
            this.notifyText();
            this.updateState('SUCCESS');
          } else {
            this.partialText = transcript;
            this.notifyText();
          }
        }
      });

      const errorSub = ExpoSpeechRecognitionModule.addListener('error', (event: any) => {
        // 'aborted' / 'no-speech' are routine (the recogniser restarts itself): log them quietly so they
        // don't flood Sentry as errors.
        if (event?.error === 'aborted' || event?.error === 'no-speech') {
          logger.warn('SpeechRecognition event: error', event);
        } else {
          logger.error('SpeechRecognition event: error', event);
        }
        let errMsg = event.message || event.error || 'Speech recognition error occurred.';
        const errCode = event.code;
        const errStr = typeof errMsg === 'string' ? errMsg.toLowerCase() : '';

        if (event.error === 'network' || errCode === 11 || errStr.includes('server disconnected')) {
          errMsg = 'Network error: Speech Recognition server disconnected. Please check your internet connection or enable offline Speech Recognition in Android Settings.';
        }

        const isTransient =
          event.error === 'no-match' ||
          event.error === 'speech-timeout' ||
          event.error === 'busy' ||
          errCode === 7 ||
          errCode === 6 ||
          errCode === 8;

        if (this.isContinuousMonitoring && isTransient && Platform.OS !== 'android') {
          logger.info('[VoiceRecognitionService] Transient silence/timeout encountered. Auto-recovering...');
          this.scheduleAutoRestart(400);
          return;
        }

        this.updateState('ERROR');
        this.notifyError(errMsg);

        if (this.isContinuousMonitoring && !errStr.includes('permission denied') && Platform.OS !== 'android') {
          this.scheduleAutoRestart(1000);
        }
      });

      const volumeSub = ExpoSpeechRecognitionModule.addListener('volumechange', (event: any) => {
        if (typeof event.value === 'number') {
          const vol = Math.min(10, Math.max(0, Math.floor(event.value)));
          this.volumeLevel = vol;
          this.volumeListeners.forEach(l => l(vol));
        }
      });

      this.subscriptions.push(startSub, endSub, resultSub, errorSub, volumeSub);
    }
  }

  private scheduleAutoRestart(delayMs: number = 300): void {
    if (!this.isContinuousMonitoring || this.sosPaused || !isVoiceJourneyActive()) return;
    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
    }
    this.restartTimeout = setTimeout(async () => {
      if (!this.isContinuousMonitoring || this.sosPaused || !isVoiceJourneyActive()) return;
      try {
        logger.info(`[VoiceRecognitionService] Auto-restarting continuous speech recognition in [${this.currentLanguage}]...`);
        await this.startListening(this.currentLanguage, true);
      } catch (err) {
        logger.warn('[VoiceRecognitionService] Auto-restart attempt failed, will retry:', err);
        if (this.isContinuousMonitoring) {
          this.scheduleAutoRestart(1000);
        }
      }
    }, delayMs);
  }

  private clearSubscriptions(): void {
    this.subscriptions.forEach(sub => {
      if (sub && typeof sub.remove === 'function') {
        sub.remove();
      }
    });
    this.subscriptions = [];
  }

  public getRecognitionState(): SpeechRecognitionState {
    return this.recognitionState;
  }

  public getCurrentLanguage(): SupportedLanguage {
    return this.currentLanguage;
  }

  public setLanguage(language: SupportedLanguage): void {
    logger.info(`Setting Speech Recognition Language to [${language}]...`);
    this.currentLanguage = language;
    if (Platform.OS === 'android') {
      safetyForegroundBridge.updateLanguage(language).catch(() => {});
    }
  }

  /**
   * Start speech recognition listening session
   * @param locale Target language locale
   * @param continuousBackground If true, automatically recovers and runs continuously in background safety mode
   */
  public async startListening(locale?: SupportedLanguage, continuousBackground: boolean = false): Promise<void> {
    // Owner rule: the microphone is used ONLY during an active Safe Journey.
    if (!isVoiceJourneyActive()) {
      const msg = 'Voice listening is only available during an active Safe Journey.';
      this.isContinuousMonitoring = false;
      this.notifyError(msg);
      throw new HardwareError(msg);
    }
    if (this.sosPaused) {
      // The SOS recorder owns the mic; resumeAfterSos() will bring listening back.
      logger.info('[VoiceRecognitionService] startListening ignored: paused for SOS.');
      return;
    }
    const permResult = await requestMicrophonePermissions();
    if (!permResult.granted) {
      this.isContinuousMonitoring = false;
      this.updateState('ERROR');
      this.notifyError(permResult.message || 'Microphone permission was denied.');
      throw new HardwareError(permResult.message || 'Microphone permission was denied.');
    }

    this.isContinuousMonitoring = continuousBackground;
    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }

    const lang = locale || this.currentLanguage;
    this.currentLanguage = lang;

    this.recognizedText = '';
    this.partialText = '';
    this.notifyText();
    this.notifyError(null);

    // On Android in continuous background safety mode, recognition runs directly inside SafetyForegroundService
    if (Platform.OS === 'android' && continuousBackground) {
      logger.info(`[VoiceRecognitionService] 🛡️ Delegating continuous background listening to native SafetyForegroundService in locale [${lang}]...`);
      try {
        await ExpoSpeechRecognitionModule.stop();
      } catch (_err) {
        // Safe ignore
      }
      await safetyForegroundBridge.updateLanguage(lang);
      this.updateState('LISTENING');
      return;
    }

    // Otherwise (foreground assistant / iOS), use ExpoSpeechRecognitionModule
    logger.info(`Starting Speech-to-Text Recognition via expo-speech-recognition in locale [${lang}] (continuous: ${continuousBackground})...`);

    try {
      await ExpoSpeechRecognitionModule.stop();
    } catch (_err) {
      // Safe ignore
    }

    try {
      this.bindVoiceEvents();
      await ExpoSpeechRecognitionModule.start({
        lang,
        interimResults: true,
        continuous: true,
        volumeChangeEventOptions: { enabled: true, intervalMillis: 200 },
      });
      this.updateState('LISTENING');
    } catch (err: any) {
      logger.error('Failed to start SpeechRecognition:', err);
      this.updateState('ERROR');
      this.notifyError(err.message || 'Failed to start speech recognition.');
      if (this.isContinuousMonitoring && Platform.OS !== 'android') {
        this.scheduleAutoRestart(1000);
      }
      throw err;
    }
  }

  /**
   * Stop speech recognition session
   */
  public async stopListening(): Promise<void> {
    logger.info('Stopping speech recognition session...');
    this.isContinuousMonitoring = false;
    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }
    try {
      await ExpoSpeechRecognitionModule.stop();
      this.updateState('PROCESSING');
    } catch (err) {
      logger.error('Error stopping SpeechRecognition:', err);
    }
  }

  /**
   * Cancel speech recognition session without saving results
   */
  public async cancelListening(): Promise<void> {
    logger.info('Cancelling speech recognition session...');
    this.isContinuousMonitoring = false;
    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }
    try {
      await ExpoSpeechRecognitionModule.abort();
      this.recognizedText = '';
      this.partialText = '';
      this.updateState('IDLE');
      this.notifyText();
    } catch (err) {
      logger.error('Error cancelling SpeechRecognition:', err);
    }
  }

  /**
   * Clean up all recognizer resources and listeners
   */
  public destroy(): void {
    logger.info('Destroying speech recognizer instance resources...');
    this.isContinuousMonitoring = false;
    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }
    this.clearSubscriptions();
    this.stateListeners.clear();
    this.textListeners.clear();
    this.volumeListeners.clear();
    this.errorListeners.clear();
    this.recognitionState = 'IDLE';
  }

  // ─── Observer Pattern Event Subscriptions ─────────────────────────────────

  public onStateChange(listener: (state: SpeechRecognitionState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.recognitionState);
    return () => this.stateListeners.delete(listener);
  }

  public onTextChange(listener: (text: string, partial: string) => void): () => void {
    this.textListeners.add(listener);
    listener(this.recognizedText, this.partialText);
    return () => this.textListeners.delete(listener);
  }

  public onVolumeChange(listener: (volume: number) => void): () => void {
    this.volumeListeners.add(listener);
    return () => this.volumeListeners.delete(listener);
  }

  public onError(listener: (error: string | null) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  private updateState(state: SpeechRecognitionState): void {
    this.recognitionState = state;
    this.stateListeners.forEach(l => l(state));
  }

  private notifyText(): void {
    this.textListeners.forEach(l => l(this.recognizedText, this.partialText));
  }

  private notifyError(err: string | null): void {
    this.errorListeners.forEach(l => l(err));
  }
}

export const voiceRecognitionService = VoiceRecognitionService.getInstance();
