/**
 * trackingUrl.ts
 *
 * Helper to generate universal, domain-based live tracking URLs for SMS and link sharing.
 * Independent of local dev IP addresses.
 */

const PLACEHOLDER_BASE_URL = "https://SET_EXPO_PUBLIC_TRACKING_BASE_URL.example";

// The backend serves the tracking page itself at /track.html (and /track/<id>), so the
// API URL (e.g. the API Gateway/Lambda URL) works with no extra hosting. Resolution order:
//   1. EXPO_PUBLIC_TRACKING_BASE_URL (custom domain / Firebase Hosting, if you use one)
//   2. EXPO_PUBLIC_API_URL
//   3. an obviously fake placeholder so a missing config is visible, not silently broken.
function resolveBaseUrl(): string {
  const base = process.env.EXPO_PUBLIC_TRACKING_BASE_URL || process.env.EXPO_PUBLIC_API_URL;
  return (base || PLACEHOLDER_BASE_URL).replace(/\/+$/, "");
}

export function getPublicTrackingUrl(sessionId: string): string {
  return `${resolveBaseUrl()}/track.html?sessionId=${sessionId}`;
}
