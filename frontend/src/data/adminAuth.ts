// Admin authentication against the FastAPI admin login (POST /admin/auth/login).
// Login returns a short-lived admin-scoped bearer token that `callAdmin` sends.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { callAdmin } from "./adminApi";
import { setAdminToken } from "./adminToken";

const STORAGE_KEY = "aegis.admin.session";

export type AdminIdentity = { id: string; email: string; full_name: string | null; role: string };
type AdminSession = { token: string; admin: AdminIdentity };
type LoginResponse = { access_token: string; expires_at?: string | number };

let identity: AdminIdentity | null = null;

export function getAdminIdentity(): AdminIdentity | null {
  return identity;
}

/** Restore a persisted admin session (e.g. after a web refresh). Returns true if one was found. */
export async function loadAdminSession(): Promise<boolean> {
  const raw = await AsyncStorage.getItem(STORAGE_KEY);
  if (!raw) return false;
  try {
    const session = JSON.parse(raw) as AdminSession;
    if (!session?.token) return false;
    setAdminToken(session.token);
    identity = session.admin;
    return true;
  } catch {
    return false;
  }
}

/** Verify credentials and start a session. Throws AdminApiError on bad credentials. */
export async function adminLogin(email: string, password: string): Promise<AdminIdentity> {
  const identifier = email.trim().toLowerCase();
  const res = await callAdmin<LoginResponse>("/admin/auth/login", {
    method: "POST",
    body: { identifier, password },
    auth: false,
  });
  // The login response carries only the token; the identity is what the admin typed.
  const admin: AdminIdentity = { id: identifier, email: identifier, full_name: null, role: "admin" };
  const session: AdminSession = { token: res.access_token, admin };
  setAdminToken(session.token);
  identity = admin;
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  return admin;
}

/** Clear the session (in memory + persisted). */
export async function adminLogout(): Promise<void> {
  setAdminToken(null);
  identity = null;
  await AsyncStorage.removeItem(STORAGE_KEY);
}
