import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { saveRefreshRecord } from "./authRefreshStatus.js";
import { readClaudeCliCredentials } from "./claudeCliCredentials.js";
import { observeAuthSession, readAuthSnapshot } from "./claudeCliSession.js";
import { credentialStatus, currentCredential, resolveCredential, upstreamStateScope } from "./credentials.js";
import { loadClaudeEnv, type ClaudeEnv } from "./env.js";

// Ported from providers/claude/tests/cli-auth.test.mjs and cli-upstream-refresh.test.mjs (credential parts).
const dir = mkdtempSync(join(tmpdir(), "claude-cred-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const file = join(dir, ".credentials.json");
const write = (oauth: unknown) => writeFileSync(file, JSON.stringify(oauth === undefined ? {} : { claudeAiOauth: oauth }));
const env = (over: Partial<ClaudeEnv> = {}): ClaudeEnv => ({
  authSource: "claude_cli", configDir: dir, autoRefresh: false, refreshWaitMs: 0, refreshCommand: [], baseUrl: "https://api.anthropic.com",
  workerPath: "w", runtimeDir: "r", sessionTtlSeconds: 3600, maxSessions: 1, ...over,
});
const future = Date.now() + 3_600_000;

test("CLI credential store: ready, expired, logged out, malformed and oversized states", () => {
  rmSync(file, { force: true });
  assert.equal(readClaudeCliCredentials(dir).status.state, "login_required");
  write({ accessToken: "sk-ant-oat-synthetic", expiresAt: future, refreshToken: "sk-ant-ort-synthetic" });
  const ready = readClaudeCliCredentials(dir);
  assert.equal(ready.status.state, "ready");
  assert.equal(ready.status.refresh_available, true);
  assert.deepEqual(ready.credential, { token: "sk-ant-oat-synthetic", kind: "oauth" });
  assert.ok(!JSON.stringify(ready.status).includes("sk-ant"), "status never carries a token");
  write({ accessToken: "sk-ant-oat-synthetic", expiresAt: Date.now() - 1000 });
  assert.equal(readClaudeCliCredentials(dir).status.state, "expired");
  assert.equal(readClaudeCliCredentials(dir).credential, null);
  write(undefined);
  assert.equal(readClaudeCliCredentials(dir).status.state, "login_required");
  write({ accessToken: "has space", expiresAt: future });
  assert.equal(readClaudeCliCredentials(dir).status.state, "invalid");
  writeFileSync(file, "{not json");
  assert.equal(readClaudeCliCredentials(dir).status.state, "invalid");
  writeFileSync(file, "x".repeat(300 * 1024));
  assert.equal(readClaudeCliCredentials(dir).status.state, "invalid");
});

test("status() maps local readiness without any model call", () => {
  write({ accessToken: "sk-ant-oat-synthetic", expiresAt: future });
  const ready = credentialStatus(env());
  assert.equal(ready.state, "ready");
  assert.equal(ready.expiresAt, new Date(future).toISOString());
  write({ accessToken: "sk-ant-oat-synthetic", expiresAt: Date.now() - 1, refreshToken: "r" });
  assert.deepEqual({ ...credentialStatus(env({ autoRefresh: true })), expiresAt: undefined }, { state: "expired", expiresAt: undefined, detail: "refresh_pending" });
  rmSync(file);
  assert.equal(credentialStatus(env()).state, "login_required");
});

test("configured mode prefers CLAUDE_CODE_OAUTH_TOKEN, then ANTHROPIC_API_KEY", () => {
  const saved = [process.env.CLAUDE_CODE_OAUTH_TOKEN, process.env.ANTHROPIC_API_KEY];
  try {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "oat-synthetic"; process.env.ANTHROPIC_API_KEY = "key-synthetic";
    assert.deepEqual(currentCredential(env({ authSource: "configured" })), { token: "oat-synthetic", kind: "oauth" });
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    assert.deepEqual(currentCredential(env({ authSource: "configured" })), { token: "key-synthetic", kind: "api_key" });
    delete process.env.ANTHROPIC_API_KEY;
    assert.equal(currentCredential(env({ authSource: "configured" })), null);
    assert.equal(credentialStatus(env({ authSource: "configured" })).state, "login_required");
  } finally {
    if (saved[0] === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = saved[0];
    if (saved[1] === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved[1];
  }
});

test("in-flight refresh is awaited asynchronously, bounded, and abortable", async () => {
  write({ accessToken: "sk-ant-oat-before", expiresAt: future, refreshToken: "r" });
  const record = { state: "refreshing" as const, checked_at: new Date().toISOString(), last_success_at: null, next_attempt_at: null,
    failures: 0, successes: 0, reason: null, access_digest: null, refresh_digest: null };
  saveRefreshRecord(dir, record);
  // The helper swaps the token and finishes while the request waits.
  setTimeout(() => {
    write({ accessToken: "sk-ant-oat-after", expiresAt: future, refreshToken: "r" });
    saveRefreshRecord(dir, { ...record, state: "refreshed" });
  }, 300);
  let started = Date.now();
  assert.equal((await resolveCredential(env({ autoRefresh: true, refreshWaitMs: 5000 })))?.token, "sk-ant-oat-after");
  assert.ok(Date.now() - started >= 250);

  saveRefreshRecord(dir, record);
  started = Date.now();
  assert.equal((await resolveCredential(env({ autoRefresh: true, refreshWaitMs: 400 })))?.token, "sk-ant-oat-after");
  assert.ok(Date.now() - started < 2000, "bounded by CLAUDE_AUTH_REFRESH_WAIT_MS");

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  started = Date.now();
  await resolveCredential(env({ autoRefresh: true, refreshWaitMs: 60_000 }), controller.signal);
  assert.ok(Date.now() - started < 2000, "abort ends the wait");

  saveRefreshRecord(dir, { ...record, checked_at: new Date(Date.now() - 80_000).toISOString() });
  started = Date.now();
  await resolveCredential(env({ autoRefresh: true, refreshWaitMs: 60_000 }));
  assert.ok(Date.now() - started < 1000, "a stale refreshing record does not block");
});

test("an observed CLI auth session gives a stable state scope across token refresh", () => {
  write({ accessToken: "sk-ant-oat-one", expiresAt: future, refreshToken: "r" });
  writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "acct", organizationUuid: "org" } }));
  observeAuthSession(dir, readAuthSnapshot(dir)!);
  const credential = readClaudeCliCredentials(dir, Date.now(), true).credential!;
  assert.match(credential.stateIdentity!, /^cli-session:/);
  assert.notEqual(upstreamStateScope("https://api.anthropic.com", credential), upstreamStateScope("https://api.anthropic.com", { token: "sk-ant-oat-one", kind: "oauth" }));
});

test("provider env is validated and CLAUDE_* scoped", () => {
  const saved = { ...process.env };
  try {
    process.env.CLAUDE_AUTH_SOURCE = "nope";
    assert.throws(() => loadClaudeEnv(), /CLAUDE_AUTH_SOURCE/);
    process.env.CLAUDE_AUTH_SOURCE = "configured"; process.env.CLAUDE_AUTH_AUTO_REFRESH = "true";
    assert.throws(() => loadClaudeEnv(), /requires CLAUDE_AUTH_SOURCE=claude_cli/);
    delete process.env.CLAUDE_AUTH_AUTO_REFRESH;
    process.env.CLAUDE_CLI_MAX_SESSIONS = "0";
    assert.throws(() => loadClaudeEnv(), /CLAUDE_CLI_MAX_SESSIONS/);
    process.env.CLAUDE_CLI_MAX_SESSIONS = "3"; process.env.CLAUDE_CLI_SESSION_TTL_SECONDS = "120";
    const loaded = loadClaudeEnv();
    assert.equal(loaded.maxSessions, 3);
    assert.equal(loaded.sessionTtlSeconds, 120);
    assert.match(loaded.workerPath.replaceAll("\\", "/"), /worker\/claude\/worker\.mjs$/);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});
