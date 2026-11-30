import { createHash } from "node:crypto";
import type { AuthStatus } from "../../types.js";
import { readRefreshRecord } from "./authRefreshStatus.js";
import { readClaudeCliCredentials } from "./claudeCliCredentials.js";
import type { ClaudeEnv } from "./env.js";

export type Credential = { token: string; kind: "oauth" | "api_key"; stateIdentity?: string };

/** Secrets are used only in a local binding digest, never stored or logged. */
export function upstreamStateScope(base: string, credential: Credential): string {
  return createHash("sha256").update(JSON.stringify([base, credential.kind, credential.stateIdentity ?? credential.token])).digest("hex");
}

const printable = (token: string) => token.length > 0 && !/[^\x21-\x7e]/.test(token);

/** Current upstream credential: configured env token, or the official CLI login volume. */
export function currentCredential(env: ClaudeEnv): Credential | null {
  if (env.authSource === "claude_cli") return readClaudeCliCredentials(env.configDir, Date.now(), env.autoRefresh).credential;
  const oauth = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (oauth && printable(oauth)) return { token: oauth, kind: "oauth" };
  const key = process.env.ANTHROPIC_API_KEY;
  if (key && printable(key)) return { token: key, kind: "api_key" };
  return null;
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); }
  signal?.addEventListener("abort", done, { once: true });
});

/**
 * Resolve the credential, waiting (asynchronously, bounded by CLAUDE_AUTH_REFRESH_WAIT_MS) while the
 * refresh helper reports an in-flight CLI token refresh, so a request does not race the token swap.
 */
export async function resolveCredential(env: ClaudeEnv, signal?: AbortSignal): Promise<Credential | null> {
  if (env.autoRefresh && env.refreshWaitMs > 0) {
    const deadline = Date.now() + env.refreshWaitMs;
    while (!signal?.aborted && Date.now() < deadline) {
      const refresh = readRefreshRecord(env.configDir);
      // A stale "refreshing" record (helper killed) does not block requests.
      if (refresh?.state !== "refreshing" || Date.now() - Date.parse(refresh.checked_at) >= 75_000) break;
      await sleep(Math.min(250, Math.max(1, deadline - Date.now())), signal);
    }
  }
  return currentCredential(env);
}

/** Local readiness only; never contacts Anthropic. */
export function credentialStatus(env: ClaudeEnv): AuthStatus {
  if (env.authSource === "configured") {
    return currentCredential(env) ? { state: "ready", detail: process.env.CLAUDE_CODE_OAUTH_TOKEN ? "oauth_token" : "api_key" }
      : { state: "login_required", detail: "Set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY." };
  }
  const { status } = readClaudeCliCredentials(env.configDir, Date.now(), env.autoRefresh);
  const expiresAt = status.expires_at ?? undefined;
  switch (status.state) {
    case "ready": return { state: "ready", ...(expiresAt ? { expiresAt } : {}) };
    case "expired": return { state: "expired", ...(expiresAt ? { expiresAt } : {}),
      detail: status.refresh_available && env.autoRefresh ? "refresh_pending" : "login_required" };
    case "login_required": return { state: "login_required", detail: "Run the Claude CLI login for CLAUDE_CONFIG_DIR." };
    default: return { state: "error", detail: `credential_store_${status.state}` };
  }
}
