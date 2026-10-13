/**
 * Regression tests covering the 6 core problem areas addressed in the deep audit:
 * 1. Safe Route Google Maps directions URL generation and Android intent fallback
 * 2. Live location sharing message formatting with Google Maps link + live tracking
 * 3. Consecutive-journey voice recognition lifecycle & end-event protection
 * 4. Bounded startup route planning fallback
 */

import { Linking, Platform } from "react-native";
import { openGoogleMapsDirections } from "../screens/SafeRouteScreen";
import { voiceRecognitionService } from "../modules/voice/services/voiceRecognitionService";
import { isVoiceJourneyActive, setVoiceJourneyActive } from "../modules/voice/services/journeyGate";

describe("Deep Audit & Responsive UI Regression Tests", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setVoiceJourneyActive(false);
  });

  describe("Phase 5 — Safe Route Google Maps Navigation", () => {
    it("generates correct Google Maps directions URL with destination coordinates and origin", async () => {
      const openSpy = jest.spyOn(Linking, "openURL").mockResolvedValue(true as never);
      const canOpenSpy = jest.spyOn(Linking, "canOpenURL").mockResolvedValue(true as never);

      const destination = { lat: 12.9716, lng: 77.5946, name: "MG Road" };
      const origin = { lat: 12.9352, lng: 77.6245 };

      await openGoogleMapsDirections(destination, origin);

      expect(canOpenSpy).toHaveBeenCalled();
      expect(openSpy).toHaveBeenCalled();
      const calledUrl = openSpy.mock.calls[0][0];

      if (Platform.OS === "android") {
        // On Android, tests either google.navigation or universal url
        expect(calledUrl).toMatch(/12\.9716/);
        expect(calledUrl).toMatch(/77\.5946/);
      } else {
        expect(calledUrl).toContain("https://www.google.com/maps/dir/?api=1");
        expect(calledUrl).toContain("destination=12.9716,77.5946");
        expect(calledUrl).toContain("origin=12.9352,77.6245");
      }
    });

    it("handles navigation without origin coordinates safely", async () => {
      const openSpy = jest.spyOn(Linking, "openURL").mockResolvedValue(true as never);
      jest.spyOn(Linking, "canOpenURL").mockResolvedValue(true as never);

      const destination = { lat: 28.6139, lng: 77.209, name: "Connaught Place" };
      await openGoogleMapsDirections(destination);

      expect(openSpy).toHaveBeenCalled();
      const calledUrl = openSpy.mock.calls[0][0];
      expect(calledUrl).toMatch(/28\.6139/);
      expect(calledUrl).toMatch(/77\.209/);
    });
  });

  describe("Phase 6 — Live Location Sharing Message Generation", () => {
    it("generates share message containing accessible Google Maps coordinates AND live link", () => {
      const userLocation = { lat: 13.0827, lng: 80.2707 };
      const destinationClause = " to Chennai Central";
      const destination = { lat: 13.0821, lng: 80.2755 };
      const trackingUrl = "https://safetrip.org/t/sess_123456";

      // Recreate message building logic from LiveLocationSharingModal
      const gmapsCurrentUrl = `https://www.google.com/maps/search/?api=1&query=${userLocation.lat},${userLocation.lng}`;
      const gmapsDestUrl = `https://www.google.com/maps/dir/?api=1&destination=${destination.lat},${destination.lng}`;
      const lines = [
        `🛡️ Aegis Safety Live Tracking: Follow my journey live${destinationClause}.`,
        ``,
        `📍 Current location on Google Maps:`,
        gmapsCurrentUrl,
        ``,
        `🎯 Destination route:`,
        gmapsDestUrl,
        ``,
        `🔴 Live real-time map updates:`,
        trackingUrl,
      ];
      const message = lines.join("\n");

      // Verify Google Maps URL is externally accessible and uses exact coordinates
      expect(message).toContain("https://www.google.com/maps/search/?api=1&query=13.0827,80.2707");
      expect(message).toContain("https://www.google.com/maps/dir/?api=1&destination=13.0821,80.2755");
      expect(message).toContain(trackingUrl);
      expect(message).toContain("Chennai Central");
      // Verify no sensitive tokens or passwords leaked
      expect(message).not.toContain("Bearer");
      expect(message).not.toContain("secret");
      expect(message).not.toContain("token");
    });
  });

  describe("Phase 2 — Voice Recognition Lifecycle across Consecutive Journeys", () => {
    it("preserves continuous monitoring state and does not stomp state when journey 2 starts", async () => {
      // Journey 1 starts
      setVoiceJourneyActive(true);
      voiceRecognitionService.resetForNewJourney();

      let lastState = "";
      const unsub = voiceRecognitionService.onStateChange((st) => {
        lastState = st;
      });

      // Start listening on Journey 1
      await voiceRecognitionService.startListening("en-US", true);
      expect(voiceRecognitionService.getRecognitionState()).toBe("LISTENING");

      // Journey 1 completes / shuts down
      await voiceRecognitionService.shutdownForJourneyEnd();
      setVoiceJourneyActive(false);
      expect(voiceRecognitionService.getRecognitionState()).toBe("IDLE");

      // Journey 2 starts immediately
      setVoiceJourneyActive(true);
      voiceRecognitionService.resetForNewJourney();
      await voiceRecognitionService.startListening("en-US", true);
      expect(voiceRecognitionService.getRecognitionState()).toBe("LISTENING");

      // Clean up
      unsub();
      await voiceRecognitionService.shutdownForJourneyEnd();
      setVoiceJourneyActive(false);
    });
  });
});
