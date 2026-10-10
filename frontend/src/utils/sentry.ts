import * as Sentry from "@sentry/react-native";

/**
 * Triggers a test exception and sends it to Sentry.
 * Use this during development or diagnostics to verify error capture.
 */
export function triggerSentryTestError(message = "Test Sentry Error: React Native Frontend Exception"): void {
  try {
    throw new Error(message);
  } catch (error) {
    Sentry.captureException(error);
  }
}

/**
 * Captures an error with optional extra context tags.
 */
export function reportErrorToSentry(error: unknown, context?: Record<string, unknown>): void {
  if (context) {
    Sentry.withScope((scope) => {
      scope.setExtras(context);
      Sentry.captureException(error);
    });
  } else {
    Sentry.captureException(error);
  }
}

/**
 * Records a non-fatal trail entry that is attached to the next captured event.
 */
export function addSentryBreadcrumb(message: string, data?: Record<string, unknown>): void {
  Sentry.addBreadcrumb({ category: "app", level: "warning", message, data });
}

/**
 * Reports a caught error that carries a human-readable message. Non-Error values
 * (strings, API error objects) are wrapped so Sentry gets a stack and a stable title.
 */
export function reportCaughtError(message: string, error?: unknown, meta?: unknown[]): void {
  const err = error instanceof Error ? error : new Error(`${message}${error ? `: ${describe(error)}` : ""}`);
  reportErrorToSentry(err, { message, ...(error instanceof Error ? {} : { rawError: error }), meta });
}

function describe(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
