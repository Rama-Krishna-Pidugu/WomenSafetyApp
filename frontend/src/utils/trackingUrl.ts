/**
 * trackingUrl.ts
 *
 * Helper to generate universal live tracking URLs for SMS and link sharing.
 * Dynamically resolves host from API_BASE_URL or EXPO_PUBLIC_TRACKING_DOMAIN.
 */

import { API_BASE_URL } from "../api/config";

export function getPublicTrackingUrl(sessionId: string): string {
  const customDomain = process.env.EXPO_PUBLIC_TRACKING_DOMAIN;

  if (customDomain && !customDomain.includes("loca.lt")) {
    return `${customDomain.replace(/\/$/, "")}/track.html?sessionId=${sessionId}`;
  }

  // Derive root host URL from API_BASE_URL (e.g. http://192.168.0.109:8000/api/v1 -> http://192.168.0.109:8000)
  const baseHost = API_BASE_URL.replace(/\/api\/v1\/?$/, "").replace(/\/$/, "");
  return `${baseHost}/track.html?sessionId=${sessionId}`;
}
