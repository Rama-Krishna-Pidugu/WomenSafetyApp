import { render, screen, cleanup, fireEvent } from "@testing-library/react-native";

const mockRespond = jest.fn();
jest.mock("../modules/safetyMode/services/journeyService", () => ({
  journeyService: { respondToPrompt: (...a: unknown[]) => mockRespond(...a) },
}));
jest.mock("../modules/location/services/nearbyPlacesService", () => ({
  nearbyPlacesService: {
    findNearbyPoliceStations: jest.fn().mockResolvedValue([]),
    findNearbyPoliceStationsWithStatus: jest.fn().mockResolvedValue({ places: [], status: "SUCCESS" }),
    findNearbyHospitals: jest.fn().mockResolvedValue([]),
    findNearbyHospitalsWithStatus: jest.fn().mockResolvedValue({ places: [], status: "SUCCESS" }),
    formatPoliceResponse: jest.fn().mockReturnValue(""),
    formatHospitalResponse: jest.fn().mockReturnValue(""),
  },
}));
jest.mock("../hooks/useEmergencyContacts", () => ({
  useEmergencyContacts: () => ({ contacts: [] }),
}));
jest.mock("../context/JourneyContext", () => {
  // Stable object identity across renders, like the real context state.
  const value = {
    emergencyActive: false,
    latestEmergencyEvent: null,
    endJourney: jest.fn(),
    startJourney: jest.fn(),
    isJourneyActive: true,
    currentJourney: {
      journeyId: "j1",
      state: "ACTIVE",
      startedAt: new Date().toISOString(),
      locationHistory: [],
      emergencyEvents: [],
      config: { destination: { name: "Home", address: "100 Ft Road" }, transport: "cab", contacts: [] },
      monitoring: {
        destination: { name: "Home", lat: 12.9, lng: 77.7 },
        route: [
          [12.9, 77.6],
          [12.9, 77.7],
        ],
        plannedEtaMs: Date.now() + 20 * 60000,
        trackingUrl: "https://x/t/abc",
        thresholds: { corridor_m: 120, off_route_hold_s: 45, stationary_min: 5, eta_grace_min: 10, snooze_min: 10 },
        routeState: "off_route",
        distanceToDestinationM: 4200,
        distanceToRouteM: 310,
        gpsLost: false,
        snoozedUntil: null,
        stage: 1,
        prompt: { stage: 1, deadlineMs: Date.now() + 40000, reason: "Off the planned route" },
        lastFix: { lat: 12.902, lng: 77.65, accuracy: 9, ts: Date.now() },
        queuedCalls: 2,
      },
    },
  };
  return { useJourney: () => value };
});

import { JourneyActiveScreen } from "./SafetyModeScreens";

afterEach(() => {
  cleanup();
  mockRespond.mockClear();
});

describe("JourneyActiveScreen live journey UI", () => {
  it("shows route status, ETA and a threshold-aware summary", async () => {
    await render(<JourneyActiveScreen />);
    expect(screen.getByTestId("journey-status")).toBeTruthy();
    expect(screen.getByText(/Off route \(310 m away\)/)).toBeTruthy();
    expect(screen.getByText(/stray over 120 m from your route for 45 s/)).toBeTruthy();
    expect(screen.getByText(/2 update\(s\) waiting for a connection/)).toBeTruthy();
  });

  it("shows the Are you OK? prompt and wires the three answers", async () => {
    await render(<JourneyActiveScreen />);
    expect(screen.getByText("Are you OK?")).toBeTruthy();
    await fireEvent.press(screen.getByText("I'm fine"));
    expect(mockRespond).toHaveBeenLastCalledWith("FINE");
    await fireEvent.press(screen.getByText("I'm stopping here (10 min)"));
    expect(mockRespond).toHaveBeenLastCalledWith("SNOOZE");
    await fireEvent.press(screen.getByText("Help"));
    expect(mockRespond).toHaveBeenLastCalledWith("HELP");
  });
});
