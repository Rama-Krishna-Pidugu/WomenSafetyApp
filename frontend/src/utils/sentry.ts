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

const API_FAILURE_THROTTLE_MS = 5 * 60 * 1000;
const lastApiFailureAt = new Map<string, number>();

export type ApiFailureKind = "network" | "timeout" | "http" | "health_check";

/**
 * Reports a failed API call / backend health check. Identical failures (same kind, method,
 * path and status) are sent at most once per 5 minutes so an offline phone, or the 30s health
 * ping, cannot flood Sentry. The query string is dropped from the URL (it can carry coordinates).
 */
export function reportApiFailure(
  kind: ApiFailureKind,
  error: unknown,
  ctx: { method?: string; url?: string; status?: number; durationMs?: number; detail?: unknown },
): void {
  const path = (ctx.url ?? "").split("?")[0];
  const method = (ctx.method ?? "").toUpperCase();
  const key = [kind, method, path, ctx.status ?? ""].join("|");
  const now = Date.now();
  const last = lastApiFailureAt.get(key);
  if (last !== undefined && now - last < API_FAILURE_THROTTLE_MS) return;
  lastApiFailureAt.set(key, now);

  const err = error instanceof Error ? error : new Error(`API ${kind} failure: ${describe(error)}`);
  Sentry.withScope((scope) => {
    scope.setLevel(ctx.status !== undefined && ctx.status >= 500 ? "error" : "warning");
    scope.setTag("api_failure", kind);
    scope.setFingerprint([kind, method, path, String(ctx.status ?? "")]);
    scope.setExtras({ ...ctx, url: path });
    Sentry.captureException(err);
  });
}

function describe(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
