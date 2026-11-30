import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ProxyError, type JsonObject } from "../../types.js";
import { CliSessions } from "./cliSessions.js";
import type { ClaudeEnv } from "./env.js";
import { claudeProvider } from "./index.js";

/**
 * Worker-free session test: a tiny scripted worker speaks the same stdio frames as
 * server/worker/claude/worker.mjs and calls the private loopback relay exactly as the CLI does
 * (with its per-session nonce). The relay forwards to a fake Anthropic upstream. No SDK, no
 * `claude` binary, no network and no real credentials.
 */
const root = mkdtempSync(join(tmpdir(), "claude-sessions-test-"));
const workerPath = join(root, "fake-worker.mjs");
writeFileSync(workerPath, `
import { createInterface } from 'node:readline';
let start;
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
createInterface({ input: process.stdin }).on('line', async line => {
  const m = JSON.parse(line);
  if (m.type === 'start') { start = m; send({ type: 'ready' }); }
  else if (m.type === 'prompt') {
    const history = (start.history ?? []).filter(x => x.role !== 'system');
    start.history = undefined;
    const res = await fetch(start.upstream + '/v1/messages', { method: 'POST',
      headers: { 'x-api-key': start.credential.token, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: start.model, max_tokens: start.maxTokens, stream: true,
        messages: [...history, ...(m.content.length ? [{ role: 'user', content: m.content }] : [])] }) });
    const text = await res.text();
    if (!res.ok) { send({ type: 'turn_result', success: false }); return; }
    for (const chunk of text.split('\\n\\n')) {
      const data = chunk.split('\\n').find(l => l.startsWith('data: '));
      if (data) send({ type: 'native_event', event: JSON.parse(data.slice(6)) });
    }
    send({ type: 'turn_result', success: true });
  } else if (m.type === 'close') process.exit(0);
});
`);

const model = "claude-native-1";
const received: Array<{ headers: http.IncomingHttpHeaders; body: JsonObject }> = [];
const upstream = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  received.push({ headers: req.headers, body });
  const last = JSON.stringify(body.messages.at(-1));
  if (last.includes("FAIL_BLOCK")) {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "permission_error", message: "This organization has been disabled." } }));
    return;
  }
  const emit = (type: string, rest: JsonObject = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(emit("message_start", { message: { id: `msg_${received.length}`, type: "message", role: "assistant", model, content: [], stop_reason: null,
    stop_sequence: null, usage: { input_tokens: 3, output_tokens: 0 } } }) +
    emit("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
    emit("content_block_delta", { index: 0, delta: { type: "text_delta", text: `turn ${received.length}` } }) +
    emit("content_block_stop", { index: 0 }) +
    emit("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }) +
    emit("message_stop"));
});
upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

const env: ClaudeEnv = { authSource: "configured", configDir: root, autoRefresh: false, refreshWaitMs: 0, refreshCommand: [], baseUrl,
  workerPath, runtimeDir: join(root, "runtime"), sessionTtlSeconds: 3600, maxSessions: 2 };
const sessions = new CliSessions({ baseUrl, workerPath, runtimeDir: env.runtimeDir, sessionTtlSeconds: 3600, maxSessions: 2, timeoutMs: 10_000,
  resolveCredential: async () => ({ token: "synthetic-upstream-key", kind: "api_key" }) });
process.env.ANTHROPIC_API_KEY = "synthetic-upstream-key";
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
const provider = claudeProvider({ env, sessions });

after(async () => {
  await provider.shutdown!();
  upstream.closeAllConnections();
  await new Promise<void>(r => upstream.close(() => r()));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function turn(messages: JsonObject[]) {
  const ctx = { requestId: "r", principal: "key:test", model, signal: new AbortController().signal };
  const call = await provider.open({ model, max_tokens: 64, messages }, ctx);
  const events: JsonObject[] = [];
  try {
    for await (const e of call.events) events.push(e);
    call.finish(true);
  } catch (error) {
    call.finish(false, error as Error);
    throw error;
  } finally { call.close(); }
  return events;
}

test("a turn runs through the worker and the loopback relay, which injects the real credential", async () => {
  const events = await turn([{ role: "user", content: "Hello" }]);
  assert.equal(events.at(-1)!.type, "message_stop");
  assert.equal(events.find(e => e.type === "content_block_delta")!.delta.text, "turn 1");
  const { headers } = received[0];
  assert.equal(headers["x-api-key"], "synthetic-upstream-key", "the worker's nonce is replaced by the real credential");
  assert.equal(headers.authorization, undefined);
  assert.equal(sessions.sessions.size, 1);
});

test("the next request continuing the exact history reuses the live worker", async () => {
  const before = received.length;
  const first = sessions.sessions.values().next().value!;
  await turn([{ role: "user", content: "Hello" }, { role: "assistant", content: [{ type: "text", text: "turn 1" }] }, { role: "user", content: "Again" }]);
  assert.equal(received.length, before + 1);
  assert.equal(sessions.sessions.size, 1);
  assert.equal(sessions.sessions.values().next().value, first, "same live session, no history import");
  assert.deepEqual(received.at(-1)!.body.messages, [{ role: "user", content: [{ type: "text", text: "Again" }] }]);
});

test("a diverged history starts a new worker with imported history", async () => {
  await turn([{ role: "user", content: "Other" }, { role: "assistant", content: [{ type: "text", text: "made up" }] }, { role: "user", content: "Next" }]);
  assert.equal(received.at(-1)!.body.messages.length, 3);
  assert.equal(sessions.sessions.size, 2);
});

test("an upstream block response becomes a ProxyError with accountBlocked and the session is discarded", async () => {
  const size = sessions.sessions.size;
  await assert.rejects(turn([{ role: "user", content: "FAIL_BLOCK" }]),
    (e: unknown) => e instanceof ProxyError && e.status === 403 && e.code === "permission_error" && e.accountBlocked && !e.message.includes("disabled"));
  assert.ok(sessions.sessions.size <= size, "the failed session is not kept");
});

test("unknown nonces cannot use the loopback relay", async () => {
  const relay = await sessions.upstream.register({ active: true, calls: 0, scope: "", model });
  try {
    const res = await fetch(relay.base + "/v1/messages", { method: "POST", headers: { "x-api-key": "not-a-session-nonce", "content-type": "application/json" }, body: "{}" });
    assert.equal(res.status, 401);
    const wrongModel = await fetch(relay.base + "/v1/messages", { method: "POST", headers: { "x-api-key": relay.token, "content-type": "application/json" },
      body: JSON.stringify({ model: "other-model", messages: [] }) });
    assert.equal(wrongModel.status, 409);
  } finally { relay.close(); }
});
