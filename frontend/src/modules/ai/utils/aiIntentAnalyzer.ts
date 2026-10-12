/**
 * Intent Analyzer Engine
 * Analyzes incoming user messages / speech transcripts and classifies into 8 supported intents:
 * (NORMAL_CHAT, EMERGENCY, FIRST_AID, LEGAL, POLICE_LOOKUP, HOSPITAL_LOOKUP, SAFETY_GUIDANCE, EMOTIONAL_SUPPORT)
 *
 * CRITICAL RULE: AI model NEVER decides whether an emergency exists.
 * Emergency classification triggers EmergencyService dispatch immediately before querying AI.
 */

import { AISafetyIntent } from '../types/ai.types';
import { INTENT_KEYWORD_MAP } from '../constants/ai.constants';

export interface IntentAnalysisResult {
  intent: AISafetyIntent;
  confidence: number;
  requiresImmediateEmergencyDispatch: boolean;
}

/** Medical/figurative phrases that contain emergency words but are not an emergency. */
const NON_EMERGENCY_PHRASES = ['heart attack', 'panic attack', 'asthma attack', 'anxiety attack'];

/** Whole-word / whole-phrase match (so 'fir' does not match 'first', 'cop' does not match 'copy'). */
export function containsPhrase(text: string, phrase: string): boolean {
  const escaped = phrase
    .toLowerCase()
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\s+/g, '\\s+');
  return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, 'i').test(text);
}

export class IntentAnalyzer {
  private static instance: IntentAnalyzer;

  private constructor() {}

  public static getInstance(): IntentAnalyzer {
    if (!IntentAnalyzer.instance) {
      IntentAnalyzer.instance = new IntentAnalyzer();
    }
    return IntentAnalyzer.instance;
  }

  public analyzeIntent(text: string): IntentAnalysisResult {
    if (!text || !text.trim()) {
      return {
        intent: 'NORMAL_CHAT',
        confidence: 1.0,
        requiresImmediateEmergencyDispatch: false,
      };
    }

    let lower = text.toLowerCase();
    // 'heart attack' / 'panic attack' are not threats; keep their other words ('help me') intact.
    for (const p of NON_EMERGENCY_PHRASES) lower = lower.split(p).join(' ');

    // Specific domain intent priority: First Aid and Police check before generic emergency keyword collision
    if (containsPhrase(lower, 'first aid') || containsPhrase(lower, 'cpr')) {
      return {
        intent: 'FIRST_AID',
        confidence: 0.95,
        requiresImmediateEmergencyDispatch: false,
      };
    }

    if (containsPhrase(lower, 'police') || containsPhrase(lower, 'thana') || containsPhrase(lower, 'cop')) {
      return {
        intent: 'POLICE_LOOKUP',
        confidence: 0.95,
        requiresImmediateEmergencyDispatch: false,
      };
    }

    for (const [intentKey, keywords] of Object.entries(INTENT_KEYWORD_MAP)) {
      if ((keywords as readonly string[]).some(kw => containsPhrase(lower, kw))) {
        const intent = intentKey as AISafetyIntent;
        const isEmergency = intent === 'EMERGENCY';
        return {
          intent,
          confidence: 0.95,
          requiresImmediateEmergencyDispatch: isEmergency,
        };
      }
    }

    return {
      intent: 'NORMAL_CHAT',
      confidence: 0.8,
      requiresImmediateEmergencyDispatch: false,
    };
  }
}

export const intentAnalyzer = IntentAnalyzer.getInstance();
