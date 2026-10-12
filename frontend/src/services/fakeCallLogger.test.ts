import { fakeCallLogger } from "./fakeCallLogger";
import { apiClient } from "../api/apiClient";

jest.mock("../api/apiClient", () => ({
  apiClient: {
    post: jest.fn(),
  },
}));

describe("FakeCallLogger Service", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    fakeCallLogger.clearSession();
    // clear internal deduplication cache
    (fakeCallLogger as any).recentEvents.clear();
  });

  it("logs scheduled fake call event", async () => {
    (apiClient.post as jest.Mock).mockResolvedValueOnce({ data: { status: "success" } });

    const result = await fakeCallLogger.logScheduled("Mom", 30, "test-session-1");
    expect(result).toBe(true);
    expect(apiClient.post).toHaveBeenCalledTimes(1);
    expect(apiClient.post).toHaveBeenCalledWith(
      "/api/v1/fake-call/events",
      expect.objectContaining({
        session_id: "test-session-1",
        event_type: "FAKE_CALL_SCHEDULED",
        caller_name: "Mom",
        delay_seconds: 30,
        status: "success",
      })
    );
  });

  it("logs countdown started event", async () => {
    (apiClient.post as jest.Mock).mockResolvedValueOnce({ data: { status: "success" } });

    const result = await fakeCallLogger.logCountdownStarted("Dad", 10, "test-session-2");
    expect(result).toBe(true);
    expect(apiClient.post).toHaveBeenCalledWith(
      "/api/v1/fake-call/events",
      expect.objectContaining({
        session_id: "test-session-2",
        event_type: "FAKE_CALL_COUNTDOWN_STARTED",
        caller_name: "Dad",
        delay_seconds: 10,
        status: "success",
      })
    );
  });

  it("logs cancelled fake call and clears session", async () => {
    (apiClient.post as jest.Mock).mockResolvedValueOnce({ data: { status: "success" } });

    fakeCallLogger.setSessionId("test-session-3");
    const result = await fakeCallLogger.logCancelled("Boss");
    expect(result).toBe(true);
    expect(apiClient.post).toHaveBeenCalledWith(
      "/api/v1/fake-call/events",
      expect.objectContaining({
        session_id: "test-session-3",
        event_type: "FAKE_CALL_CANCELLED",
        caller_name: "Boss",
        status: "success",
      })
    );
    // After cancellation, session is cleared; next get generates a new session ID
    expect(fakeCallLogger.getActiveSessionId()).not.toBe("test-session-3");
  });

  it("logs incoming fake call displayed", async () => {
    (apiClient.post as jest.Mock).mockResolvedValueOnce({ data: { status: "success" } });

    const result = await fakeCallLogger.logIncomingDisplayed("Police", "test-session-4");
    expect(result).toBe(true);
    expect(apiClient.post).toHaveBeenCalledWith(
      "/api/v1/fake-call/events",
      expect.objectContaining({
        session_id: "test-session-4",
        event_type: "FAKE_CALL_INCOMING_DISPLAYED",
        caller_name: "Police",
        status: "success",
      })
    );
  });

  it("logs call answered", async () => {
    (apiClient.post as jest.Mock).mockResolvedValueOnce({ data: { status: "success" } });

    const result = await fakeCallLogger.logAnswered("Mom", "test-session-5");
    expect(result).toBe(true);
    expect(apiClient.post).toHaveBeenCalledWith(
      "/api/v1/fake-call/events",
      expect.objectContaining({
        session_id: "test-session-5",
        event_type: "FAKE_CALL_ANSWERED",
        caller_name: "Mom",
        status: "success",
      })
    );
  });

  it("logs call ended with duration metadata", async () => {
    (apiClient.post as jest.Mock).mockResolvedValueOnce({ data: { status: "success" } });

    const result = await fakeCallLogger.logEnded("Mom", "test-session-6", { durationSeconds: 45 });
    expect(result).toBe(true);
    expect(apiClient.post).toHaveBeenCalledWith(
      "/api/v1/fake-call/events",
      expect.objectContaining({
        session_id: "test-session-6",
        event_type: "FAKE_CALL_ENDED",
        caller_name: "Mom",
        status: "success",
        metadata: { durationSeconds: 45 },
      })
    );
  });

  it("logs audio started", async () => {
    (apiClient.post as jest.Mock).mockResolvedValueOnce({ data: { status: "success" } });

    const result = await fakeCallLogger.logAudioStarted("Friend", "test-session-7", { driver: "expo-audio" });
    expect(result).toBe(true);
    expect(apiClient.post).toHaveBeenCalledWith(
      "/api/v1/fake-call/events",
      expect.objectContaining({
        session_id: "test-session-7",
        event_type: "FAKE_CALL_AUDIO_STARTED",
        caller_name: "Friend",
        status: "success",
        metadata: { driver: "expo-audio" },
      })
    );
  });

  it("logs audio failed with error details", async () => {
    (apiClient.post as jest.Mock).mockResolvedValueOnce({ data: { status: "success" } });

    const err = new Error("Audio buffer decoding failed");
    const result = await fakeCallLogger.logAudioFailed("Mom", err, "test-session-8");
    expect(result).toBe(true);
    expect(apiClient.post).toHaveBeenCalledWith(
      "/api/v1/fake-call/events",
      expect.objectContaining({
        session_id: "test-session-8",
        event_type: "FAKE_CALL_AUDIO_FAILED",
        caller_name: "Mom",
        status: "failure",
        error_details: "Audio buffer decoding failed",
      })
    );
  });

  it("deduplicates rapid consecutive events within window", async () => {
    (apiClient.post as jest.Mock).mockResolvedValue({ data: { status: "success" } });

    const first = await fakeCallLogger.logIncomingDisplayed("Mom", "test-dedupe-1");
    expect(first).toBe(true);
    expect(apiClient.post).toHaveBeenCalledTimes(1);

    // Immediate second call with identical session and event type
    const second = await fakeCallLogger.logIncomingDisplayed("Mom", "test-dedupe-1");
    expect(second).toBe(false);
    expect(apiClient.post).toHaveBeenCalledTimes(1);
  });

  it("is non-blocking and never throws when backend API fails", async () => {
    (apiClient.post as jest.Mock).mockRejectedValueOnce(new Error("Network Error 503"));

    // Must not throw exception
    await expect(fakeCallLogger.logScheduled("Mom", 15, "test-fail-1")).resolves.toBe(false);
    expect(apiClient.post).toHaveBeenCalledTimes(1);
  });
});
