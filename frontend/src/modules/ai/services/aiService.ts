/**
 * Unified AI Service Orchestrator
 * Connects Chat, Voice, and Emergency intent parsing with real GPS nearby places,
 * Google Gemini AI, and resilient local safety guidance.
 */

import { AIMessage, AIConversationSession, AIQueryOptions, AISafetyIntent } from '../types/ai.types';
import { createAIMessage, createConversationSession } from '../models/ai.models';
import { intentAnalyzer, containsPhrase } from '../utils/aiIntentAnalyzer';
import { buildSystemPrompt } from '../utils/aiPromptBuilder';
import { geminiService, type AIChatHistoryItem } from './geminiService';
import { conversationRepository } from '../repositories/conversationRepository';
import { locationService } from '../../location/services/locationService';
import { nearbyPlacesService } from '../../location/services/nearbyPlacesService';
import { logger } from '../../../utils/logger';

export class AIService {
  private static instance: AIService;

  private constructor() {
    logger.info('[AIService] Initialized.');
  }

  public static getInstance(): AIService {
    if (!AIService.instance) {
      AIService.instance = new AIService();
    }
    return AIService.instance;
  }

  /**
   * Process incoming user chat query or speech transcript
   */
  public async processUserQuery(
    userId: string,
    userText: string,
    options?: AIQueryOptions
  ): Promise<{ session: AIConversationSession; assistantMessage: AIMessage; distressDetected: boolean }> {
    logger.info(`[AIService] Processing query: "${userText}" (Source: ${options?.source || 'CHAT'})...`);

    let session = await conversationRepository.getSession(userId);
    if (!session) {
      session = createConversationSession(userId);
    }

    const intentAnalysis = intentAnalyzer.analyzeIntent(userText);
    const intent: AISafetyIntent = intentAnalysis.intent;
    const lower = userText.toLowerCase().trim();
    // Whole-word/phrase matching: 'fir' must not match 'first', 'cop' must not match 'copy'.
    const has = (phrase: string) => containsPhrase(lower, phrase);

    // RULE: chat is informational ONLY. A distress phrase never sends SMS, calls or contact
    // notifications from here; the UI shows [Start SOS] [Start Safe Journey] [Call 112] and the
    // user must tap. We only report the flag back to the caller.
    const distressDetected = intentAnalysis.requiresImmediateEmergencyDispatch;
    if (distressDetected) {
      logger.warn('[AIService] Distress phrase in chat: showing safety actions (nothing is sent automatically).');
    }

    // Conversation so far (before this message), sent to the AI so replies keep context.
    const history: AIChatHistoryItem[] = session.messages
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content && m.content.trim())
      .slice(-10)
      .map((m) => ({ role: m.role as 'user' | 'assistant', text: m.content.slice(0, 2000) }));

    const userMsg = createAIMessage('user', userText, intent);
    session.messages.push(userMsg);

    let aiResponseText: string = '';
    let suggestedActions: string[] = [];
    let customDirectionsUrl: string | undefined;

    // ── 1. Emergency Dispatch Intent ─────────────────────────────────────────
    if (
      (intent === 'EMERGENCY' && !has('first aid')) ||
      lower === 'emergency' ||
      lower === 'emergency help' ||
      has('sos') ||
      has('save me') ||
      (has('attack') && !has('heart attack') && !has('panic attack') && !has('asthma attack')) ||
      (has('in danger') && !has('first aid'))
    ) {
      aiResponseText = `EMERGENCY SUPPORT\n\nStay calm — you are not alone.\n\nNothing has been sent to your contacts. Use the buttons below: Start SOS (5-second cancellable countdown), Start Safe Journey, or Call 112.\n\nMove toward a well-lit, populated public area if you can. Dial 112 for police or 108 for ambulance immediately.`;
      suggestedActions = ['Call 112', 'Start Safety Journey', 'Share Location'];
    }

    // ── 2. Being Followed / Threat / Unsafe Natural Language Guidance ─────────
    else if (
      has('following me') ||
      has('being followed') ||
      has('someone is following') ||
      has('think someone is following') ||
      has('followed') ||
      has('feel unsafe') ||
      has('feels unsafe') ||
      has('i am scared') ||
      has('am scared') ||
      has('threatening') ||
      has('threat') ||
      has('stalker') ||
      has('stalking') ||
      has('cab driver') ||
      has('taxi driver') ||
      has('auto driver') ||
      has('suspicious') ||
      lower === 'safety guidance' ||
      (intent === 'SAFETY_GUIDANCE' && !(has('route') || has('routes')) && !(has('direction') || has('directions')) && !has('location') && !has('where am i'))
    ) {
      aiResponseText = `SAFETY GUIDANCE\n\nIf you think someone is following you or you feel unsafe:\n\n1. Move toward a crowded, well-lit public place.\n2. Do not go directly home or into isolated lanes.\n3. Enter an open shop, hotel, hospital, or safe public building.\n4. Share your live location with someone you trust.\n5. Call 112 if you feel threatened or in immediate danger.\n\nIf you are travelling, start Safety Journey so Aegis can monitor your route and emergency voice keywords in the background.`;
      suggestedActions = ['Start Safety Journey', 'Nearby Police', 'Share Location', 'Call 112'];
    }

    // ── 3. Real Nearby Police Station Discovery ──────────────────────────────
    else if (
      intent === 'POLICE_LOOKUP' ||
      has('police') ||
      has('cop') ||
      has('thana') ||
      lower === 'nearby police' ||
      lower === 'nearest police'
    ) {
      const liveLoc = await locationService.getCurrentLocation();
      const coords = liveLoc?.coordinates || null;
      const address = liveLoc?.address?.formattedAddress;
      const result = await nearbyPlacesService.findNearbyPoliceStationsWithStatus(coords);
      aiResponseText = nearbyPlacesService.formatPoliceResponse(
        result.places,
        address,
        coords || undefined,
        result.status,
        result.fallbackMapsUrl
      );
      suggestedActions = ['Call 112', 'Directions', 'Share Location'];
      if (result.places.length > 0) {
        customDirectionsUrl = result.places[0].directionsUrl;
      } else if (result.fallbackMapsUrl) {
        customDirectionsUrl = result.fallbackMapsUrl;
      }
    }

    // ── 4. Real Nearby Hospital Discovery ────────────────────────────────────
    else if (
      intent === 'HOSPITAL_LOOKUP' ||
      has('hospital') ||
      has('doctor') ||
      has('clinic') ||
      has('ambulance') ||
      lower === 'nearby hospital'
    ) {
      const liveLoc = await locationService.getCurrentLocation();
      const coords = liveLoc?.coordinates || null;
      const address = liveLoc?.address?.formattedAddress;
      const result = await nearbyPlacesService.findNearbyHospitalsWithStatus(coords);
      aiResponseText = nearbyPlacesService.formatHospitalResponse(
        result.places,
        address,
        coords || undefined,
        result.status,
        result.fallbackMapsUrl
      );
      suggestedActions = ['Call 108', 'First Aid', 'Directions'];
      if (result.places.length > 0) {
        customDirectionsUrl = result.places[0].directionsUrl;
      } else if (result.fallbackMapsUrl) {
        customDirectionsUrl = result.fallbackMapsUrl;
      }
    }

    // ── 5. Directions Request ────────────────────────────────────────────────
    else if (lower === 'directions' || has('get directions') || has('show directions')) {
      const liveLoc = await locationService.getCurrentLocation();
      if (!liveLoc) {
        aiResponseText = `DIRECTIONS & NAVIGATION

I can't get your location right now. Turn on location services and try again.`;
      } else {
        const coords = liveLoc.coordinates;
        const places = await nearbyPlacesService.findNearbyPoliceStations(coords);
        const targetPlace = places[0];

        if (targetPlace) {
          aiResponseText = `DIRECTIONS & NAVIGATION

Destination:
${targetPlace.name}

Distance:
${targetPlace.formattedDistance}

Location:
${targetPlace.address}

Tap [Directions] below to open turn-by-turn navigation in Google Maps.`;
          customDirectionsUrl = targetPlace.directionsUrl;
        } else {
          const address = liveLoc.address?.formattedAddress || 'your current location';
          aiResponseText = `DIRECTIONS & NAVIGATION

Current Location:
${address}

Tap [Directions] below to open live maps from your current location.`;
          customDirectionsUrl = `https://maps.google.com/?q=${coords.latitude},${coords.longitude}`;
        }
      }
      suggestedActions = ['Directions', 'Nearby Police', 'Call 112'];
    }

    // ── 6. Safe Route Guidance ───────────────────────────────────────────────
    else if (has('safe route') || lower === 'safe route' || has('route')) {
      const liveLoc = await locationService.getCurrentLocation();
      const where = liveLoc?.address?.formattedAddress
        ? `Current Location:
${liveLoc.address.formattedAddress}

`
        : `I can't read your location right now, so I can't check roads around you.

`;
      aiResponseText = `SAFE ROUTE NAVIGATION

${where}General guidance (I can't verify lighting on specific roads):
• Prefer main roads with traffic and open shops.
• Avoid unlit side streets and shortcuts after dark.
• Keep a trusted contact updated on your progress.

Recommended Action:
Start a Safety Mode journey to enable live GPS tracking, route-deviation checks and your contacts' updates.`;
      suggestedActions = ['Start Safety Journey', 'Nearby Police', 'Share Location'];
    }

    // ── 7. Share Location ───────────────────────────────────────────────────
    else if (has('share location') || has('share my location') || has('where am i') || has('my location')) {
      const liveLoc = await locationService.getCurrentLocation();
      if (!liveLoc) {
        aiResponseText = `LOCATION SHARING

I can't get your location right now. Turn on location services and try again. You can still start Safety Journey once location is available.`;
      } else {
        const { latitude, longitude } = liveLoc.coordinates;
        const address = liveLoc.address?.formattedAddress || 'Address unavailable';
        aiResponseText = `LOCATION SHARING

Current Coordinates (from your device GPS):
${latitude.toFixed(5)}, ${longitude.toFixed(5)}

Location:
${address}

Start Safety Journey to share a live tracking link with your emergency contacts.`;
      }
      suggestedActions = ['Start Safety Journey', 'Nearby Police', 'Call 112'];
    }

    // ── 8. First Aid ────────────────────────────────────────────────────────
    else if (intent === 'FIRST_AID' || has('first aid') || has('cpr')) {
      aiResponseText = `FIRST AID GUIDANCE\n\n1. Ensure Safety:\nMove the person to a safe, sheltered position away from danger.\n\n2. Active Bleeding:\nApply firm, direct pressure with a clean cloth.\n\n3. Unconsciousness / Breathing Issues:\nKeep airway open, do not move head if neck injury is suspected.\n\nEmergency Helpline: Dial 108 for immediate medical ambulance dispatch.`;
      suggestedActions = ['Call Ambulance', 'CPR Steps', 'Nearby Hospital'];
    }

    // ── 9. Legal Rights ─────────────────────────────────────────────────────
    else if (intent === 'LEGAL' || has('legal') || has('zero fir') || has('rights')) {
      aiResponseText = `LEGAL RIGHTS & SUPPORT\n\n• Zero FIR:\nYou can file an FIR at any police station in India, regardless of jurisdiction or where the incident occurred.\n\n• Free Legal Aid & Counseling:\nNational Commission for Women (NCW) 24/7 Helpline: 7827-170-170\nWomen Helpline: 1091`;
      suggestedActions = ['Call NCW Helpline', 'Nearby Police', 'Legal Rights'];
    }

    // ── 10. General Conversational Queries (Gemini AI with Local Fallback) ───
    if (!aiResponseText) {
      if (geminiService.isConfigured()) {
        try {
          const liveLoc = await locationService.getCurrentLocation();
          const locationCtx = liveLoc ? {
            gps: {
              latitude: liveLoc.coordinates.latitude,
              longitude: liveLoc.coordinates.longitude,
              address: liveLoc.address?.formattedAddress || 'unknown',
            },
          } : undefined;
          const systemPrompt = buildSystemPrompt(intent, locationCtx);
          aiResponseText = await geminiService.generateResponse(
            userText,
            intent,
            systemPrompt,
            locationCtx
              ? { lat: locationCtx.gps.latitude, lng: locationCtx.gps.longitude, address: locationCtx.gps.address }
              : undefined,
            history
          );
        } catch (geminiErr) {
          logger.info('[AIService] Gemini unavailable, using domain safety guidance.');
        }
      }
    }

    // Fallback: Rich domain safety response (Never generic introduction)
    if (!aiResponseText) {
      aiResponseText = this.getOfflineFallbackResponse(intent, userText);
    }

    if (suggestedActions.length === 0) {
      suggestedActions = this.getSuggestedActionsForIntent(intent);
    }

    const assistantMsg = createAIMessage('assistant', aiResponseText, intent, {
      locationContext: options?.locationContext,
      suggestedActions,
      directionsUrl: customDirectionsUrl,
    });

    session.messages.push(assistantMsg);
    await conversationRepository.saveSession(session);

    return { session, assistantMessage: assistantMsg, distressDetected };
  }

  /**
   * Process automatic distress keyword detection from Voice recognition stream
   */
  public async processEmergencyKeyword(
    userId: string,
    detectedKeyword: string,
    recognizedText: string
  ): Promise<{ session: AIConversationSession; assistantMessage: AIMessage }> {
    logger.warn(`[AIService] Handling confirmed emergency keyword: "${detectedKeyword}"...`);

    let session = await conversationRepository.getSession(userId);
    if (!session) {
      session = createConversationSession(userId);
    }

    const userText = (recognizedText && recognizedText.trim()) || detectedKeyword || 'Help';
    const userMsg = createAIMessage('user', userText, 'EMERGENCY', {
      detectedKeyword,
    });
    session.messages.push(userMsg);

    const aiResponseText = `EMERGENCY SUPPORT\n\nEmergency keyword "${detectedKeyword}" detected.\nStay in a safe, populated area if possible.\nUse Start SOS to alert your contacts, or call 112. Nothing has been sent automatically.`;

    const assistantMsg = createAIMessage('assistant', aiResponseText, 'EMERGENCY', {
      detectedKeyword,
      suggestedActions: ['Call 112', 'Start Safety Journey', 'Share Location'],
    });

    session.messages.push(assistantMsg);
    await conversationRepository.saveSession(session);

    return { session, assistantMessage: assistantMsg };
  }

  public async getSession(userId: string): Promise<AIConversationSession> {
    const session = await conversationRepository.getSession(userId);
    if (session) return session;
    const newSession = createConversationSession(userId);
    await conversationRepository.saveSession(newSession);
    return newSession;
  }

  public async clearHistory(userId: string): Promise<AIConversationSession> {
    await conversationRepository.clearSession(userId);
    const newSession = createConversationSession(userId);
    await conversationRepository.saveSession(newSession);
    return newSession;
  }

  private getSuggestedActionsForIntent(intent: AISafetyIntent): string[] {
    switch (intent) {
      case 'POLICE_LOOKUP':
        return ['Call 112', 'Directions', 'Share Location'];
      case 'HOSPITAL_LOOKUP':
        return ['Call 108', 'First Aid', 'Directions'];
      case 'FIRST_AID':
        return ['Call Ambulance', 'CPR Steps', 'Nearby Hospital'];
      case 'LEGAL':
        return ['Call NCW Helpline', 'Nearby Police', 'Legal Rights'];
      case 'SAFETY_GUIDANCE':
        return ['Start Safety Journey', 'Nearby Police', 'Share Location'];
      case 'EMOTIONAL_SUPPORT':
        return ['Calm Me Down', 'Breathing Exercise', 'Call Contact'];
      default:
        return ['Safety Guidance', 'Nearby Police', 'Share Location'];
    }
  }

  private getOfflineFallbackResponse(intent: AISafetyIntent, _prompt: string): string {
    switch (intent) {
      case 'EMERGENCY':
        return 'EMERGENCY SUPPORT\n\nStay calm — you are not alone.\n\nMove to a well-lit, populated area if you can. Call 112 for police or 108 for an ambulance immediately. Use Start SOS to alert your contacts; nothing is sent automatically from chat.';

      case 'POLICE_LOOKUP':
        return 'POLICE INFORMATION\n\nI could not look up nearby stations right now.\n\nEmergency Helpline:\nDial 112 or 100 for instant police dispatch.';

      case 'HOSPITAL_LOOKUP':
        return 'HOSPITAL & MEDICAL AID\n\nI could not look up nearby hospitals right now.\n\nEmergency Ambulance:\nDial 108 or 102.';

      case 'FIRST_AID':
        return 'FIRST AID GUIDANCE\n\n1. Keep the person still and calm.\n2. If bleeding, apply firm direct pressure with a clean cloth.\n3. Do not move head or neck if spinal injury suspected.\n4. Call 108 if the situation is serious.';

      case 'LEGAL':
        return "LEGAL RIGHTS & ASSISTANCE\n\n• Zero FIR: You have the right to file an FIR at any police station in India regardless of jurisdiction.\n• National Commission for Women Helpline: 7827-170-170\n• Women Helpline: 1091";

      case 'SAFETY_GUIDANCE':
        return 'SAFETY GUIDANCE\n\n• Move to well-lit, busy public areas.\n• Keep a trusted emergency contact notified of your route.\n• Trust your instincts — if anything feels wrong, start Safety Journey for live background monitoring.';

      case 'EMOTIONAL_SUPPORT':
        return '💙 I am right here with you.\n\nTake a slow, deep breath. Count 5 things you can see around you. You are safe right now, and help is available whenever you need it.';

      default:
        return 'SAFETY GUIDANCE\n\nHere are the top safety steps you can take:\n\n1. Stay in well-lit, populated areas.\n2. Share your live location with trusted emergency contacts.\n3. Start Safety Journey for continuous background monitoring.\n4. Dial 112 immediately if you feel threatened.';
    }
  }
}

export const aiService = AIService.getInstance();
