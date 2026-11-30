/**
 * xAI OAuth for a SuperGrok / X Premium+ subscription.
 *
 * Parameters mirror LiteLLM v1.103.1 `litellm/llms/xai/oauth.py` (`use_xai_oauth`): public client,
 * PKCE S256, scope incl. `grok-cli:access api:access`, refresh 120 s before expiry. No client
 * impersonation: every request carries `user-agent: subscription-router/0.1` and nothing else that
 * identifies a client.
 *
 * Refresh tokens are reported to be single-use (rotating). Therefore:
 *  - only one refresh is in flight per process (single-flight),
 *  - the rotated refresh token is persisted atomically BEFORE the new access token is used,
 *  - after a failed refresh we back off exponentially (cap 5 min) instead of hammering auth.x.ai.
 * Cross-process coordination is limited to re-reading auth.json before refreshing; run one proxy
 * process per GROK_HOME.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isBlockSignal } from "../../breaker.js";
import { ProxyError, type AuthStatus, type JsonObject } from "../../types.js";

export const DEFAULT_ISSUER = "https://auth.x.ai";
export const CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
export const SCOPE = "openid profile email offline_access grok-cli:access api:access";
export const USER_AGENT = "subscription-router/0.1";
export const EXPIRY_SKEW_MS = 120_000;
export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_CAP_MS = 300_000;
const HTTP_TIMEOUT_MS = 30_000;

export const b64url = (buf: Buffer): string => buf.toString("base64url");

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}

// ---------------------------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------------------------

export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  device_authorization_endpoint?: string;
}

const isLoopbackHttp = (u: URL): boolean =>
  u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]");

const isXaiHttps = (u: URL): boolean =>
  u.protocol === "https:" && (u.hostname === "x.ai" || u.hostname.endsWith(".x.ai")) && !u.username && !u.password;

/** The issuer must be https on x.ai; a loopback http issuer is accepted only for local test fakes. */
export function validateIssuer(issuer: string): string {
  let u: URL;
  try { u = new URL(issuer); } catch { throw new Error("GROK_AUTH_ISSUER is not a valid URL"); }
  if (!isXaiHttps(u) && !isLoopbackHttp(u)) throw new Error("GROK_AUTH_ISSUER must be https on x.ai or *.x.ai");
  return u.origin;
}

/**
 * Discovered endpoints must be https with host x.ai or *.x.ai. With a loopback test issuer they must
 * stay on that exact origin instead (never on a foreign host).
 */
export function validateEndpoint(raw: unknown, issuer: string, name: string): string {
  if (typeof raw !== "string") throw new Error(`discovery is missing ${name}`);
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error(`discovery ${name} is not a URL`); }
  const iss = new URL(issuer);
  const ok = isLoopbackHttp(iss) ? u.origin === iss.origin : isXaiHttps(u);
  if (!ok) throw new Error(`discovery ${name} is not an allowed x.ai https endpoint`);
  return u.toString();
}

export function parseDiscovery(doc: JsonObject, issuer: string): Discovery {
  const origin = validateIssuer(issuer);
  if (typeof doc.issuer === "string" && doc.issuer.replace(/\/+$/, "") !== origin) throw new Error("discovery issuer mismatch");
  return {
    issuer: origin,
    authorization_endpoint: validateEndpoint(doc.authorization_endpoint, origin, "authorization_endpoint"),
    token_endpoint: validateEndpoint(doc.token_endpoint, origin, "token_endpoint"),
    device_authorization_endpoint: doc.device_authorization_endpoint === undefined
      ? undefined : validateEndpoint(doc.device_authorization_endpoint, origin, "device_authorization_endpoint"),
  };
}

const discoveryCache = new Map<string, Promise<Discovery>>();

export function discover(issuer: string): Promise<Discovery> {
  const origin = validateIssuer(issuer);
  let p = discoveryCache.get(origin);
  if (!p) {
    p = (async () => {
      const res = await fetch(`${origin}/.well-known/openid-configuration`, {
        headers: { accept: "application/json", "user-agent": USER_AGENT }, redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`discovery failed with HTTP ${res.status}`);
      return parseDiscovery(await res.json() as JsonObject, origin);
    })();
    discoveryCache.set(origin, p);
    p.catch(() => discoveryCache.delete(origin));
  }
  return p;
}

/** Test hook: forget cached discovery documents. */
export const clearDiscoveryCache = (): void => discoveryCache.clear();

// ---------------------------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------------------------

/** OAuth error without any token or body content in its message. */
export class OAuthError extends Error {
  constructor(readonly status: number, readonly code: string, readonly blocked = false) {
    super(`xAI OAuth request failed (${code})`);
  }
}

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  token_type?: string;
  scope?: string;
  expires_in?: number;
}

/** POST a form and return parsed JSON; errors become OAuthError with the RFC 6749 `error` code. */
export async function postForm(endpoint: string, params: Record<string, string>): Promise<JsonObject> {
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", "user-agent": USER_AGENT },
      body: new URLSearchParams(params).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch {
    throw new OAuthError(0, "network_error");
  }
  const text = await res.text();
  let json: JsonObject | undefined;
  try { const v = JSON.parse(text); if (v && typeof v === "object" && !Array.isArray(v)) json = v; } catch { /* not JSON */ }
  if (!res.ok || !json) {
    const code = typeof json?.error === "string" && /^[\w.:-]{1,64}$/.test(json.error) ? json.error : `http_${res.status}`;
    throw new OAuthError(res.status, code, isBlockSignal(text));
  }
  return json;
}

export async function tokenRequest(endpoint: string, params: Record<string, string>): Promise<TokenResponse> {
  const json = await postForm(endpoint, params);
  if (typeof json.access_token !== "string" || !json.access_token) throw new OAuthError(200, "missing_access_token");
  return json as TokenResponse;
}

// ---------------------------------------------------------------------------------------------
// Token store (auth.json, 0600, atomic replace)
// ---------------------------------------------------------------------------------------------

export interface StoredTokens {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  token_type?: string;
  scope?: string;
  /** Epoch milliseconds. */
  expires_at: number;
}

export interface AuthFile {
  version: 1;
  issuer: string;
  client_id: string;
  tokens: StoredTokens;
  updated_at: string;
}

export const authPath = (home: string): string => join(home, "auth.json");

export function decodeJwtPayload(token: string | undefined): JsonObject | undefined {
  const part = token?.split(".")[1];
  if (!part) return undefined;
  try { return JSON.parse(Buffer.from(part, "base64url").toString("utf8")); } catch { return undefined; }
}

/** Build stored tokens; a response without a new refresh token keeps the previous one. */
export function storedFrom(resp: TokenResponse, previous: StoredTokens | undefined, now: number): StoredTokens {
  let expiresAt: number;
  if (typeof resp.expires_in === "number" && Number.isFinite(resp.expires_in) && resp.expires_in > 0) expiresAt = now + resp.expires_in * 1000;
  else {
    const exp = decodeJwtPayload(resp.access_token)?.exp;
    // Unknown lifetime: assume a short one; a 401 triggers refresh anyway.
    expiresAt = typeof exp === "number" ? exp * 1000 : now + 15 * 60_000;
  }
  return {
    access_token: resp.access_token,
    refresh_token: resp.refresh_token || previous?.refresh_token,
    id_token: resp.id_token ?? previous?.id_token,
    token_type: resp.token_type,
    scope: resp.scope ?? previous?.scope,
    expires_at: expiresAt,
  };
}

export function readAuthFile(home: string): AuthFile | undefined {
  let text: string;
  try { text = readFileSync(authPath(home), "utf8"); } catch { return undefined; }
  try {
    const f = JSON.parse(text);
    if (f && typeof f.tokens?.access_token === "string" && typeof f.tokens.expires_at === "number") return f as AuthFile;
  } catch { /* corrupt file counts as missing */ }
  return undefined;
}

/** Write auth.json atomically with mode 0600 (directory 0700). */
export function writeAuthFile(home: string, file: AuthFile): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const target = authPath(home);
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(file, null, 2), { mode: 0o600, flag: "wx" });
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export function saveTokens(home: string, issuer: string, resp: TokenResponse, now = Date.now()): AuthFile {
  const file: AuthFile = {
    version: 1, issuer, client_id: CLIENT_ID, tokens: storedFrom(resp, undefined, now), updated_at: new Date(now).toISOString(),
  };
  writeAuthFile(home, file);
  return file;
}

// ---------------------------------------------------------------------------------------------
// Token manager used by the provider
// ---------------------------------------------------------------------------------------------

export interface GrokAuthOptions {
  home: string;
  issuer: string;
  now?: () => number;
}

export class GrokAuth {
  private readonly now: () => number;
  private inflight?: Promise<string>;
  private failures = 0;
  private backoffUntil = 0;
  /** Refresh token the server rejected (invalid_grant); a new login replaces it. */
  private deadRefreshToken?: string;

  constructor(private readonly opts: GrokAuthOptions) {
    this.now = opts.now ?? Date.now;
    validateIssuer(opts.issuer);
  }

  status(): AuthStatus {
    const f = readAuthFile(this.opts.home);
    if (!f) return { state: "login_required", detail: "Run `node dist/providers/grok/login.js`." };
    const t = f.tokens;
    const expiresAt = new Date(t.expires_at).toISOString();
    if (t.refresh_token && t.refresh_token === this.deadRefreshToken) return { state: "login_required", detail: "Refresh token was rejected; log in again." };
    if (t.expires_at > this.now()) return { state: "ready", expiresAt };
    if (!t.refresh_token) return { state: "expired", expiresAt, detail: "No refresh token; log in again." };
    if (this.now() < this.backoffUntil) return { state: "error", expiresAt, detail: "Token refresh is failing; backing off." };
    return { state: "ready", expiresAt, detail: "Access token expired; it refreshes on the next request." };
  }

  /**
   * Return a non-expired access token, refreshing when it is within the expiry skew.
   * `rejected` is the token upstream just answered 401 for: a different, live token is returned
   * if someone already refreshed; otherwise a refresh is forced.
   */
  async getToken(rejected?: string): Promise<string> {
    const f = readAuthFile(this.opts.home);
    if (!f) throw new ProxyError(503, "grok_login_required", "Grok is not logged in. Run the grok login command.");
    const t = f.tokens;
    const now = this.now();
    if (rejected === undefined && t.expires_at - EXPIRY_SKEW_MS > now) return t.access_token;
    if (rejected !== undefined && t.access_token !== rejected && t.expires_at > now) return t.access_token;
    if (!this.inflight) {
      this.inflight = this.refresh(rejected).finally(() => { this.inflight = undefined; });
    }
    const token = await this.inflight;
    if (token === rejected) throw new ProxyError(502, "grok_auth_rejected", "Grok rejected the access token and refresh did not produce a new one.");
    return token;
  }

  private async refresh(rejected?: string): Promise<string> {
    // Re-read: another process (or a fresh login) may have rotated the tokens meanwhile.
    const f = readAuthFile(this.opts.home);
    if (!f) throw new ProxyError(503, "grok_login_required", "Grok is not logged in. Run the grok login command.");
    const old = f.tokens;
    const now = this.now();
    const usableOld = old.expires_at > now && old.access_token !== rejected;
    if (old.expires_at - EXPIRY_SKEW_MS > now && old.access_token !== rejected) return old.access_token;
    if (!old.refresh_token || old.refresh_token === this.deadRefreshToken) {
      if (usableOld) return old.access_token;
      throw new ProxyError(503, "grok_login_required", "Grok session expired. Run the grok login command.");
    }
    if (now < this.backoffUntil) {
      if (usableOld) return old.access_token;
      throw new ProxyError(503, "grok_auth_backoff", "Grok token refresh is failing; retrying later.");
    }

    let resp: TokenResponse;
    try {
      const d = await discover(this.opts.issuer);
      resp = await tokenRequest(d.token_endpoint, { grant_type: "refresh_token", refresh_token: old.refresh_token, client_id: CLIENT_ID });
    } catch (e) {
      this.failures++;
      this.backoffUntil = this.now() + Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (this.failures - 1));
      const oe = e instanceof OAuthError ? e : undefined;
      if (oe?.code === "invalid_grant") this.deadRefreshToken = old.refresh_token;
      console.error(JSON.stringify({ level: "warn", event: "grok_refresh_failed", code: oe?.code ?? "discovery_failed", failures: this.failures }));
      if (oe?.blocked) throw new ProxyError(403, "account_blocked", "xAI reported an account block during token refresh.", true);
      if (usableOld) return old.access_token;
      throw new ProxyError(502, "grok_refresh_failed", "Grok token refresh failed.");
    }

    const next: AuthFile = {
      ...f, version: 1, tokens: storedFrom(resp, old, this.now()), updated_at: new Date(this.now()).toISOString(),
    };
    // Persist the rotated refresh token BEFORE the new access token is handed out.
    writeAuthFile(this.opts.home, next);
    this.failures = 0;
    this.backoffUntil = 0;
    return next.tokens.access_token;
  }
}
