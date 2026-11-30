// Regression tests for conversation-loss risks with many and long-running sessions.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createApp } from "./app.js";
import { KeyRing } from "./auth.js";
import { Breaker } from "./breaker.js";
import { loadConfig } from "./config.js";
import { CliSessions } from "./providers/claude/cliSessions.js";
import { Readiness } from "./readiness.js";
import { SseDecoder } from "./sse.js";
import { StateCodec } from "./state.js";
import { FakeProvider, TEST_KEY, TEST_STATE_KEY, fakeRegistry } from "./testing/fake.js";
import { reasoningCodec } from "./translate/responsesToMessages.js";
import { prepareResponsesRequest } from "./translate/responsesToMessagesRequest.js";
import { ResponsesError } from "./translate/responsesToMessagesTypes.js";
import type { JsonObject } from "./types.js";

const model = "claude-model";
const context = { model, principal: "key:1", upstream: "claude" };
const thinking = { type: "thinking", thinking: "t", signature: "anthropic-signature" };
const fn = { type: "function", name: "lookup", parameters: { type: "object", properties: {} }, strict: false };

function prepare(state: StateCodec, input: JsonObject[], reports: string[], tools: JsonObject[] = []) {
  return prepareResponsesRequest({ model, input, tools, store: false }, {
    codec: reasoningCodec(state), context, defaultMaxTokens: 8192, defaultThinkingBudget: 1024,
    report: reason => { reports.push(reason); },
  });
}
const user = (text: string) => ({ type: "message", role: "user", content: text });
const assistant = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });

test("Claude via Responses: stale thinking in earlier turns is dropped and reported; the turn being continued still needs it", () => {
  const state = new StateCodec(TEST_STATE_KEY, 3600);
  const otherModel = reasoningCodec(state).seal(thinking, { ...context, model: "claude-older" }, "rs_1");
  const reasoning = (capsule: string) => ({ type: "reasoning", id: "rs_1", encrypted_content: capsule, summary: [] });

  // Model switch, earlier turn: continue without it.
  const reports: string[] = [];
  const ok = prepare(state, [user("q1"), reasoning(otherModel), assistant("a1"), user("q2")], reports);
  assert.deepEqual(reports, ["other_scope"]);
  assert.ok(!JSON.stringify(ok.nativeBody.messages).includes("anthropic-signature"));

  // Model switch inside the tool loop being continued: Claude needs the signed thinking -> 409.
  assert.throws(() => prepare(state, [user("q1"), reasoning(otherModel),
    { type: "function_call", call_id: "c1", name: "lookup", arguments: "{}" },
    { type: "function_call_output", call_id: "c1", output: "r" }], [], [fn]),
  (e: unknown) => e instanceof ResponsesError && e.status === 409);

  // Expired capsule in an earlier turn: dropped and reported.
  const same = reasoningCodec(state).seal(thinking, context, "rs_2");
  const realNow = Date.now;
  Date.now = () => realNow() + 7200_000;
  try {
    const r: string[] = [];
    prepare(state, [user("q1"), { ...reasoning(same), id: "rs_2" }, assistant("a1"), user("q2")], r);
    assert.deepEqual(r, ["expired"]);
  } finally { Date.now = realNow; }

  // Corrupted (same scope) is never dropped silently, even in an earlier turn.
  const body = same.slice(same.lastIndexOf(".") + 1);
  const corrupted = same.slice(0, same.lastIndexOf(".") + 1) + (body[0] === "A" ? "B" : "A") + body.slice(1);
  assert.throws(() => prepare(state, [user("q1"), { ...reasoning(corrupted), id: "rs_2" }, assistant("a1"), user("q2")], []),
    (e: unknown) => e instanceof ResponsesError && e.status === 409);
});

test("capsules default to a 90-day lifetime (long sessions), configurable up to a year", () => {
  const saved = process.env.STATE_TTL_SECONDS;
  try {
    delete process.env.STATE_TTL_SECONDS;
    assert.equal(loadConfig().stateTtlSeconds, 90 * 24 * 3600);
    process.env.STATE_TTL_SECONDS = String(365 * 24 * 3600);
    assert.equal(loadConfig().stateTtlSeconds, 365 * 24 * 3600);
  } finally {
    if (saved === undefined) delete process.env.STATE_TTL_SECONDS; else process.env.STATE_TTL_SECONDS = saved;
  }
});

test("a large upstream event (e.g. a base64 image in response.completed) is accepted", () => {
  const d = new SseDecoder();
  const big = "A".repeat(10 * 1024 * 1024);
  const out = [...d.write(Buffer.from(`data: ${JSON.stringify({ type: "response.completed", response: { output: [{ result: big }] } })}\n\n`)), ...d.end()];
  assert.equal(out[0].response.output[0].result.length, big.length);
});

test("draining: running turns finish, new turns get 503 shutting_down, health stays up", async () => {
  const lifecycle = { inflight: 0, draining: false };
  const app = createApp({
    registry: fakeRegistry([{ alias: "m", provider: "claude", model: "m" }]),
    providers: new Map([["claude", new FakeProvider("claude", "messages")]]),
    keys: new KeyRing([TEST_KEY]), breaker: new Breaker(), state: new StateCodec(TEST_STATE_KEY, 3600),
    timeoutMs: 10_000, readiness: new Readiness(0),
  }, lifecycle);
  await new Promise<void>(r => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const post = () => fetch(`${base}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": TEST_KEY },
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
  try {
    assert.equal((await post()).status, 200);
    assert.equal(lifecycle.inflight, 0, "finished requests are not counted");
    lifecycle.draining = true;
    const refused = await post();
    assert.equal(refused.status, 503);
    assert.equal((await refused.json()).error.code, "shutting_down");
    assert.equal((await fetch(`${base}/health`)).status, 200);
  } finally { await new Promise<void>(r => app.close(() => r())); }
});

test("Claude pool: a full pool waits for a free worker instead of failing at once, and counts it", async () => {
  const sessions = new CliSessions({ baseUrl: "http://127.0.0.1:9", workerPath: "unused", runtimeDir: "unused", sessionTtlSeconds: 3600,
    maxSessions: 1, capacityWaitMs: 300, timeoutMs: 1000, resolveCredential: async () => null });
  const busy = { closed: false, busy: true, upstream: { active: true }, lastUsed: 0, close() { this.closed = true; sessions.sessions.delete("s1"); } };
  sessions.sessions.set("s1", busy as never);
  const makeRoom = (sessions as unknown as { makeRoom(signal?: AbortSignal): Promise<void> }).makeRoom.bind(sessions);
  try {
    const started = Date.now();
    await assert.rejects(makeRoom(), (e: { code?: string; status?: number }) => e.code === "cli_capacity" && e.status === 503);
    assert.ok(Date.now() - started >= 250, "waited before refusing");
    assert.equal(sessions.stats.capacityRejections, 1);

    setTimeout(() => { busy.busy = false; busy.upstream.active = false; }, 100);
    await makeRoom();
    assert.ok(busy.closed, "the worker that became idle was recycled");
    assert.equal(sessions.stats.evictions, 1);
    assert.equal(sessions.stats.capacityWaits, 2);
  } finally {
    sessions.sessions.clear();
    await sessions.upstream.close();
  }
});
