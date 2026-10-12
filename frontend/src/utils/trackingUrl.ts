/**
 * trackingUrl.ts
 *
 * Helper to generate universal, domain-based live tracking URLs for SMS and link sharing.
 * Independent of local dev IP addresses.
 */

import { API_BASE_URL } from "../api/config";

// The backend serves the tracking page itself at /track.html (and /track/<id>), so the
// API URL (e.g. the API Gateway/Lambda URL) works with no extra hosting. Resolution order:
//   1. EXPO_PUBLIC_TRACKING_BASE_URL (custom domain / Firebase Hosting, if you use one)
//   2. EXPO_PUBLIC_API_URL
//   3. the host the app itself is configured to talk to (API_BASE_URL minus /api/v1), which is
//      where the backend actually serves the tracking page. Never a fabricated domain.
function resolveBaseUrl(): string {
  const base =
    process.env.EXPO_PUBLIC_TRACKING_BASE_URL ||
    process.env.EXPO_PUBLIC_API_URL ||
    API_BASE_URL.replace(/\/api\/v1\/?$/, "");
  return base.replace(/\/+$/, "");
}

export function getPublicTrackingUrl(sessionId: string): string {
  return `${resolveBaseUrl()}/track.html?sessionId=${sessionId}`;
}
