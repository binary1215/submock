import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { StateCodec } from "../../state.js";
import { TEST_STATE_KEY, messagesEvents, readSse, startTestServer } from "../../testing/fake.js";
import "../../translate/responsesToMessages.js";
import { ProxyError, type JsonObject } from "../../types.js";
import { CliBackendError } from "./cliProtocol.js";
import type { CliUpstreamTurn } from "./cliUpstream.js";
import type { CliCompactionResult } from "./cliSessions.js";
import type { ClaudeEnv } from "./env.js";
import { claudeProvider, type SessionBackend, type SessionLike } from "./index.js";

const env: ClaudeEnv = {
  authSource: "configured", configDir: "/nonexistent", autoRefresh: false, refreshWaitMs: 0, refreshCommand: [],
  baseUrl: "https://api.anthropic.com", workerPath: "/nonexistent/worker.mjs", runtimeDir: "/nonexistent",
  sessionTtlSeconds: 3600, maxSessions: 2,
};

/** Scriptable stand-in for a CLI worker session: no worker, network or credentials. */
class StubSession implements SessionLike {
  readonly upstream: CliUpstreamTurn = { active: true, calls: 0, scope: "", model: "" };
  committed?: JsonObject[];
  failed?: Error;
  closed = false;
  constructor(private readonly script: { events: JsonObject[]; error?: Error; failure?: CliUpstreamTurn["failure"] }) {}
  async *events() {
    for (const e of this.script.events) yield structuredClone(e);
    if (this.script.error) {
      if (this.script.failure) this.upstream.failure = this.script.failure;
      throw this.script.error;
    }
  }
  commit(messages: JsonObject[]) { this.committed = messages; }
  fail(error: Error) { this.failed = error; this.closed = true; }
  close() { this.closed = true; }
}

class StubBackend implements SessionBackend {
  readonly acquired: Array<{ body: JsonObject; principal: string; kind: string }> = [];
  readonly sessions: StubSession[] = [];
  detached = 0;
  script: { events?: JsonObject[]; error?: Error; failure?: CliUpstreamTurn["failure"]; acquireError?: Error } = {};
  compactResult?: CliCompactionResult;
  async acquire(body: JsonObject, principal: string, credential: { kind: string }) {
    if (this.script.acquireError) throw this.script.acquireError;
    this.acquired.push({ body, principal, kind: credential.kind });
    const session = new StubSession({ events: this.script.events ?? messagesEvents(body.model), error: this.script.error, failure: this.script.failure });
    this.sessions.push(session);
    return { session, messages: body.messages, detach: () => { this.detached++; } };
  }
  async compact(): Promise<CliCompactionResult> {
    if (!this.compactResult) throw new CliBackendError("cli_compaction_failed", "CLI compaction failed.", 502);
    return this.compactResult;
  }
  async close() {}
}

const backend = new StubBackend();
const state = new StateCodec(TEST_STATE_KEY, 3600);
const provider = claudeProvider({ env, sessions: backend, state,
  responses: { applyPatchMode: "reject", developerMessageMode: "reject", defaultMaxTokens: 4096, defaultThinkingBudget: 1024 } });
let server: Awaited<ReturnType<typeof startTestServer>>;
const saved = { oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN, key: process.env.ANTHROPIC_API_KEY };

before(async () => {
  server = await startTestServer([provider], [{ alias: "sonnet", provider: "claude", model: "claude-native-1" }]);
});
after(async () => {
  await server.close();
  if (saved.oauth === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = saved.oauth;
  if (saved.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved.key;
});
beforeEach(() => {
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat-synthetic-test";
  delete process.env.ANTHROPIC_API_KEY;
  backend.script = {}; backend.acquired.length = 0; backend.sessions.length = 0; backend.detached = 0; backend.compactResult = undefined;
});

test("identity and protocol", async () => {
  assert.equal(provider.id, "claude");
  assert.equal(provider.protocol, "messages");
  assert.deepEqual(await provider.status(), { state: "ready", detail: "oauth_token" });
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  assert.equal((await provider.status()).state, "login_required");
});

test("/v1/messages streams the session's native events and commits before the terminal", async () => {
  const r = await server.post("/v1/messages", { model: "sonnet", stream: true, max_tokens: 64, messages: [{ role: "user", content: "Hi" }] });
  const events = await readSse(r);
  assert.equal(events.at(-1)!.type, "message_stop");
  assert.equal(backend.acquired[0].body.model, "claude-native-1");
  assert.equal(backend.acquired[0].kind, "oauth");
  assert.equal(backend.acquired[0].principal.length > 0, true);
  const session = backend.sessions[0];
  assert.deepEqual(session.committed, [{ role: "user", content: "Hi" }]);
  assert.equal(session.failed, undefined);
  assert.equal(backend.detached, 1);
  assert.equal(r.headers.get("x-claude-proxy-cli-session"), null, "no session id header");
});

test("/v1/responses is translated and the non-stream result is accumulated", async () => {
  const r = await server.post("/v1/responses", { model: "sonnet", input: "Hi" });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.status, "completed");
  assert.equal(body.output[0].content[0].text, "Hi");
  assert.deepEqual(backend.acquired[0].body.messages, [{ role: "user", content: [{ type: "text", text: "Hi" }] }]);
  assert.ok(backend.sessions[0].committed);
});

test("missing credential is a clean 503 without touching the session backend", async () => {
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const r = await server.post("/v1/messages", { model: "sonnet", max_tokens: 8, messages: [{ role: "user", content: "Hi" }] });
  assert.equal(r.status, 503);
  assert.equal(backend.acquired.length, 0);
});

test("CLI contract errors keep their status and code", async () => {
  backend.script.acquireError = new CliBackendError("unsupported_cli_control", "Sampling and stop-sequence overrides require the HTTP backend.");
  const r = await server.post("/v1/messages", { model: "sonnet", max_tokens: 8, temperature: 0.2, messages: [{ role: "user", content: "Hi" }] });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error.message, /Sampling/);
});

test("upstream HTTP failure keeps its status, never echoes the body, and discards the session", async () => {
  backend.script = { events: [], error: new CliBackendError("cli_inference_failed", "The CLI inference turn failed.", 502),
    failure: { status: 429, contentType: "application/json", body: Buffer.from(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "PRIVATE detail" } })) } };
  const r = await server.post("/v1/messages", { model: "sonnet", max_tokens: 8, messages: [{ role: "user", content: "Hi" }] });
  assert.equal(r.status, 429);
  const text = await r.text();
  assert.ok(!text.includes("PRIVATE"));
  assert.ok(backend.sessions[0].failed);
  assert.equal(backend.sessions[0].committed, undefined);
  assert.equal(server.breaker.isOpen("claude"), false);
});

test("compact seals the CLI-compacted history as an anthropic-compaction capsule the translator restores", async () => {
  const compacted = [{ role: "user", content: [{ type: "text", text: "Summary of earlier work" }] }];
  backend.compactResult = { compacted: true, messages: compacted, summary: "Summary", providerCalls: 1,
    usage: { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 2, cacheCreation5mTokens: null, cacheCreation1hTokens: null, usageComplete: true } };
  const res = await server.post("/v1/responses/compact", { model: "sonnet", input: [{ role: "user", content: "Old" }, { role: "assistant", content: "Answer" }] });
  assert.equal(res.status, 200);
  const result = await res.json();
  assert.equal(result.object, "response.compaction");
  assert.deepEqual(result.usage, { input_tokens: 12, output_tokens: 5, total_tokens: 17, input_tokens_details: { cached_tokens: 2, cache_write_tokens: 0 } });
  const item = result.output.at(-1);
  assert.equal(item.type, "compaction");
  assert.ok(state.isCapsule(item.encrypted_content));
  const principal = backend.acquired.length ? backend.acquired[0].principal : undefined;
  assert.equal(principal, undefined, "compaction never starts an inference session");
  assert.equal(state.open("anthropic-compaction", item.encrypted_content, { provider: "claude", model: "claude-native-1", principal: "key:other" }), undefined);

  const r = await server.post("/v1/responses", { model: "sonnet", input: [item, { role: "user", content: "Continue" }] });
  assert.equal(r.status, 200);
  assert.deepEqual(backend.acquired.at(-1)!.body.messages, [{ role: "user", content: [{ type: "text", text: "Summary of earlier work" }, { type: "text", text: "Continue" }] }]);

  backend.compactResult = undefined;
  const ctx = { requestId: "r", principal: "key:a", model: "claude-native-1", signal: new AbortController().signal };
  await assert.rejects(provider.compact!({ model: "sonnet", input: [{ role: "user", content: "Old" }, { role: "assistant", content: "A" }] }, ctx),
    (e: unknown) => e instanceof ProxyError && e.status === 502 && e.code === "cli_compaction_failed");
});

// Runs last: a tripped breaker stays open for the shared test server.
test("an account-block signal in the upstream error trips the breaker", async () => {
  backend.script = { events: [], error: new CliBackendError("cli_inference_failed", "x", 502),
    failure: { status: 403, contentType: "application/json", body: Buffer.from('{"type":"error","error":{"type":"permission_error","message":"This organization has been disabled."}}') } };
  const r = await server.post("/v1/messages", { model: "sonnet", max_tokens: 8, messages: [{ role: "user", content: "Hi" }] });
  assert.equal(r.status, 403);
  assert.equal(server.breaker.isOpen("claude"), true);
  const again = await server.post("/v1/messages", { model: "sonnet", max_tokens: 8, messages: [{ role: "user", content: "Hi" }] });
  assert.equal(again.status, 503);
});
