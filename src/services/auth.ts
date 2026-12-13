import {
  apiFetch,
  clearLegacyToken,
  publicApiFetch,
  readApiError,
  readApiJson,
  rememberLegacyTokenForMigration,
} from "./api";

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  emailVerified: boolean;
}

export interface AuthSession {
  user: AuthUser;
  sessionExpiresAt?: string;
}

export class EmailCodeRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export type AuthDisplayName = Pick<AuthUser, "id" | "displayName">;

interface AuthPayload {
  email: string;
  password: string;
  displayName?: string;
}

interface CachedAuthSession {
  session: AuthSession;
  expiresAt: number;
}

const CACHED_AUTH_SESSION_KEY = "noteflow:cached-auth-session";
const DEFAULT_OFFLINE_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function cacheAuthSession(session: AuthSession): void {
  const parsedExpiry = session.sessionExpiresAt ? Date.parse(session.sessionExpiresAt) : Number.NaN;
  const expiresAt = Number.isFinite(parsedExpiry)
    ? parsedExpiry
    : Date.now() + DEFAULT_OFFLINE_SESSION_TTL_MS;
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(CACHED_AUTH_SESSION_KEY, JSON.stringify({ session, expiresAt }));
  } catch {}
}

function readCachedAuthSession(): CachedAuthSession | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(CACHED_AUTH_SESSION_KEY);
    if (!raw) return null;
    const cached = JSON.parse(raw) as CachedAuthSession;
    if (!cached?.session?.user?.id || !Number.isFinite(cached.expiresAt) || cached.expiresAt <= Date.now()) {
      localStorage.removeItem(CACHED_AUTH_SESSION_KEY);
      return null;
    }
    return cached;
  } catch {
    return null;
  }
}

function clearCachedAuthSession(): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(CACHED_AUTH_SESSION_KEY);
  } catch {}
}

async function submitAuth(path: string, payload: AuthPayload | { email: string; code: string }): Promise<AuthSession> {
  // A deliberate sign-in/register must always win over a token left by the old
  // frontend. Abort any migration before the new cookie is issued; otherwise a
  // late legacy response can overwrite the freshly authenticated account.
  clearLegacyToken();
  const response = await publicApiFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(await readApiError(response));
  const session = await readApiJson<AuthSession & { token?: string }>(response);
  if (session.token) rememberLegacyTokenForMigration(session.token);
  cacheAuthSession(session);
  return session;
}

export function login(payload: AuthPayload): Promise<AuthSession> {
  return submitAuth("/api/auth/login", payload);
}

export function register(payload: { email: string; code: string }): Promise<AuthSession> {
  return submitAuth("/api/auth/register", payload);
}

export async function requestEmailLoginCode(email: string, purpose: "login" | "register" = "login", signal?: AbortSignal): Promise<{
  message: string;
  developmentCode?: string;
}> {
  const response = await publicApiFetch("/api/auth/email-code/request", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, purpose }),
    signal,
  });
  if (!response.ok) throw new EmailCodeRequestError(await readApiError(response), response.status);
  return readApiJson<{ message: string; developmentCode?: string }>(response);
}

export async function loginWithEmailCode(email: string, code: string): Promise<AuthSession> {
  clearLegacyToken();
  const response = await publicApiFetch("/api/auth/email-code/confirm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, code }),
  });
  if (!response.ok) throw new Error(await readApiError(response));
  const session = await readApiJson<AuthSession>(response);
  cacheAuthSession(session);
  return session;
}

export async function requestEmailChange(email: string): Promise<{
  message: string;
  developmentCode?: string;
}> {
  const response = await apiFetch("/api/auth/email-change/request", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });
  if (!response.ok) throw new Error(await readApiError(response));
  return readApiJson<{ message: string; developmentCode?: string }>(response);
}

export async function confirmEmailChange(email: string, code: string): Promise<AuthSession> {
  const response = await apiFetch("/api/auth/email-change/confirm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, code }),
  });
  if (!response.ok) throw new Error(await readApiError(response));
  const session = await readApiJson<AuthSession>(response);
  cacheAuthSession(session);
  return session;
}

export async function changeDisplayName(displayName: string): Promise<AuthDisplayName> {
  const response = await apiFetch("/api/auth/me", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ displayName }),
  });
  if (!response.ok) throw new Error(await readApiError(response));
  const profile = await readApiJson<AuthDisplayName>(response);
  const cached = readCachedAuthSession();
  if (cached?.session.user.id === profile.id) {
    cached.session.user.displayName = profile.displayName;
    try { localStorage.setItem(CACHED_AUTH_SESSION_KEY, JSON.stringify(cached)); } catch {}
  }
  return profile;
}

export async function loadCurrentSession(signal?: AbortSignal): Promise<AuthSession | null> {
  try {
    const response = await apiFetch("/api/auth/me", { signal });
    signal?.throwIfAborted();
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) clearCachedAuthSession();
      return null;
    }
    const data = await readApiJson<{ user: AuthUser }>(response);
    signal?.throwIfAborted();
    const session = { user: data.user };
    cacheAuthSession(session);
    return session;
  } catch (error) {
    if (signal?.aborted) throw error;
    const cachedSession = readCachedAuthSession()?.session;
    if (cachedSession) return cachedSession;
    throw error;
  }
}

export async function logout(): Promise<void> {
  clearLegacyToken();
  clearCachedAuthSession();
  await publicApiFetch("/api/auth/logout", { method: "POST" }).catch(() => undefined);
}

export async function requestPasswordReset(email: string, signal?: AbortSignal): Promise<{
  message: string;
}> {
  const response = await publicApiFetch("/api/auth/password-reset/request", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
    signal,
  });
  if (!response.ok) throw new EmailCodeRequestError(await readApiError(response), response.status);
  return readApiJson<{ message: string }>(response);
}

export async function confirmPasswordReset(
  email: string,
  code: string,
  newPassword: string
): Promise<string> {
  const response = await publicApiFetch("/api/auth/password-reset/confirm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, code, newPassword }),
  });
  if (!response.ok) throw new Error(await readApiError(response));
  const result = await readApiJson<{ message: string }>(response);
  return result.message;
}
