/**
 * chatDistress.ts — chat is informational only.
 *
 * Detects distress phrases in a chat message so the UI can show a banner with
 * [Start SOS] [Start Safe Journey] [Call 112]. Nothing is sent to contacts from here: the entry
 * written by logChatDistress() stays on the device (no message text, only a timestamp).
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { intentAnalyzer } from '../ai/utils/aiIntentAnalyzer';

export const CHAT_DISTRESS_LOG_KEY = '@aegis_chat_distress_log_v1';
const MAX_ENTRIES = 50;

const EXTRA_PHRASES = ['help me', 'save me', 'in danger', 'being attacked', 'someone is following', 'i am being followed'];

export function detectChatDistress(text: string): boolean {
  const t = (text ?? '').toLowerCase().trim();
  if (!t) return false;
  if (intentAnalyzer.analyzeIntent(t).requiresImmediateEmergencyDispatch) return true;
  return EXTRA_PHRASES.some((p) => t.includes(p));
}

export interface ChatDistressLogEntry {
  type: 'CHAT_DISTRESS_DETECTED';
  at: string;
}

/** Device-local only. Never sent to the backend or to contacts. */
export async function logChatDistress(now: Date = new Date()): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(CHAT_DISTRESS_LOG_KEY);
    const list: ChatDistressLogEntry[] = raw ? JSON.parse(raw) : [];
    list.push({ type: 'CHAT_DISTRESS_DETECTED', at: now.toISOString() });
    await AsyncStorage.setItem(CHAT_DISTRESS_LOG_KEY, JSON.stringify(list.slice(-MAX_ENTRIES)));
  } catch {
    /* best effort */
  }
}
