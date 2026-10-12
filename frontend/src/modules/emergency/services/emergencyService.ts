/**
 * Emergency Dispatch & Event Publisher Service
 * Handles emergency event broadcasting, dispatch status logging, and backend API synchronization.
 */

import { EmergencySource, EmergencyPayload, EmergencyResponse } from '../types/emergency.types';
import { apiClient } from '../../../api/apiClient';
import { API_ENDPOINTS } from '../../../api/apiEndpoints';
import { networkMonitor } from '../../../api/networkMonitor';
import { locationService } from '../../location/services/locationService';
import { logger } from '../../../utils/logger';
import { getCachedProfile } from '../../../services/profileService';
import { isRetryableSyncError } from '../../../services/syncErrors';

export type { EmergencySource, EmergencyPayload, EmergencyResponse };

export class EmergencyService {
  private static instance: EmergencyService;
  private listeners: Array<(event: EmergencyResponse, history: EmergencyResponse[]) => void> = [];
  private history: EmergencyResponse[] = [];
  private lastEmergency: EmergencyResponse | null = null;

  private constructor() {
    logger.info('EmergencyService initialized.');
  }

  public static getInstance(): EmergencyService {
    if (!EmergencyService.instance) {
      EmergencyService.instance = new EmergencyService();
    }
    return EmergencyService.instance;
  }

  public async triggerEmergency(
    source: EmergencySource,
    payload: Partial<EmergencyPayload>
  ): Promise<EmergencyResponse> {
    logger.info(`🚨 Emergency Triggered! Source: [${source}]`, { userId: payload.userId, keyword: payload.detectedKeyword });

    let locationData = payload.location;
    if (!locationData) {
      try {
        const liveLoc = await locationService.getCurrentLocation();
        if (liveLoc) {
          locationData = {
            latitude: liveLoc.coordinates.latitude,
            longitude: liveLoc.coordinates.longitude,
            address: liveLoc.address?.formattedAddress || 'Location unavailable',
          };
        }
      } catch (err) {
        logger.warn('Failed to acquire live GPS for emergency trigger:', err);
      }
    }

    // The backend only accepts an SOS for the caller's own users.id: use the cached profile's id when the
    // caller did not pass one, and never fabricate a placeholder id.
    const userId = payload.userId ?? getCachedProfile()?.id;
    if (!userId) {
      logger.warn('[EmergencyService] No user id available — skipping the backend dispatch.');
    }

    const fullPayload: EmergencyPayload = {
      userId: userId ?? '',
      timestamp: payload.timestamp || new Date().toISOString(),
      source,
      // Never invent coordinates: with no GPS fix the alert goes out without a position.
      location: locationData,
      detectedKeyword: payload.detectedKeyword,
      recognizedText: payload.recognizedText,
      confidence: payload.confidence,
      language: payload.language,
      pressType: payload.pressType,
      connectedDevice: payload.connectedDevice,
      audioClipUri: payload.audioClipUri,
      batteryLevel: payload.batteryLevel ?? undefined,
      journeyId: payload.journeyId,
      contacts: payload.contacts,
    };

    const response: EmergencyResponse = {
      success: true,
      emergencyId: `emg_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
      source,
      timestamp: fullPayload.timestamp,
      payload: fullPayload,
      status: 'DISPATCHED',
    };

    // Store locally immediately so UI can react
    this.lastEmergency = response;
    this.history.unshift(response);
    this.notifyListeners(response);

    // Map to the backend SOSIncidentCreate contract (/emergency/sos/trigger)
    const sosTriggerBody = {
      user_id: fullPayload.userId,
      trigger_type: source,
      latitude: fullPayload.location?.latitude,
      longitude: fullPayload.location?.longitude,
      notes: fullPayload.detectedKeyword || fullPayload.recognizedText || undefined,
    };

    // POST to backend — queue offline only for failures that can succeed later (network, 5xx, auth hiccups)
    if (!userId) {
      response.status = 'QUEUED_OFFLINE';
      return response;
    }
    try {
      await apiClient.post(API_ENDPOINTS.EMERGENCY_SOS_TRIGGER, sosTriggerBody);
      logger.info('🚨 Emergency alert dispatched to backend successfully.');
    } catch (err) {
      if (isRetryableSyncError(err)) {
        logger.warn('[EmergencyService] Backend dispatch failed — queuing for retry:', err);
        response.status = 'QUEUED_OFFLINE';
        await networkMonitor.queueOfflineRequest('EMERGENCY_ALERT', API_ENDPOINTS.EMERGENCY_SOS_TRIGGER, sosTriggerBody);
      } else {
        // The server understood and refused (e.g. 403/422): retrying can never succeed and would loop forever.
        logger.error('[EmergencyService] Backend rejected the dispatch — not retrying:', err);
        response.status = 'FAILED';
      }
    }

    return response;
  }

  public onEmergencyEvent(
    listener: (event: EmergencyResponse, history: EmergencyResponse[]) => void
  ): () => void {
    this.listeners.push(listener);
    if (this.lastEmergency) {
      listener(this.lastEmergency, this.history);
    }
    return () => {
      this.listeners = this.listeners.filter(l => l !== listener);
    };
  }

  public getHistory(): EmergencyResponse[] {
    return [...this.history];
  }

  public getLastEmergency(): EmergencyResponse | null {
    return this.lastEmergency;
  }

  public clearHistory(): void {
    this.history = [];
    this.lastEmergency = null;
    logger.info('Emergency history cleared.');
  }

  private notifyListeners(event: EmergencyResponse): void {
    this.listeners.forEach(l => l(event, [...this.history]));
  }
}

export const emergencyService = EmergencyService.getInstance();
