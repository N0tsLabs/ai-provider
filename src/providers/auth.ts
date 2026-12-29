import type { AuthStyle, CredentialsConfig, UpstreamProtocol } from '../types.js';

export class CredentialError extends Error {
  readonly retryable = true;
  readonly status = 401;
  readonly code = 'credential_unavailable';
  constructor(message: string) {
    super(message);
    this.name = 'CredentialError';
  }
}

export interface RuntimeCredentials {
  apiKey: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  expiresAtMs: number | null;
  tokenUrl: string | null;
  clientId: string | null;
  clientSecret: string | null;
  scope: string | null;
  accountId: string | null;
  refreshing: Promise<void> | null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function parseExpiry(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function buildRuntimeCredentials(credentials: CredentialsConfig | undefined, overrides: Record<string, unknown> | undefined, legacyApiKey?: string): RuntimeCredentials {
  const c = credentials ?? {};
  // Explicit override api_key (including custom provider's top-level api_key)
  // wins over credentials.api_key. `${MISSING_ENV}` interpolates to '' and is
  // therefore treated as absent.
  const overrideKey = nonEmpty(overrides?.api_key);
  return {
    apiKey: overrideKey ?? nonEmpty(c.api_key) ?? nonEmpty(legacyApiKey),
    accessToken: nonEmpty(c.access_token) ?? nonEmpty(c.token),
    refreshToken: nonEmpty(c.refresh_token),
    expiresAtMs: parseExpiry(c.expires_at),
    tokenUrl: nonEmpty(c.token_url),
    clientId: nonEmpty(c.client_id),
    clientSecret: nonEmpty(c.client_secret),
    scope: nonEmpty(c.scope),
    accountId: nonEmpty(c.account_id),
    refreshing: null,
  };
}

export function hasAnyCredential(c: RuntimeCredentials): boolean {
  return !!(c.apiKey || c.accessToken || (c.refreshToken && c.tokenUrl));
}

/**
 * Generic refresh-token grant. Provider-specific client IDs are intentionally
 * supplied by the user; the gateway does not embed OAuth application secrets.
 * Rotated tokens are kept in memory only and never written to logs or exposed.
 */
export async function ensureFreshCredential(c: RuntimeCredentials, preferAccessToken: boolean, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<void> {
  const chosenIsAccess = preferAccessToken || !c.apiKey;
  if (!chosenIsAccess || !c.accessToken) return;
  const expiresSoon = c.expiresAtMs !== null && c.expiresAtMs - now < 60_000;
  if (!expiresSoon) return;
  if (!c.refreshToken || !c.tokenUrl) return; // Let upstream reject an expired token and report it honestly.
  if (c.refreshing) return c.refreshing;
  c.refreshing = (async () => {
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: c.refreshToken!,
    });
    if (c.clientId) form.set('client_id', c.clientId);
    if (c.clientSecret) form.set('client_secret', c.clientSecret);
    if (c.scope) form.set('scope', c.scope);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    timer.unref?.();
    try {
      const response = await fetchImpl(c.tokenUrl!, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form.toString(),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) throw new CredentialError(`OAuth token refresh failed with HTTP ${response.status}`);
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        throw new CredentialError('OAuth token refresh returned invalid JSON');
      }
      if (!raw || typeof raw !== 'object') throw new CredentialError('OAuth token refresh returned an unexpected response');
      const body = raw as Record<string, unknown>;
      const token = nonEmpty(body.access_token);
      if (!token) throw new CredentialError('OAuth token refresh did not return an access_token');
      c.accessToken = token;
      if (nonEmpty(body.refresh_token)) c.refreshToken = nonEmpty(body.refresh_token);
      const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : Number(body.expires_in);
      c.expiresAtMs = Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : null;
    } catch (error) {
      if (error instanceof CredentialError) throw error;
      if (error instanceof Error && error.name === 'AbortError') throw new CredentialError('OAuth token refresh timed out');
      throw new CredentialError(`OAuth token refresh failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(timer);
      c.refreshing = null;
    }
  })();
  return c.refreshing;
}

const OAUTH_ONLY_PROVIDERS = new Set(['openai-codex', 'openai-chatgpt', 'google-ai-plan']);

export function usesOAuthAccessToken(providerId: string, protocol: UpstreamProtocol, c: RuntimeCredentials, authStyle?: AuthStyle): boolean {
  if (authStyle === 'raw' || authStyle === 'none') return false;
  if (c.apiKey?.startsWith('sk-ant-oat')) return true;
  if (OAUTH_ONLY_PROVIDERS.has(providerId) && (c.accessToken || c.apiKey)) return true;
  if (c.accessToken && (authStyle === 'bearer' || !c.apiKey)) return true;
  return false;
}

export interface AuthResult {
  headers: Record<string, string>;
  token: string | null;
  usedOAuth: boolean;
}

export async function buildUpstreamAuth(
  input: { id: string; protocol: UpstreamProtocol; authStyle: AuthStyle; custom: boolean; credentials: RuntimeCredentials },
  fetchImpl: typeof fetch = fetch,
): Promise<AuthResult> {
  const { id, protocol, authStyle, custom, credentials } = input;
  if (authStyle === 'none') return { headers: {}, token: null, usedOAuth: false };
  const oauthApiKey = credentials.apiKey?.startsWith('sk-ant-oat') ? credentials.apiKey : null;
  // An OAuth token accidentally placed in api_key follows the Authorization
  // bearer path instead of being sent in x-api-key.
  let preferAccess = usesOAuthAccessToken(id, protocol, credentials, authStyle) || oauthApiKey !== null;
  if (preferAccess && !credentials.accessToken && credentials.apiKey) {
    // OAuth tokens are sometimes pasted into api_key. Treat them as access
    // tokens in memory so expiry/refresh handling and the bearer header match.
    credentials.accessToken = credentials.apiKey;
  }
  await ensureFreshCredential(credentials, preferAccess, fetchImpl);
  const token = preferAccess
    ? (credentials.accessToken ?? credentials.apiKey)
    : (credentials.apiKey ?? credentials.accessToken);
  if (!token) throw new CredentialError(`No credential configured for provider "${id}"`);
  const usedOAuth = preferAccess || oauthApiKey !== null;
  const style: AuthStyle = usedOAuth ? 'bearer' : authStyle;
  const headers: Record<string, string> = {};
  if (style === 'bearer') headers.Authorization = `Bearer ${token}`;
  else if (style === 'x-api-key') headers['x-api-key'] = token;
  else if (style === 'raw') headers.Authorization = token;
  if (protocol === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (usedOAuth) headers['anthropic-beta'] = 'oauth-2025-04-20';
  }
  if ((id === 'openai-codex' || id === 'openai-chatgpt') && credentials.accountId) {
    headers['chatgpt-account-id'] = credentials.accountId;
  }
  return { headers, token, usedOAuth };
}

/** Pick the token used for read-only quota calls (OAuth access token first). */
export function quotaToken(c: RuntimeCredentials): string | null {
  return c.accessToken ?? c.apiKey ?? null;
}
