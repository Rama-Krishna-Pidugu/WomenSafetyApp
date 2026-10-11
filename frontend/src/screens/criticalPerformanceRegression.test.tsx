/**
 * Critical Performance & Regression Test Suite
 *
 * Covers:
 * 1. Single-tap journey start, loading state, permission continuation, duplicate-start prevention.
 * 2. Voice trigger fast keyword detection, transliterations, normalization, and local-only SOS dispatch.
 * 3. AI Assistant Nearby Police direct intent routing, Overpass POI parsing, unnamed stations,
 *    GPS failure, network timeout, and Google Maps search fallback.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react-native';
import { JourneyConsentScreen } from './SafetyModeScreens';
import { evaluateKeywordMatch, normalizeText } from '../modules/voice/utils/keywordMatcher';
import { intentAnalyzer } from '../modules/ai/utils/aiIntentAnalyzer';
import { nearbyPlacesService } from '../modules/location/services/nearbyPlacesService';
import { aiService } from '../modules/ai/services/aiService';
import { geminiService } from '../modules/ai/services/geminiService';
import { locationService } from '../modules/location/services/locationService';
import { journeyService } from '../modules/safetyMode/services/journeyService';
import { journeyApi } from '../modules/safetyMode/journeyApi';
import { safeRouteService } from '../modules/location/services/safeRouteService';
import { emergencyServicesService } from '../services/emergency/emergencyServicesService';

// Mocks
jest.mock('../modules/safetyMode/journeyApi');
jest.mock('../services/sosNativeService', () => ({
  sendSilentSms: jest.fn().mockResolvedValue(true),
}));
jest.mock('../services/sosOrchestratorService', () => ({
  triggerSOS: jest.fn().mockResolvedValue(true),
}));

describe('Problem 1: Start Monitored Journey Performance & Single-Tap UX', () => {
  it('renders loading state immediately when isStarting is true and disables button to prevent duplicate taps', async () => {
    const mockOnStart = jest.fn();
    const { getByText, getByTestId } = await render(
      <JourneyConsentScreen
        onStart={mockOnStart}
        isStarting={true}
      />
    );

    // The primary action button displays loading indicator with 'Please wait' and is disabled
    expect(getByText('Please wait')).toBeTruthy();
    const button = getByTestId('start-journey-button');
    expect(button.props.accessibilityState?.disabled).toBe(true);

    fireEvent.press(button);
    expect(mockOnStart).not.toHaveBeenCalled();
  });

  it('renders error banner with retry option when startup encounters an error', async () => {
    const mockRetry = jest.fn();
    const { getByText } = await render(
      <JourneyConsentScreen
        isStarting={false}
        errorMessage="Microphone permission required for safety monitoring"
        onRetry={mockRetry}
      />
    );

    expect(getByText('Microphone permission required for safety monitoring')).toBeTruthy();
    const retryBtn = getByText('Retry');
    expect(retryBtn).toBeTruthy();

    fireEvent.press(retryBtn);
    expect(mockRetry).toHaveBeenCalledTimes(1);
  });

  it('deduplicates concurrent startJourney calls through inFlightStartPromise mutex', async () => {
    const mockConfig = {
      destination: { name: 'Home', address: '100 Ft Rd', lat: 12.91, lng: 77.61 },
      transport: 'cab' as const,
      contacts: [],
    };

    (locationService.getCurrentLocation as jest.Mock) = jest.fn().mockResolvedValue({
      coordinates: { latitude: 12.91, longitude: 77.61, accuracy: 5 },
      timestamp: new Date().toISOString(),
    });
    (safeRouteService.fetchSafeRoutes as jest.Mock) = jest.fn().mockResolvedValue({
      routes: [{ id: 'r1', points: [[12.91, 77.61], [12.91, 77.62]], durationS: 600 }],
      source: 'osrm',
    });
    (journeyApi.start as jest.Mock) = jest.fn().mockResolvedValue({
      id: 'srv_123',
      status: 'ACTIVE',
      thresholds: { corridor_m: 150, off_route_hold_s: 45, prompt_timeout_s: 45 },
      tracking: { code: 'c123', url: 'https://x.example/t/123' },
    });

    // Launch two startJourney calls simultaneously
    const p1 = journeyService.startJourney(mockConfig, 'user-1');
    const p2 = journeyService.startJourney(mockConfig, 'user-1');

    const [res1, res2] = await Promise.all([p1, p2]);

    // Both promises resolve to the identical journey instance
    expect(res1).toBe(res2);
    expect(journeyApi.start).toHaveBeenCalledTimes(1);

    // Clean up
    journeyService.endJourney();
  });
});

describe('Problem 2: Voice Trigger & Emergency Keyword Matching Engine', () => {
  it('detects primary distress keywords in English, Hindi, and Telugu with high confidence', () => {
    const enResult = evaluateKeywordMatch('emergency', 'en-US');
    expect(enResult.detected).toBe(true);
    expect(enResult.keyword?.toLowerCase()).toBe('emergency');
    expect(enResult.confidence).toBeGreaterThanOrEqual(0.95);

    const hiResult = evaluateKeywordMatch('बचाओ', 'hi-IN');
    expect(hiResult.detected).toBe(true);
    expect(hiResult.keyword).toBe('बचाओ');
    expect(hiResult.confidence).toBeGreaterThanOrEqual(0.95);

    const teResult = evaluateKeywordMatch('సహాయం', 'te-IN');
    expect(teResult.detected).toBe(true);
    expect(teResult.keyword).toBe('సహాయం');
    expect(teResult.confidence).toBeGreaterThanOrEqual(0.95);
  });

  it('matches transliterated / Romanized Hindi and Telugu distress phrases across language settings', () => {
    // English locale receives Romanized Hindi "bachao" or "madad"
    const bachaoResult = evaluateKeywordMatch('bachao', 'en-US');
    expect(bachaoResult.detected).toBe(true);
    expect(bachaoResult.confidence).toBeGreaterThanOrEqual(0.95);

    const madadResult = evaluateKeywordMatch('madad karo', 'en-US');
    expect(madadResult.detected).toBe(true);
    expect(madadResult.confidence).toBeGreaterThanOrEqual(0.95);

    // Romanized Telugu "sahayam" or "kapadandi"
    const sahayamResult = evaluateKeywordMatch('sahayam', 'en-US');
    expect(sahayamResult.detected).toBe(true);
    expect(sahayamResult.confidence).toBeGreaterThanOrEqual(0.95);
  });

  it('normalizes punctuation, repeated spaces, and casing in partial/final speech transcripts', () => {
    expect(normalizeText('  EMERGENCY!!! ')).toBe('emergency');
    expect(normalizeText('Save me... please?')).toBe('save me please');
    expect(normalizeText('बचाओ! मदद करो...')).toBe('बचाओ मदद करो');

    const result = evaluateKeywordMatch('  HELP ME!!  ', 'en-US');
    expect(result.detected).toBe(true);
    expect(result.confidence).toBeGreaterThanOrEqual(0.95);
  });

  it('does not trigger high confidence on sub-word substrings ("helpful", "dangerous")', () => {
    const helpful = evaluateKeywordMatch('this is very helpful', 'en-US');
    // "helpful" contains "help", but whole-word containment fails
    expect(helpful.confidence).toBeLessThan(0.9);

    const dangerous = evaluateKeywordMatch('dangerous road', 'en-US');
    expect(dangerous.confidence).toBeLessThan(0.9);
  });
});

describe('Problem 3: AI Assistant Direct Intent Routing & Nearby Police Lookup', () => {
  it('classifies Nearby Police queries as POLICE_LOOKUP and First Aid as FIRST_AID without emergency collision', () => {
    const policeIntent = intentAnalyzer.analyzeIntent('Show me the nearest police station and contact number.');
    expect(policeIntent.intent).toBe('POLICE_LOOKUP');
    expect(policeIntent.requiresImmediateEmergencyDispatch).toBe(false);

    // First aid containing word "emergency" or "injuries" must not trigger EMERGENCY intent
    const firstAidIntent = intentAnalyzer.analyzeIntent('Give me basic first aid steps for common injuries and wounds.');
    expect(firstAidIntent.intent).toBe('FIRST_AID');
    expect(firstAidIntent.requiresImmediateEmergencyDispatch).toBe(false);

    const firstAidEmergencyWord = intentAnalyzer.analyzeIntent('first aid for an emergency');
    expect(firstAidEmergencyWord.intent).toBe('FIRST_AID');
    expect(firstAidEmergencyWord.requiresImmediateEmergencyDispatch).toBe(false);
  });

  it('bypasses Gemini AI and directly queries police stations for POLICE_LOOKUP', async () => {
    const generateSpy = jest.spyOn(geminiService, 'generateResponse');
    const mockCoords = { latitude: 12.9716, longitude: 77.5946 };

    (locationService.getCurrentLocation as jest.Mock) = jest.fn().mockResolvedValue({
      coordinates: mockCoords,
      address: { formattedAddress: 'Indiranagar 100 Ft Rd' },
    });

    jest.spyOn(nearbyPlacesService, 'findNearbyPoliceStationsWithStatus').mockResolvedValueOnce({
      places: [
        {
          id: 'p1',
          name: 'Indiranagar Police Station',
          kind: 'police',
          distanceKm: 0.5,
          formattedDistance: '500 m',
          address: '100 Ft Rd',
          latitude: 12.975,
          longitude: 77.598,
          phone: '112',
          directionsUrl: 'https://maps.google.com/?q=12.975,77.598',
        },
      ],
      status: 'SUCCESS',
    });

    const res = await aiService.processUserQuery('user-1', 'Show me the nearest police station and contact number.');

    expect(generateSpy).not.toHaveBeenCalled();
    expect(res.assistantMessage.content).toContain('Indiranagar Police Station');
    expect(res.assistantMessage.content).toContain('500 m');
    expect(res.assistantMessage.intent).toBe('POLICE_LOOKUP');
  });

  it('handles GPS failure honestly with status NO_GPS and Google Maps search fallback', async () => {
    const result = await nearbyPlacesService.findNearbyPoliceStationsWithStatus(null);
    expect(result.status).toBe('NO_GPS');
    expect(result.places).toEqual([]);
    expect(result.fallbackMapsUrl).toBe('https://www.google.com/maps/search/police+station');

    const formatted = nearbyPlacesService.formatPoliceResponse(result.places, undefined, undefined, result.status, result.fallbackMapsUrl);
    expect(formatted).toContain('GPS location is currently unavailable');
    expect(formatted).toContain('Fallback Maps Search');
    expect(formatted).toContain('https://www.google.com/maps/search/police+station');
  });

  it('handles Overpass network timeout with status NETWORK_ERROR and fallback Maps URL', async () => {
    jest.spyOn(emergencyServicesService, 'getNearbyServices').mockRejectedValueOnce(new Error('Overpass 504 Gateway Timeout'));

    const coords = { latitude: 12.9716, longitude: 77.5946 };
    const result = await nearbyPlacesService.findNearbyPoliceStationsWithStatus(coords);

    expect(result.status).toBe('NETWORK_ERROR');
    expect(result.places).toEqual([]);
    expect(result.fallbackMapsUrl).toContain('https://www.google.com/maps/search/police+station/@12.9716,77.5946');

    const formatted = nearbyPlacesService.formatPoliceResponse(result.places, 'Indiranagar', coords, result.status, result.fallbackMapsUrl);
    expect(formatted).toContain('Unable to retrieve police stations due to network timeout or offline connectivity');
    expect(formatted).toContain('Fallback Maps Search');
  });

  it('labels unnamed police stations gracefully as "Police Station (Unnamed facility)" without hallucinating', async () => {
    const coords = { latitude: 12.9716, longitude: 77.5946 };
    jest.spyOn(emergencyServicesService, 'getNearbyServices').mockResolvedValueOnce([
      {
        id: 'node-101',
        name: '',
        type: 'POLICE',
        latitude: 12.973,
        longitude: 77.596,
        distanceKm: 0.25,
        source: 'openstreetmap',
      },
    ]);

    const result = await nearbyPlacesService.findNearbyPoliceStationsWithStatus(coords);
    expect(result.status).toBe('SUCCESS');
    expect(result.places[0].name).toBe('Police Station (Unnamed facility)');

    const formatted = nearbyPlacesService.formatPoliceResponse(result.places, 'MG Road', coords, result.status);
    expect(formatted).toContain('Police Station (Unnamed facility)');
    expect(formatted).toContain('250 m');
  });
});
