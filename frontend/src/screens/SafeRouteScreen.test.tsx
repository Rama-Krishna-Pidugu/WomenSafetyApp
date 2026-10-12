jest.mock("../services/liveLocationSharing", () => ({
  startLiveLocationSharing: jest.fn().mockResolvedValue("https://example.com/track"),
  stopLiveLocationSharing: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../services/sosNativeService", () => ({
  sendSilentSms: jest.fn().mockResolvedValue(true),
}));
jest.mock("../services/contactStorageService", () => ({
  contactStorageService: {
    getStoredEmergencyContacts: jest.fn().mockResolvedValue([{ name: "Mom", phone: "+919999999999" }]),
  },
}));
jest.mock("../modules/location/services/locationService", () => ({
  locationService: {
    getCurrentLocation: jest.fn().mockResolvedValue(null),
    startLocationTracking: jest.fn(),
    stopLocationTracking: jest.fn(),
    calculateDistanceKm: jest.fn().mockReturnValue(3.4),
    calculateETA: jest.fn().mockReturnValue(14),
    isInsideGeofence: jest.fn().mockReturnValue(true),
  },
}));
jest.mock("../modules/location/services/safeRouteService", () => ({
  safeRouteService: {
    fetchNearbySafePlaces: jest.fn(),
    fetchSafeRoutes: jest.fn(),
  },
}));
jest.mock("../modules/safetyMode/services/placeSearchService", () => ({
  searchDestinations: jest.fn(),
  getRecentDestinations: jest.fn().mockResolvedValue([]),
  rememberDestination: jest.fn().mockResolvedValue(undefined),
  reverseGeocodeOsm: jest.fn().mockResolvedValue(null),
}));

import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react-native";
import { SafeRouteScreen } from "./SafeRouteScreen";
import { startLiveLocationSharing, stopLiveLocationSharing } from "../services/liveLocationSharing";
import { sendSilentSms } from "../services/sosNativeService";
import { safeRouteService } from "../modules/location/services/safeRouteService";
import {
  searchDestinations,
  getRecentDestinations,
  rememberDestination,
} from "../modules/safetyMode/services/placeSearchService";

const mockedStart = startLiveLocationSharing as jest.Mock;
const mockedStop = stopLiveLocationSharing as jest.Mock;
const mockedSendSms = sendSilentSms as jest.Mock;

const mockedPlaces = safeRouteService.fetchNearbySafePlaces as jest.Mock;
const mockedRoutes = safeRouteService.fetchSafeRoutes as jest.Mock;

const mockedSearchDestinations = searchDestinations as jest.Mock;
const mockedGetRecent = getRecentDestinations as jest.Mock;
const mockedRemember = rememberDestination as jest.Mock;

beforeEach(() => {
  mockedPlaces.mockResolvedValue({ places: [], source: "unavailable" });
  mockedRoutes.mockResolvedValue(null);
  mockedSearchDestinations.mockResolvedValue([]);
  mockedGetRecent.mockResolvedValue([]);
  mockedRemember.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("SafeRouteScreen — live location wiring", () => {
  it("starts live location sharing via liveLocationSharing when navigation starts", async () => {
    await render(<SafeRouteScreen state="results" />);

    fireEvent.press(screen.getByText("Start Safe Navigation"));

    await waitFor(() => expect(mockedStart).toHaveBeenCalled());
  });

  it("sends the tracking SMS when autoSendSms is on (the default)", async () => {
    await render(<SafeRouteScreen state="results" />);

    fireEvent.press(screen.getByText("Start Safe Navigation"));

    await waitFor(() => expect(mockedSendSms).toHaveBeenCalled());
  });

  it("skips the SMS when autoSendSms is switched off", async () => {
    await render(<SafeRouteScreen state="results" />);

    await fireEvent.press(screen.getByText(/Zone Settings/));
    await fireEvent(screen.getByTestId("autoSendSmsSwitch"), "valueChange", false);
    await fireEvent.press(screen.getByText("Save & Apply Settings"));

    fireEvent.press(screen.getByText("Start Safe Navigation"));

    await waitFor(() => expect(mockedStart).toHaveBeenCalled());
    expect(mockedSendSms).not.toHaveBeenCalled();
  });

  it("stops live location sharing when navigation ends", async () => {
    await render(<SafeRouteScreen state="results" />);

    fireEvent.press(screen.getByText("Start Safe Navigation"));
    await waitFor(() => expect(mockedStart).toHaveBeenCalled());

    fireEvent.press(screen.getByText("End Navigation"));

    await waitFor(() => expect(mockedStop).toHaveBeenCalled());
  });
});

describe("SafeRouteScreen - live safe places and ranked routes", () => {
  const places = [
    { id: "police:1", kind: "police", name: "Cubbon Park Police", lat: 12.98, lng: 77.6, distanceM: 656, formattedDistance: "656 m" },
    { id: "pharmacy:2", kind: "pharmacy", name: "Night Pharmacy", lat: 12.97, lng: 77.59, distanceM: 900, formattedDistance: "900 m" },
  ];
  const routes = [
    {
      id: "rt1", label: "Safest route", detail: "13 safe facilities nearby", risk: "low", score: 95.6,
      distanceM: 2286, durationS: 1833, poiCount: 13, detourRatio: 1.1, reasons: [],
      points: [[12.9716, 77.5946], [12.98, 77.6]],
    },
    {
      id: "rt2", label: "Faster route", detail: "Few facilities", risk: "high", score: 31,
      distanceM: 1900, durationS: 1500, poiCount: 1, detourRatio: 1, reasons: [],
      points: [[12.9716, 77.5946], [12.979, 77.601]],
    },
  ];

  it("shows live police reference point and ranked road routes with safety scores", async () => {
    mockedPlaces.mockResolvedValue({ places, source: "overpass" });
    mockedRoutes.mockResolvedValue({ routes, source: "osrm" });

    await render(<SafeRouteScreen state="results" />);

    expect(await screen.findByText("Cubbon Park Police")).toBeTruthy();
    expect(await screen.findByText("Safest route", {}, { timeout: 3000 })).toBeTruthy();
    expect(screen.getByText("Low risk")).toBeTruthy();
    expect(screen.getByText("High risk")).toBeTruthy();
    expect(screen.getByText(/Safety score 96\/100/)).toBeTruthy();
    expect(mockedRoutes).toHaveBeenCalledWith(
      expect.objectContaining({ destination: { latitude: 12.98, longitude: 77.6 } })
    );
  });

  it("falls back to a labelled straight-line card when road routing is unavailable", async () => {
    mockedPlaces.mockResolvedValue({ places, source: "device" });

    await render(<SafeRouteScreen state="results" />);

    expect(await screen.findByText(/Straight-line path/, {}, { timeout: 3000 })).toBeTruthy();
  });
});

describe("SafeRouteScreen — destination search & OpenStreetMap integration", () => {
  const mockPlaces = [
    {
      id: "dest-1",
      name: "Indiranagar Metro Station",
      address: "100 Feet Rd, Bengaluru",
      lat: 12.9784,
      lng: 77.6408,
    },
    {
      id: "dest-2",
      name: "MG Road Metro",
      address: "MG Road, Bengaluru",
      lat: 12.9756,
      lng: 77.6066,
    },
  ];

  it("opens destination search when tapping search entry bar", async () => {
    await render(<SafeRouteScreen state="results" />);

    fireEvent.press(screen.getByTestId("btn-open-search"));

    expect(await screen.findByTestId("safe-route-search-input")).toBeTruthy();
    expect(screen.getByText("Pick destination on OpenStreetMap")).toBeTruthy();
  });

  it("searches destinations and renders results list", async () => {
    mockedSearchDestinations.mockResolvedValue(mockPlaces);

    await render(<SafeRouteScreen state="search" />);

    const input = screen.getByTestId("safe-route-search-input");
    fireEvent.changeText(input, "Indiranagar");

    expect(await screen.findByText("Indiranagar Metro Station")).toBeTruthy();
    expect(screen.getByText("MG Road Metro")).toBeTruthy();
    expect(mockedSearchDestinations).toHaveBeenCalledWith("Indiranagar", undefined);
  });

  it("selects a destination, updates the results screen, remembers destination, and generates safe routes", async () => {
    mockedSearchDestinations.mockResolvedValue(mockPlaces);
    mockedRoutes.mockResolvedValue({
      source: "osrm",
      routes: [
        {
          id: "route-dest-1",
          label: "Safest route to Indiranagar",
          detail: "Well lit route",
          risk: "low",
          score: 92,
          distanceM: 4200,
          durationS: 720,
          poiCount: 15,
          detourRatio: 1.05,
          reasons: [],
          points: [
            [12.9716, 77.5946],
            [12.9784, 77.6408],
          ],
        },
      ],
    });

    await render(<SafeRouteScreen state="search" />);

    const input = screen.getByTestId("safe-route-search-input");
    fireEvent.changeText(input, "Indiranagar");

    const item = await screen.findByText("Indiranagar Metro Station");
    fireEvent.press(item);

    // Screen should return to results view with active destination card
    const card = await screen.findByTestId("active-destination-card");
    expect(card).toBeTruthy();
    expect(screen.getAllByText("Indiranagar Metro Station").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("CHOSEN DESTINATION")).toBeTruthy();
    expect(mockedRemember).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Indiranagar Metro Station", lat: 12.9784, lng: 77.6408 })
    );

    // Should fetch safe routes for the selected destination
    await waitFor(() =>
      expect(mockedRoutes).toHaveBeenCalledWith(
        expect.objectContaining({
          destination: { latitude: 12.9784, longitude: 77.6408 },
          destinationName: "Indiranagar Metro Station",
        })
      )
    );
  });

  it("clears chosen destination and reverts to live location sharing view", async () => {
    mockedSearchDestinations.mockResolvedValue(mockPlaces);

    await render(<SafeRouteScreen state="search" />);

    fireEvent.changeText(screen.getByTestId("safe-route-search-input"), "Indiranagar");
    const item = await screen.findByText("Indiranagar Metro Station");
    fireEvent.press(item);

    expect(await screen.findByTestId("active-destination-card")).toBeTruthy();

    // Tap clear destination
    fireEvent.press(screen.getByTestId("btn-clear-destination"));

    // Destination card should be gone, search bar should be back
    await waitFor(() => expect(screen.queryByTestId("active-destination-card")).toBeNull());
    expect(screen.getByTestId("btn-open-search")).toBeTruthy();
  });

  it("displays helpful error message when destination search fails and allows retrying", async () => {
    mockedSearchDestinations.mockRejectedValueOnce(new Error("Network connection error"));

    await render(<SafeRouteScreen state="search" />);

    fireEvent.changeText(screen.getByTestId("safe-route-search-input"), "Koramangala");

    expect(await screen.findByTestId("search-error-box")).toBeTruthy();
    expect(screen.getByText("Network connection error")).toBeTruthy();

    // Retry search
    mockedSearchDestinations.mockResolvedValueOnce(mockPlaces);
    fireEvent.press(screen.getByTestId("btn-retry-search"));

    expect(await screen.findByText("Indiranagar Metro Station")).toBeTruthy();
  });

  it("displays no destinations found when search returns empty results", async () => {
    mockedSearchDestinations.mockResolvedValue([]);

    await render(<SafeRouteScreen state="search" />);

    fireEvent.changeText(screen.getByTestId("safe-route-search-input"), "NonExistentPlaceXYZ");

    expect(await screen.findByTestId("no-results-box")).toBeTruthy();
    expect(screen.getByText("No destinations found")).toBeTruthy();
  });
});
