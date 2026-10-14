/**
 * trackingLinkService.ts
 *
 * Stable short tracking links. The backend owns the public base URL (PUBLIC_BASE_URL) and hands out
 * opaque codes ({base}/t/<code>), so links already sent by SMS keep working if the host changes.
 * Offline/failure order: cached base URL -> EXPO_PUBLIC_TRACKING_BASE_URL -> EXPO_PUBLIC_API_URL
 * (via getPublicTrackingUrl). Never throws: callers (SOS SMS) must not be blocked.
 */

import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Crypto from "expo-crypto";
import { apiClient } from "../api/apiClient";
import { getPublicTrackingUrl, withPreferredTrackingOrigin } from "../utils/trackingUrl";

export const TRACKING_BASE_URL_CACHE_KEY = "tracking_base_url_v1";
export const DEFAULT_LINK_TIMEOUT_MS = 10000;

export interface ShareUrlOptions {
  journeyId?: string;
  incidentId?: string;
  /** Request timeout; the SOS path uses a short value so the SMS is never delayed. */
  timeoutMs?: number;
}

const noRetry = (timeout: number) => ({ timeout, _retryCount: 99 } as any);

async function cacheBaseUrl(base: string): Promise<void> {
  try {
    await AsyncStorage.setItem(TRACKING_BASE_URL_CACHE_KEY, base.replace(/\/+$/, ""));
  } catch {
    /* best effort */
  }
}

async function readCachedBaseUrl(): Promise<string | null> {
  try {
    return (await AsyncStorage.getItem(TRACKING_BASE_URL_CACHE_KEY)) || null;
  } catch {
    return null;
  }
}

function originOf(url: string): string | null {
  const m = /^(https?:\/\/[^/?#]+)/i.exec(url);
  return m ? m[1] : null;
}

/** Fallback URL built locally, honouring the cached base URL first. */
export async function getOfflineShareUrl(sessionId: string): Promise<string> {
  const cached = await readCachedBaseUrl();
  if (cached) return `${cached.replace(/\/+$/, "")}/track.html?sessionId=${sessionId}`;
  return getPublicTrackingUrl(sessionId);
}

/** Refresh the cached base URL from the backend (best effort). */
export async function refreshTrackingBaseUrl(timeoutMs = DEFAULT_LINK_TIMEOUT_MS): Promise<string | null> {
  try {
    const res = await apiClient.get("/api/v1/tracking/base-url", noRetry(timeoutMs));
    const base = res?.data?.base_url;
    if (typeof base === "string" && base) {
      await cacheBaseUrl(base);
      return base;
    }
  } catch {
    /* ignore */
  }
  return null;
}

export async function getShareUrl(sessionId: string, opts: ShareUrlOptions = {}): Promise<string> {
  try {
    const body: Record<string, unknown> = { session_id: sessionId };
    if (opts.journeyId) body.journey_id = opts.journeyId;
    if (opts.incidentId) body.incident_id = opts.incidentId;
    const res = await apiClient.post(
      "/api/v1/tracking/links",
      body,
      noRetry(opts.timeoutMs ?? DEFAULT_LINK_TIMEOUT_MS)
    );
    const url = res?.data?.url;
    if (typeof url === "string" && url) {
      // The backend builds the link from its own PUBLIC_BASE_URL / request origin (the API host);
      // swap in the preferred public origin (Vercel) so recipients never see the API URL.
      const finalUrl = withPreferredTrackingOrigin(url);
      const origin = originOf(finalUrl);
      if (origin) void cacheBaseUrl(origin);
      return finalUrl;
    }
  } catch (err: any) {
    console.warn("[trackingLinkService] link request failed, using offline fallback:", err?.message || err);
  }
  return getOfflineShareUrl(sessionId);
}

/** Unguessable session id (>= 16 chars): it is the only secret protecting the public RTDB read. */
export function generateTrackingSessionId(prefix = "trk"): string {
  let rand = "";
  try {
    const bytes = Crypto.getRandomValues(new Uint8Array(12));
    rand = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    rand = Array.from({ length: 4 }, () => Math.random().toString(36).slice(2, 8)).join("");
  }
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}
