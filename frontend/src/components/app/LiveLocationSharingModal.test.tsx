import React from "react";
import { render, screen, cleanup } from "@testing-library/react-native";
import { LiveLocationSharingModal } from "./LiveLocationSharingModal";

jest.mock("../../hooks/useEmergencyContacts", () => ({
  useEmergencyContacts: () => ({
    contacts: [
      { id: "c1", name: "Amma", relation: "MOTHER", phone: "9999999999", initials: "AM" },
      { id: "c2", name: "Priya", relation: "SISTER", phone: "8888888888", initials: "PR" },
    ],
  }),
}));

jest.mock("../../services/liveLocationSharing", () => ({
  startLiveLocationSharing: jest.fn().mockResolvedValue("https://track.demo/123"),
  stopLiveLocationSharing: jest.fn().mockResolvedValue(undefined),
}));

afterEach(() => {
  cleanup();
});

describe("LiveLocationSharingModal", () => {
  it("renders sharing options and contacts correctly", async () => {
    await render(
      <LiveLocationSharingModal
        visible={true}
        onClose={jest.fn()}
        userLocation={{ lat: 12.9716, lng: 77.5946 }}
        destination={{ lat: 12.985, lng: 77.605 }}
        destinationName="Home"
      />
    );

    expect(screen.getByText("Share trip status")).toBeTruthy();
    expect(screen.getByText("Let people you trust follow your trip live.")).toBeTruthy();
    expect(screen.getByText("Sharing with")).toBeTruthy();
    expect(screen.getByText("Amma")).toBeTruthy();
    expect(screen.getByText("Start sharing")).toBeTruthy();
    expect(screen.getByText("1 hour")).toBeTruthy();
    expect(screen.getByText("Until arrival")).toBeTruthy();
    expect(screen.getByText("8 hours")).toBeTruthy();
    expect(screen.getByText("Share destination")).toBeTruthy();
  });

  it("renders active sharing state when isAlreadySharing is true", async () => {
    await render(
      <LiveLocationSharingModal
        visible={true}
        onClose={jest.fn()}
        userLocation={{ lat: 12.9716, lng: 77.5946 }}
        destination={{ lat: 12.985, lng: 77.605 }}
        destinationName="Home"
        isAlreadySharing={true}
      />
    );

    expect(screen.getByText("Live location is being shared")).toBeTruthy();
    expect(screen.getByText("Stop sharing")).toBeTruthy();
  });
});
