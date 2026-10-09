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

import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react-native";
import { SafeRouteScreen } from "./SafeRouteScreen";
import { startLiveLocationSharing, stopLiveLocationSharing } from "../services/liveLocationSharing";
import { sendSilentSms } from "../services/sosNativeService";
import { safeRouteService } from "../modules/location/services/safeRouteService";

const mockedStart = startLiveLocationSharing as jest.Mock;
const mockedStop = stopLiveLocationSharing as jest.Mock;
const mockedSendSms = sendSilentSms as jest.Mock;

const mockedPlaces = safeRouteService.fetchNearbySafePlaces as jest.Mock;
const mockedRoutes = safeRouteService.fetchSafeRoutes as jest.Mock;

beforeEach(() => {
  mockedPlaces.mockResolvedValue({ places: [], source: "unavailable" });
  mockedRoutes.mockResolvedValue(null);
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
