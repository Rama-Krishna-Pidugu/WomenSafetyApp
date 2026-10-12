/**
 * Journey gate: the microphone may only be used while a Safe Journey is active.
 * journeyService flips this; voiceRecognitionService refuses to listen when it is closed.
 * Dependency-free to avoid import cycles.
 */

let journeyActive = false;

export function setVoiceJourneyActive(active: boolean): void {
  journeyActive = active;
}

export function isVoiceJourneyActive(): boolean {
  return journeyActive;
}
