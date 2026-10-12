import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react-native";
import { IncomingCallScreen } from "./IncomingCallScreen";
import { soundService } from "../services/soundService";

jest.mock("../services/soundService", () => ({
  soundService: {
    playRingtone: jest.fn().mockResolvedValue(undefined),
    stopRingtone: jest.fn().mockResolvedValue(undefined),
    playVoice: jest.fn().mockResolvedValue(undefined),
    stopVoice: jest.fn().mockResolvedValue(undefined),
    getIsRinging: jest.fn().mockReturnValue(true),
    getIsVoiceActive: jest.fn().mockReturnValue(false),
  },
}));

jest.mock("../services/fakeCallService", () => ({
  fakeCallService: {
    getConfig: jest.fn().mockResolvedValue({
      callerName: "Mom",
      phoneNumber: "+91 98765 43210",
      ringtone: "Marimba",
      vibrate: true,
      autoPlayVoice: true,
      delayMinutes: 0,
      delaySeconds: 0,
      enabled: true,
    }),
  },
}));

jest.mock("../services/fakeCallLogger", () => ({

  fakeCallLogger: {
    startNewSession: jest.fn(() => "test-session"),
    getActiveSessionId: jest.fn(() => "test-session"),
    setSessionId: jest.fn(),
    clearSession: jest.fn(),
    logScheduled: jest.fn().mockResolvedValue(true),
    logCountdownStarted: jest.fn().mockResolvedValue(true),
    logCancelled: jest.fn().mockResolvedValue(true),
    logIncomingDisplayed: jest.fn().mockResolvedValue(true),
    logAnswered: jest.fn().mockResolvedValue(true),
    logEnded: jest.fn().mockResolvedValue(true),
    logAudioStarted: jest.fn().mockResolvedValue(true),
    logAudioFailed: jest.fn().mockResolvedValue(true),
  },
}));

describe("IncomingCallScreen", () => {

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("renders caller name, phone number, and realistic call controls", async () => {
    render(<IncomingCallScreen />);

    await waitFor(() => {
      expect(screen.getByText("Mom")).toBeTruthy();
    });

    expect(screen.getByText("Incoming call")).toBeTruthy();
    expect(screen.getByText("Mobile • +91 98765 43210")).toBeTruthy();
    expect(screen.getByText("Decline")).toBeTruthy();
    expect(screen.getByText("Answer")).toBeTruthy();
  });

  it("plays configured ringtone when ringing", async () => {
    render(<IncomingCallScreen routeParams={{ ringtone: "Classic" }} />);

    await waitFor(() => {
      expect(soundService.playRingtone).toHaveBeenCalledWith("Classic");
    });
  });

  it("transitions to active call and starts conversation on Answer", async () => {
    render(<IncomingCallScreen />);

    await waitFor(() => {
      expect(screen.getByText("Answer")).toBeTruthy();
    });

    fireEvent.press(screen.getByLabelText("Answer Call"));

    await waitFor(() => {
      expect(soundService.stopRingtone).toHaveBeenCalled();
      expect(soundService.playVoice).toHaveBeenCalledWith("Mom");
      expect(screen.getByText("End Call")).toBeTruthy();
    });
  });

  it("stops audio and invokes onEnd on Decline", async () => {
    const onEndMock = jest.fn();
    render(<IncomingCallScreen onEnd={onEndMock} />);

    await waitFor(() => {
      expect(screen.getByText("Decline")).toBeTruthy();
    });

    fireEvent.press(screen.getByLabelText("Decline Call"));

    await waitFor(() => {
      expect(soundService.stopRingtone).toHaveBeenCalled();
      expect(soundService.stopVoice).toHaveBeenCalled();
      expect(onEndMock).toHaveBeenCalled();
    });
  });
});
