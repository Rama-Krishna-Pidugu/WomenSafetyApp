/**
 * voiceDistressGate.ts — pure confirmation gate for voice distress matches.
 *
 * High-confidence matches (>= HIGH_CONFIDENCE_MATCH: exact phrase or whole-word containment)
 * fire immediately. Weaker matches need a second matching observation within confirmWindowMs
 * before they may start the SOS countdown. Even then the user still gets a cancellable countdown.
 */

import { HIGH_CONFIDENCE_MATCH } from '../voice/utils/keywordMatcher';

export type GateDecision = 'trigger' | 'pending' | 'ignore';

export interface VoiceMatch {
  detected: boolean;
  confidence: number;
}

export class VoiceDistressGate {
  private pendingSince: number | null = null;

  constructor(private readonly confirmWindowMs: number = 10_000) {}

  observe(match: VoiceMatch, now: number): GateDecision {
    if (!match.detected) {
      if (this.pendingSince !== null && now - this.pendingSince > this.confirmWindowMs) {
        this.pendingSince = null;
      }
      return 'ignore';
    }
    if (match.confidence >= HIGH_CONFIDENCE_MATCH) {
      this.pendingSince = null;
      return 'trigger';
    }
    if (this.pendingSince !== null && now - this.pendingSince <= this.confirmWindowMs) {
      this.pendingSince = null;
      return 'trigger';
    }
    this.pendingSince = now;
    return 'pending';
  }

  reset(): void {
    this.pendingSince = null;
  }
}
