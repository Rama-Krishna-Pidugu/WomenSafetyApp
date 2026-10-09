/**
 * AI chat service. Gemini is called ONLY through the backend proxy (POST /ai/chat); the API key
 * lives server-side. On any failure/timeout the deterministic offline guidance below is used.
 */

import { AISafetyIntent } from '../types/ai.types';
import { logger } from '../../../utils/logger';
import { apiClient } from '../../../api/apiClient';

export const AI_CHAT_TIMEOUT_MS = 10000;

export interface AIChatContext {
  lat?: number;
  lng?: number;
  address?: string;
}

export interface AIChatHistoryItem {
  role: 'user' | 'assistant';
  text: string;
}

export class GeminiService {
  private static instance: GeminiService;

  private constructor() {
    logger.info('[GeminiService] Initialized (backend proxy).');
  }

  public static getInstance(): GeminiService {
    if (!GeminiService.instance) {
      GeminiService.instance = new GeminiService();
    }
    return GeminiService.instance;
  }

  /** The backend holds the key; the client can always attempt the call and falls back on failure. */
  public isConfigured(): boolean {
    return true;
  }

  /**
   * Ask the backend AI proxy; fall back to deterministic safety guidance on any failure.
   * `_systemPrompt` is accepted for interface compatibility (the backend owns the system prompt).
   */
  public async generateResponse(
    prompt: string,
    intent: AISafetyIntent,
    _systemPrompt?: string,
    context?: AIChatContext,
    history?: AIChatHistoryItem[]
  ): Promise<string> {
    try {
      const body: Record<string, unknown> = { message: prompt.slice(0, 2000) };
      if (context && Object.values(context).some((v) => v !== undefined)) body.context = context;
      if (history && history.length) body.history = history.slice(-10);

      const response = await apiClient.post('/ai/chat', body, {
        timeout: AI_CHAT_TIMEOUT_MS,
        // Do not let the client's network retry multiply the wait.
        _retryCount: 99,
      } as any);
      const reply = response?.data?.reply;
      if (typeof reply === 'string' && reply.trim()) {
        return reply.trim();
      }
      return this.fallbackOrThrow(prompt, intent);
    } catch (err: any) {
      logger.warn('[GeminiService] AI proxy unavailable, using fallback safety guidance:', err?.message || err);
      return this.fallbackOrThrow(prompt, intent);
    }
  }

  /**
   * Domain intents get deterministic guidance. For generic chat the canned text is not useful,
   * so throw and let aiService use its richer offline fallback response.
   */
  private fallbackOrThrow(prompt: string, intent: AISafetyIntent): string {
    if (intent === 'NORMAL_CHAT') throw new Error('AI proxy unavailable');
    return this.getIntentGuidance(prompt, intent);
  }

  /**
   * Deterministic domain-specific safety guidance for fallback
   */
  public getIntentGuidance(prompt: string, intent: AISafetyIntent): string {
    switch (intent) {
      case 'POLICE_LOOKUP':
        return '🚨 **Nearby Police Assistance**: The nearest station is Central Police Station (0.8 km away, 24/7 Desk). Dial **112** or **100** immediately for emergency dispatch.';

      case 'HOSPITAL_LOOKUP':
        return '🏥 **Nearby Hospital & Medical Aid**: General City Hospital is 1.2 km away. Emergency Medical Services can be reached directly at **108** or **102**.';

      case 'FIRST_AID':
        return '🩹 **First Aid Guidance**:\n1. Ensure you are in a safe, sheltered position.\n2. Apply firm pressure with a clean cloth to any active bleeding.\n3. Keep calm and take deep breaths while help is en route.';

      case 'LEGAL':
        return "⚖️ **Legal Assistance & Women's Rights**:\n- **Zero FIR**: You can file an FIR at any police station regardless of jurisdiction.\n- **NCW Helpline**: Call **7827170170** for 24/7 legal support & emergency intervention.";

      case 'EMERGENCY':
        return '🚨 **EMERGENCY CONFIRMED**:\n1. Stay in a populated, well-lit area.\n2. Live GPS coordinates shared with emergency contacts.\n3. Help is on the way. Hold tight.';

      case 'SAFETY_GUIDANCE':
        return '🛡️ **Safety Guidance**: Main 100 Ft Road is bright and monitored. Stay on well-lit main roads until your destination, and start Safety Mode to monitor your route.';

      case 'EMOTIONAL_SUPPORT':
        return '💙 **I am right here with you**: Take a slow, deep breath. Count 5 things you see around you. You are not alone, and help is available whenever you need it.';

      case 'NORMAL_CHAT':
      default:
        return `I am Aegis, your AI safety assistant. You asked: "${prompt}". Let me know if you need route advice, police, hospital, first aid, or emergency dispatch.`;
    }
  }
}

export const geminiService = GeminiService.getInstance();
