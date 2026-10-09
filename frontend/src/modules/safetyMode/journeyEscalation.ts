/**
 * journeyEscalation.ts — pure staged-escalation state machine.
 *
 *   Stage 1: vibrate + "Are you OK?" prompt (prompt_timeout_s)
 *   Stage 2: unanswered prompt, or a 2nd distinct strong signal while stage 1 is open
 *            -> POST /journeys/{id}/escalate stage=2 + device SMS, second prompt
 *   Stage 3: still no answer, "Help", impact, or voice distress -> SOS countdown -> triggerSOS
 *
 * The machine only emits Effects; journeyService performs them. Clock is injected.
 */

import { Signal, SignalType, STRONG_SIGNALS } from './journeyMonitor';
import { JourneyThresholds, DEFAULT_JOURNEY_THRESHOLDS } from './journeyThresholds';

export type PromptResponse = 'FINE' | 'SNOOZE' | 'HELP';

export type EscalationEffect =
  | { type: 'SHOW_PROMPT'; stage: 1 | 2; timeoutS: number; reason: string }
  | { type: 'HIDE_PROMPT' }
  | { type: 'ESCALATE_STAGE2'; reason: string }
  | { type: 'START_SOS_COUNTDOWN'; reason: string; countdownS: number }
  | { type: 'SNOOZE'; ms: number }
  | { type: 'RESPONSE_LOGGED'; response: PromptResponse };

/** Signals that never escalate on their own; they only count in combination. */
const SIGNAL_WINDOW_MS = 5 * 60_000;

export class EscalationMachine {
  stage: 0 | 1 | 2 | 3 = 0;
  private th: JourneyThresholds;
  private promptDeadline: number | null = null;
  private recent: Array<{ type: SignalType; ts: number }> = [];
  private quietUntil = 0;
  private reason = '';

  constructor(thresholds: Partial<JourneyThresholds> = {}) {
    this.th = { ...DEFAULT_JOURNEY_THRESHOLDS, ...thresholds } as JourneyThresholds;
  }

  setThresholds(t: Partial<JourneyThresholds>): void {
    this.th = { ...this.th, ...t };
  }

  isPromptOpen(): boolean {
    return this.promptDeadline !== null;
  }

  getPromptDeadline(): number | null {
    return this.promptDeadline;
  }

  reset(): void {
    this.stage = 0;
    this.promptDeadline = null;
    this.recent = [];
  }

  onSignal(sig: Signal, now: number): EscalationEffect[] {
    if (this.stage === 3) return [];
    // GPS_LOST/RUNNING/SUDDEN_STOP are weak: they only escalate in combination with another signal.
    if (sig.type === 'ARRIVED' || sig.type === 'REROUTE_NEEDED') return [];

    this.recent = this.recent.filter((r) => now - r.ts <= SIGNAL_WINDOW_MS);
    this.recent.push({ type: sig.type, ts: sig.ts });

    // Immediate stage 3: voice distress and device impact.
    if (sig.type === 'VOICE_DISTRESS' || sig.type === 'IMPACT') {
      return this.goStage3(sig.type === 'IMPACT' ? 'Possible fall or impact detected' : 'Voice distress detected');
    }

    const strong = new Set(this.recent.filter((r) => STRONG_SIGNALS.has(r.type)).map((r) => r.type));
    const all = new Set(this.recent.map((r) => r.type));
    const reason = describe(sig.type);

    if (this.stage === 0) {
      if (now < this.quietUntil) return [];
      const trigger = strong.size >= 1 || all.size >= 2;
      if (!trigger) return [];
      this.reason = reason;
      return this.openPrompt(1, now, reason);
    }

    if (this.stage === 1 && strong.size >= 2 && STRONG_SIGNALS.has(sig.type)) {
      this.reason = reason;
      return this.goStage2(now, `${reason} (multiple warning signs)`);
    }
    return [];
  }

  respond(response: PromptResponse, now: number): EscalationEffect[] {
    if (this.stage === 0 || this.stage === 3) return [];
    const out: EscalationEffect[] = [{ type: 'RESPONSE_LOGGED', response }, { type: 'HIDE_PROMPT' }];
    if (response === 'HELP') {
      return [...out, ...this.goStage3('You asked for help')];
    }
    this.stage = 0;
    this.promptDeadline = null;
    this.recent = [];
    if (response === 'SNOOZE') {
      const ms = this.th.snooze_min * 60_000;
      this.quietUntil = now + ms;
      out.push({ type: 'SNOOZE', ms });
    } else {
      this.quietUntil = now + this.th.fine_cooldown_s * 1000;
    }
    return out;
  }

  tick(now: number): EscalationEffect[] {
    if (this.promptDeadline === null || now < this.promptDeadline) return [];
    if (this.stage === 1) {
      return [{ type: 'HIDE_PROMPT' }, ...this.goStage2(now, this.reason || 'No response to safety check-in')];
    }
    if (this.stage === 2) {
      return [{ type: 'HIDE_PROMPT' }, ...this.goStage3('No response to second safety check-in')];
    }
    return [];
  }

  private openPrompt(stage: 1 | 2, now: number, reason: string): EscalationEffect[] {
    this.stage = stage;
    this.promptDeadline = now + this.th.prompt_timeout_s * 1000;
    return [{ type: 'SHOW_PROMPT', stage, timeoutS: this.th.prompt_timeout_s, reason }];
  }

  private goStage2(now: number, reason: string): EscalationEffect[] {
    return [{ type: 'ESCALATE_STAGE2', reason }, ...this.openPrompt(2, now, reason)];
  }

  private goStage3(reason: string): EscalationEffect[] {
    this.stage = 3;
    this.promptDeadline = null;
    return [
      { type: 'HIDE_PROMPT' },
      { type: 'START_SOS_COUNTDOWN', reason, countdownS: this.th.sos_countdown_s },
    ];
  }
}

function describe(type: SignalType): string {
  switch (type) {
    case 'OFF_ROUTE':
      return 'Off the planned route';
    case 'MOVING_AWAY':
      return 'Moving away from the destination';
    case 'STATIONARY':
      return 'Stopped away from the destination';
    case 'ETA_OVERDUE':
      return 'Journey is overdue';
    case 'GPS_LOST':
      return 'GPS signal lost';
    case 'RUNNING':
      return 'Running detected';
    case 'SUDDEN_STOP':
      return 'Sudden stop detected';
    default:
      return 'Unusual activity';
  }
}
