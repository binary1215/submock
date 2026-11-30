/**
 * ChatGPT OAuth credential store, ported from GPTMock `infra/auth.py`.
 *
 * auth.json layout is GPTMock's, so an existing GPTMock credential volume can be mounted as
 * CHATGPT_HOME unchanged:
 *   { "tokens": { "id_token", "access_token", "refresh_token", "account_id" }, "last_refresh": ISO }
 * Unknown top-level fields are preserved on rewrite. Tokens are never logged.
 */
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { ProxyError, type AuthStatus, type JsonObject } from "../../types.js";

export const CLIENT_ID_DEFAULT = "app_EMoamEEZ73f0CkXaXp7hrann";
export const ISSUER_DEFAULT = "https://auth.openai.com";
export const OAUTH_SCOPE = "openid profile email offline_access";

/** Refresh this long before the access token's `exp`. */
const REFRESH_SKEW_MS = 5 * 60_000;
/** Without an `exp` claim, refresh this long after `last_refresh` (GPTMock: 55 minutes). */
const REFRESH_AGE_MS = 55 * 60_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 5 * 60_000;
const REFRESH_TIMEOUT_MS = 30_000;

export interface AuthFile extends JsonObject {
  tokens?: { id_token?: string; access_token?: string; refresh_token?: string; account_id?: string; [k: string]: unknown };
  last_refresh?: string;
}

export interface Credentials { accessToken: string; accountId: string }

export function parseJwtClaims(token: unknown): JsonObject | undefined {
  if (typeof token !== "string" || token.split(".").length !== 3) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return claims && typeof claims === "object" && !Array.isArray(claims) ? claims : undefined;
  } catch { return undefined; }
}

export function deriveAccountId(idToken: unknown): string | undefined {
  const auth = parseJwtClaims(idToken)?.["https://api.openai.com/auth"];
  const id = auth && typeof auth === "object" ? auth.chatgpt_account_id : undefined;
  return typeof id === "string" && id ? id : undefined;
}

/** Access token expiry in ms since epoch, if it carries a numeric `exp`. */
export function tokenExpiry(token: unknown): number | undefined {
  const exp = parseJwtClaims(token)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : undefined;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** Write `data` to `path` atomically: a fresh 0600 temp file in the same directory, then rename. */
export function writeFileAtomic(path: string, dir: string, data: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.auth.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
  closeSync(fd);
  try { renameSync(tmp, path); } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

export interface AuthOptions {
  home: string;
  issuer?: string;
  clientId?: string;
  now?: () => number;
}

export class ChatGptAuth {
  readonly path: string;
  readonly issuer: string;
  readonly clientId: string;
  private readonly now: () => number;
  private inflight?: Promise<Credentials>;
  private failures = 0;
  private nextAttemptAt = 0;

  constructor(readonly opts: AuthOptions) {
    this.path = join(opts.home, "auth.json");
    this.issuer = (opts.issuer ?? ISSUER_DEFAULT).replace(/\/+$/, "");
    this.clientId = opts.clientId ?? CLIENT_ID_DEFAULT;
    this.now = opts.now ?? Date.now;
  }

  read(): AuthFile | undefined {
    try {
      const data = JSON.parse(readFileSync(this.path, "utf8"));
      return data && typeof data === "object" && !Array.isArray(data) ? data : undefined;
    } catch { return undefined; }
  }

  write(auth: AuthFile): void {
    writeFileAtomic(this.path, this.opts.home, JSON.stringify(auth, null, 2));
  }

  /** Persist a fresh login (GPTMock `persist_auth` shape). */
  saveLogin(tokens: { id_token?: string; access_token?: string; refresh_token?: string }): void {
    const existing = this.read() ?? {};
    this.write({
      ...existing,
      tokens: {
        id_token: tokens.id_token ?? "",
        access_token: tokens.access_token ?? "",
        refresh_token: tokens.refresh_token ?? "",
        account_id: deriveAccountId(tokens.id_token) ?? "",
      },
      last_refresh: new Date(this.now()).toISOString(),
    });
    this.failures = 0;
    this.nextAttemptAt = 0;
  }

  private needsRefresh(auth: AuthFile): boolean {
    const access = str(auth.tokens?.access_token);
    if (!access) return true;
    const exp = tokenExpiry(access);
    if (exp !== undefined) return exp <= this.now() + REFRESH_SKEW_MS;
    const last = typeof auth.last_refresh === "string" ? Date.parse(auth.last_refresh) : NaN;
    if (Number.isFinite(last)) return last <= this.now() - REFRESH_AGE_MS;
    return false;
  }

  /** True when the access token is present and not past its `exp` (no skew). */
  private usable(auth: AuthFile): boolean {
    const access = str(auth.tokens?.access_token);
    if (!access) return false;
    const exp = tokenExpiry(access);
    return exp === undefined || exp > this.now();
  }

  private creds(auth: AuthFile): Credentials {
    const accessToken = str(auth.tokens?.access_token);
    const accountId = str(auth.tokens?.account_id) ?? deriveAccountId(auth.tokens?.id_token);
    if (!accessToken || !accountId) throw loginRequired();
    return { accessToken, accountId };
  }

  /** Local readiness, no network. */
  status(): AuthStatus {
    const auth = this.read();
    const access = str(auth?.tokens?.access_token);
    const refresh = str(auth?.tokens?.refresh_token);
    if (!auth || (!access && !refresh)) return { state: "login_required", detail: "Run the ChatGPT login (node dist/providers/chatgpt/login.js)." };
    const exp = tokenExpiry(access);
    const expiresAt = exp !== undefined ? new Date(exp).toISOString() : undefined;
    if (access && this.usable(auth)) return { state: "ready", ...(expiresAt ? { expiresAt } : {}) };
    if (refresh && this.failures === 0) return { state: "ready", ...(expiresAt ? { expiresAt } : {}), detail: "Access token expired; it is refreshed on the next request." };
    return { state: "expired", ...(expiresAt ? { expiresAt } : {}), detail: refresh ? "Token refresh is failing." : "No refresh token; log in again." };
  }

  /**
   * Current credentials, refreshing before expiry. `force` refreshes even if the token looks
   * fresh (upstream said 401); pass the rejected token as `stale` so concurrent callers that
   * already got a rotated token do not refresh twice.
   */
  async credentials(force = false, stale?: string): Promise<Credentials> {
    const auth = this.read();
    if (!auth?.tokens) throw loginRequired();
    const current = str(auth.tokens.access_token);
    const refreshDue = force ? current === stale || !current : this.needsRefresh(auth);
    if (!refreshDue) return this.creds(auth);
    if (!str(auth.tokens.refresh_token)) {
      if (!force && this.usable(auth)) return this.creds(auth);
      throw loginRequired();
    }
    if (this.inflight) return this.inflight;
    if (this.now() < this.nextAttemptAt) {
      if (!force && this.usable(auth)) return this.creds(auth);
      throw new ProxyError(503, "chatgpt_auth_unavailable", "ChatGPT token refresh is backing off after a failure; retry later.");
    }
    this.inflight = this.refresh(force).finally(() => { this.inflight = undefined; });
    return this.inflight;
  }

  private async refresh(force: boolean): Promise<Credentials> {
    // Re-read: another writer (a concurrent login) may have rotated the token already.
    const auth = this.read() ?? {};
    const tokens = { ...(auth.tokens ?? {}) };
    const refreshToken = str(tokens.refresh_token);
    if (!refreshToken) throw loginRequired();
    let status = 0;
    let data: JsonObject | undefined;
    try {
      const res = await fetch(`${this.issuer}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: this.clientId, scope: OAUTH_SCOPE }),
        signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      });
      status = res.status;
      const text = await res.text();
      if (res.ok) { try { data = JSON.parse(text); } catch { data = undefined; } }
    } catch { status = 0; }

    const accessToken = str(data?.access_token);
    if (!accessToken) {
      this.failures++;
      this.nextAttemptAt = this.now() + Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (this.failures - 1));
      console.error(JSON.stringify({ level: "warn", event: "chatgpt_refresh_failed", status, failures: this.failures }));
      if (!force && this.usable(auth)) return this.creds(auth);
      if (status === 400 || status === 401 || status === 403) throw loginRequired();
      throw new ProxyError(503, "chatgpt_auth_unavailable", "ChatGPT token refresh failed; retry later.");
    }
    this.failures = 0;
    this.nextAttemptAt = 0;
    tokens.access_token = accessToken;
    const idToken = str(data?.id_token);
    if (idToken) tokens.id_token = idToken; // a refresh response may omit id_token: keep the old one
    const newRefresh = str(data?.refresh_token);
    if (newRefresh) tokens.refresh_token = newRefresh;
    const accountId = deriveAccountId(idToken) ?? str(tokens.account_id) ?? deriveAccountId(tokens.id_token);
    if (accountId) tokens.account_id = accountId;
    const updated: AuthFile = { ...auth, tokens, last_refresh: new Date(this.now()).toISOString() };
    try { this.write(updated); } catch {
      console.error(JSON.stringify({ level: "error", event: "chatgpt_auth_persist_failed" }));
    }
    return this.creds(updated);
  }
}

export const loginRequired = () =>
  new ProxyError(401, "chatgpt_login_required", "ChatGPT credentials are missing or expired; run the ChatGPT login.");
