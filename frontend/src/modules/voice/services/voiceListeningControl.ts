/**
 * Public control API for the voice listener's mic lifecycle.
 *
 *  - setVoiceJourneyActive(bool): open/close the "journey active" gate (journeyService only).
 *  - pauseVoiceListeningForSos(): release the mic NOW (keyword fired / SOS starting).
 *  - resumeVoiceListeningAfterSos(): resume only if the journey is still active.
 *
 * The voice module also subscribes to sosSignal itself, so the orchestrator only has to call
 * notifySosStarted()/notifySosEnded() (see sosSignal.ts).
 */

import { voiceRecognitionService } from './voiceRecognitionService';

export { setVoiceJourneyActive, isVoiceJourneyActive } from './journeyGate';

export function pauseVoiceListeningForSos(): Promise<void> {
  return voiceRecognitionService.pauseForSos();
}

export function resumeVoiceListeningAfterSos(): Promise<boolean> {
  return voiceRecognitionService.resumeAfterSos();
}

export function isVoiceListeningPausedForSos(): boolean {
  return voiceRecognitionService.isPausedForSos();
}
