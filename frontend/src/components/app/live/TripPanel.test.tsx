import React from "react";
import { Alert, Linking, View } from "react-native";
import { render, screen, fireEvent, cleanup } from "@testing-library/react-native";
import { TripBody, TripHeader, type TripViewModel } from "./TripPanel";

const base: TripViewModel = {
  name: "Priya Sharma",
  mode: "live",
  isSos: false,
  statusLine: "On the way · Arriving 18:40 · 12 min · 3.4 km",
  pillText: "Live · updated 3s ago",
  destinationName: "Home",
  progressPercent: 40,
  batteryLevel: 55,
  speedKmh: 21,
  phone: "+919876543210",
  lat: 12.9,
  lng: 77.6,
};

afterEach(async () => {
  await cleanup();
  jest.restoreAllMocks();
});

describe("TripHeader", () => {
  it("shows the status line and live pill", async () => {
    await render(<TripHeader vm={base} />);
    expect(screen.getByText("Priya Sharma")).toBeTruthy();
    expect(screen.getByText(base.statusLine)).toBeTruthy();
    expect(screen.getByText("Live · updated 3s ago")).toBeTruthy();
    expect(screen.queryByText("Call 112")).toBeNull();
  });

  it("shows big SOS call buttons", async () => {
    const open = jest.spyOn(Linking, "openURL").mockResolvedValue(true as never);
    await render(<TripHeader vm={{ ...base, isSos: true, statusLine: "🚨 SOS - needs help" }} />);
    expect(screen.getByText("🚨 SOS - needs help")).toBeTruthy();
    await fireEvent.press(screen.getByLabelText("Call 112"));
    expect(open).toHaveBeenCalledWith("tel:112");
    await fireEvent.press(screen.getByLabelText("Call Priya Sharma"));
    expect(open).toHaveBeenCalledWith("tel:+919876543210");
  });
});

describe("TripBody", () => {
  it("sender sees Sharing with + confirmed Stop sharing", async () => {
    const onStop = jest.fn();
    const alert = jest.spyOn(Alert, "alert").mockImplementation((_t, _m, buttons) => {
      buttons?.find((b) => b.text === "Stop sharing")?.onPress?.();
    });
    await render(
      <View>
        <TripBody vm={base} role="sender" sharedWith={[{ id: "1", name: "Amma" }]} onShareLink={jest.fn()} onStopSharing={onStop} />
      </View>
    );
    expect(screen.getByText("Sharing with")).toBeTruthy();
    expect(screen.getByText("Amma")).toBeTruthy();
    expect(screen.getByText("55%")).toBeTruthy();
    await fireEvent.press(screen.getByLabelText("Stop sharing"));
    expect(alert).toHaveBeenCalled();
    expect(onStop).toHaveBeenCalled();
  });

  it("viewer has no stop button and disables Call without a number", async () => {
    await render(
      <View>
        <TripBody vm={{ ...base, phone: undefined }} role="viewer" onShareLink={jest.fn()} />
      </View>
    );
    expect(screen.queryByLabelText("Stop sharing")).toBeNull();
    expect(screen.getByLabelText("Call (number not shared)").props.accessibilityState.disabled).toBe(true);
  });
});
