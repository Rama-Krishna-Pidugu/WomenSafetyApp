/**
 * Shared classification of failed sync requests (timeline events, GPS points, lifecycle syncs).
 *
 * A request that can never succeed (the server understood it and said no: 400/403/404/409/422...)
 * must be dropped from offline queues - re-queueing it would block everything behind it forever.
 * Network errors, timeouts, 5xx and auth hiccups (401/408/425/429) are worth retrying.
 */
export function httpStatusOf(err: unknown): number | undefined {
  const e = err as { status?: unknown; response?: { status?: unknown } } | null | undefined;
  const status = e?.status ?? e?.response?.status;
  return typeof status === "number" ? status : undefined;
}

export function isRetryableSyncError(err: unknown): boolean {
  const status = httpStatusOf(err);
  if (status === undefined) return true; // network / timeout / unknown
  if (status >= 500) return true;
  return status === 401 || status === 408 || status === 425 || status === 429;
}
