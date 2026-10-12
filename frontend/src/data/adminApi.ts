// Admin API client: talks to the FastAPI admin routes (/api/v1/admin/*) using the admin-scoped
// session token from POST /admin/auth/login (never the app user's Firebase token).
import { API_BASE_URL } from "../api/config";
import { getAdminToken } from "./adminToken";

export class AdminApiError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "AdminApiError";
    this.status = status;
  }
}

type Method = "GET" | "POST" | "PATCH" | "DELETE";

export async function callAdmin<T>(path: string, opts?: { method?: Method; body?: unknown; auth?: boolean }): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts?.auth !== false) {
    const token = getAdminToken();
    if (!token) throw new AdminApiError("Admin sign-in required", 401);
    headers.Authorization = `Bearer ${token}`;
  }
  let res: Response;
  try {
    res = await fetch(`${API_BASE_URL}${path}`, {
      method: opts?.method ?? "GET",
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new AdminApiError("Could not reach the server. Check your connection.");
  }
  const text = await res.text().catch(() => "");
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const detail = data && typeof data === "object" && "detail" in data ? (data as { detail: unknown }).detail : null;
    throw new AdminApiError(typeof detail === "string" ? detail : `Request failed (${res.status})`, res.status);
  }
  return data as T;
}
