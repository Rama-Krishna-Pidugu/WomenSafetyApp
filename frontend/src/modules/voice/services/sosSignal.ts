/**
 * SOS lifecycle signal (poll-free).
 *
 * The microphone is shared: while an SOS runs, the SOS video recorder records its own audio, so the
 * voice keyword listener must release the mic. The SOS orchestrator announces its lifecycle here and
 * the voice module reacts (see voiceRecognitionService). Kept dependency-free so any module can
 * import it without cycles.
 *
 * Wiring (sosOrchestratorService):
 *   - first line of triggerSOS():  notifySosStarted();
 *   - in cancelSOS():              notifySosEnded();
 * Both are idempotent.
 */

type Listener = () => void;

let sosActive = false;
const startedListeners = new Set<Listener>();
const endedListeners = new Set<Listener>();

function fire(set: Set<Listener>): void {
  Array.from(set).forEach((l) => {
    try {
      l();
    } catch {
      // a listener must never break the SOS pipeline
    }
  });
}

export function notifySosStarted(): void {
  if (sosActive) return;
  sosActive = true;
  fire(startedListeners);
}

export function notifySosEnded(): void {
  if (!sosActive) return;
  sosActive = false;
  fire(endedListeners);
}

export function isSosActive(): boolean {
  return sosActive;
}

export function onSosStarted(listener: Listener): () => void {
  startedListeners.add(listener);
  return () => {
    startedListeners.delete(listener);
  };
}

export function onSosEnded(listener: Listener): () => void {
  endedListeners.add(listener);
  return () => {
    endedListeners.delete(listener);
  };
}

/** Test helper: clears the active flag only (module subscriptions stay). */
export function __resetSosSignal(): void {
  sosActive = false;
}
