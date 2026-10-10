/**
 * sosCountdownStore.ts — app-wide cancellable SOS countdown that non-UI code can request
 * (voice distress, journey escalation). The overlay itself is rendered by <SosCountdownHost />,
 * mounted once in RootStack, so the countdown appears over whichever screen is open.
 *
 * When the countdown finishes the host's fire handler starts the SOS flow (navigating to the SOS
 * screen with the trigger source, which calls triggerSOS(source)). If no host is mounted
 * (e.g. background), we fall back to calling triggerSOS(source) directly so SOS is never lost.
 */

import type { SOSTriggerSource } from '../../services/sosOrchestratorService';

export interface SosCountdownState {
  visible: boolean;
  source: SOSTriggerSource;
  durationSecs: number;
  reason: string;
}

type Listener = (s: SosCountdownState) => void;
/** Return false when the SOS screen could not be opened (e.g. navigator not ready): the store then triggers directly. */
type FireHandler = (source: SOSTriggerSource) => boolean | void;

const HIDDEN: SosCountdownState = { visible: false, source: 'VOICE', durationSecs: 5, reason: '' };

let state: SosCountdownState = HIDDEN;
let onCancelCb: (() => void) | undefined;
let onFireCb: (() => void) | undefined;
let fireHandler: FireHandler | null = null;
const listeners = new Set<Listener>();

function set(next: SosCountdownState): void {
  state = next;
  listeners.forEach((l) => {
    try {
      l(state);
    } catch {
      /* listener errors must not break SOS */
    }
  });
}

export function getSosCountdownState(): SosCountdownState {
  return state;
}

export function subscribeSosCountdown(l: Listener): () => void {
  listeners.add(l);
  l(state);
  return () => listeners.delete(l);
}

export function registerSosFireHandler(h: FireHandler | null): void {
  fireHandler = h;
}

/** Returns false when a countdown is already running. */
export function requestSosCountdown(opts: {
  source: SOSTriggerSource;
  durationSecs?: number;
  reason?: string;
  onFire?: () => void;
  onCancel?: () => void;
}): boolean {
  if (state.visible) return false;
  onCancelCb = opts.onCancel;
  onFireCb = opts.onFire;
  set({
    visible: true,
    source: opts.source,
    durationSecs: opts.durationSecs ?? 5,
    reason: opts.reason ?? '',
  });
  return true;
}

export function cancelSosCountdown(): void {
  if (!state.visible) return;
  const cb = onCancelCb;
  onCancelCb = undefined;
  onFireCb = undefined;
  set({ ...state, visible: false });
  cb?.();
}

export async function fireSosCountdown(): Promise<void> {
  if (!state.visible) return;
  const { source } = state;
  const cb = onFireCb;
  onCancelCb = undefined;
  onFireCb = undefined;
  set({ ...state, visible: false });
  try {
    cb?.();
  } catch {
    /* ignore */
  }
  if (fireHandler) {
    let handled: boolean | void = false;
    try {
      handled = fireHandler(source);
    } catch {
      handled = false;
    }
    if (handled !== false) return;
  }
  // Lazy require: keeps the heavy SOS pipeline out of screens that only request a countdown.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { triggerSOS } = require('../../services/sosOrchestratorService');
  await triggerSOS(source);
}

/** Test helper. */
export function __resetSosCountdownStore(): void {
  state = HIDDEN;
  onCancelCb = undefined;
  onFireCb = undefined;
  fireHandler = null;
  listeners.clear();
}
