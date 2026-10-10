import * as Sentry from "@sentry/react-native";
import { triggerSentryTestError, reportErrorToSentry, reportApiFailure } from "./sentry";

jest.mock("@sentry/react-native", () => ({
  captureException: jest.fn(),
  withScope: jest.fn((cb) => {
    const scope = { setExtras: jest.fn(), setLevel: jest.fn(), setTag: jest.fn(), setFingerprint: jest.fn() };
    cb(scope);
  }),
}));

describe("sentry utils", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("triggers a test exception and sends to Sentry", () => {
    triggerSentryTestError("Custom error message");
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error));
  });

  it("reports error to sentry without context", () => {
    const error = new Error("General error");
    reportErrorToSentry(error);
    expect(Sentry.captureException).toHaveBeenCalledWith(error);
  });

  it("reports error to sentry with custom context", () => {
    const error = new Error("Context error");
    reportErrorToSentry(error, { userId: "user-123" });
    expect(Sentry.withScope).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(error);
  });

  it("reports an API failure once, then throttles identical ones", () => {
    const ctx = { method: "get", url: "https://x.test/api/v1/health?lat=1&lng=2" };
    reportApiFailure("network", new Error("Network Error"), ctx);
    reportApiFailure("network", new Error("Network Error"), ctx);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    reportApiFailure("network", new Error("Network Error"), { ...ctx, url: "https://x.test/api/v1/other" });
    expect(Sentry.captureException).toHaveBeenCalledTimes(2);
  });
});
