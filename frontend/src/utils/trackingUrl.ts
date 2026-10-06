/**
 * trackingUrl.ts
 *
 * Builds the public live-tracking URL that anyone on the internet can open.
 *
 * Resolution order:
 *   1. EXPO_PUBLIC_TRACKING_DOMAIN  (the public origin, e.g. https://abc.trycloudflare.com)
 *   2. host derived from API_BASE_URL
 *
 * Result shape: <origin>/track/<sessionId>
 */

import { API_BASE_URL } from "../api/config";

function stripTrailingSlashes(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

export function getPublicTrackingBaseUrl(): string {
  const customDomain = process.env.EXPO_PUBLIC_TRACKING_DOMAIN;
  if (customDomain && customDomain.trim().length > 0) {
    return stripTrailingSlashes(stripTrailingSlashes(customDomain.trim()).replace(/\/api\/v1$/, ""));
  }

  // Derive the origin from API_BASE_URL (e.g. https://host:8000/api/v1 -> https://host:8000)
  const fromApi = stripTrailingSlashes(API_BASE_URL).replace(/\/api\/v1$/, "");
  return fromApi || "http://localhost:8000";
}

export function getPublicTrackingUrl(sessionId: string): string {
  return `${getPublicTrackingBaseUrl()}/track/${encodeURIComponent(sessionId)}`;
}
