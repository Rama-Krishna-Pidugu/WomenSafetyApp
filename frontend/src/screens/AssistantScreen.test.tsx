import { render, screen, cleanup, fireEvent } from "@testing-library/react-native";
import { Linking } from "react-native";
import { AssistantScreen } from "./AssistantScreen";
import {
  getSosCountdownState,
  __resetSosCountdownStore,
} from "../modules/safetyMode/sosCountdownStore";

afterEach(() => {
  cleanup();
});

describe("AssistantScreen", () => {
  it("renders assistant header", async () => {
    await render(<AssistantScreen />);
    expect(screen.getByText("Ask Aegis")).toBeTruthy();
  });

  it("renders welcome state with greeting when no messages", async () => {
    await render(<AssistantScreen />);
    expect(screen.getByText("How can I help you?")).toBeTruthy();
  });

  it("renders suggestion chips on welcome screen", async () => {
    await render(<AssistantScreen />);
    expect(screen.getByText("Safe Route")).toBeTruthy();
    expect(screen.getByText("Nearby Police")).toBeTruthy();
    expect(screen.getByText("Emergency Help")).toBeTruthy();
  });
});

describe("AssistantScreen distress banner", () => {
  beforeEach(() => __resetSosCountdownStore());

  it("shows Start SOS / Start Safe Journey / Call 112 on a distress phrase and starts nothing by itself", async () => {
    const onStartJourney = jest.fn();
    await render(<AssistantScreen onStartJourney={onStartJourney} />);
    expect(screen.queryByText("Are you in danger?")).toBeNull();

    await fireEvent.press(screen.getByText("Emergency Help"));
    expect(await screen.findByText("Are you in danger?")).toBeTruthy();
    expect(screen.getByText("Start SOS")).toBeTruthy();
    expect(screen.getByText("Start Safe Journey")).toBeTruthy();
    expect(screen.getByText("Call 112")).toBeTruthy();
    expect(getSosCountdownState().visible).toBe(false);

    await fireEvent.press(screen.getByText("Start Safe Journey"));
    expect(onStartJourney).toHaveBeenCalled();
  });

  it("Start SOS opens the cancellable SOS countdown", async () => {
    await render(<AssistantScreen />);
    await fireEvent.press(screen.getByText("Emergency Help"));
    await fireEvent.press(screen.getByText("Start SOS"));
    expect(getSosCountdownState()).toMatchObject({ visible: true, source: "BUTTON" });
  });

  it("Call 112 dials 112", async () => {
    const spy = jest.spyOn(Linking, "openURL").mockResolvedValue(true);
    await render(<AssistantScreen />);
    await fireEvent.press(screen.getByText("Emergency Help"));
    await fireEvent.press(screen.getByText("Call 112"));
    expect(spy).toHaveBeenCalledWith("tel:112");
    spy.mockRestore();
  });

  it("does not show the banner for ordinary questions", async () => {
    await render(<AssistantScreen />);
    await fireEvent.press(screen.getByText("Legal Rights"));
    expect(screen.queryByText("Are you in danger?")).toBeNull();
  });
});
