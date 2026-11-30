import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { FakeProvider, TEST_KEY, readSse, startTestServer } from "./testing/fake.js";
import { ProxyError } from "./types.js";

const claude = new FakeProvider("claude", "messages");
const gpt = new FakeProvider("chatgpt", "responses");
let server: Awaited<ReturnType<typeof startTestServer>>;

before(async () => {
  server = await startTestServer([claude, gpt], [
    { alias: "claude-x", provider: "claude", model: "claude-x" },
    { alias: "claude-x-claude", provider: "claude", model: "claude-x", protocol: "messages" },
    { alias: "gpt-x", provider: "chatgpt", model: "gpt-x" },
    { alias: "gpt-x-fast", provider: "chatgpt", model: "gpt-x-fast" },
  ]);
});
after(() => server.close());
beforeEach(() => {
  for (const p of [claude, gpt]) { p.script = {}; p.received.length = 0; p.finished.length = 0; p.closed = 0; p.authState = "ready"; }
});

test("rejects missing or wrong keys with protocol-shaped errors", async () => {
  const r1 = await server.post("/v1/messages", { model: "claude-x" }, {});
  assert.equal(r1.status, 401);
  assert.equal((await r1.json()).type, "error");
  const r2 = await server.post("/v1/responses", { model: "gpt-x" }, { authorization: "Bearer nope" });
  assert.equal(r2.status, 401);
  assert.equal((await r2.json()).error.code, "invalid_api_key");
});

test("accepts x-api-key like Anthropic clients send", async () => {
  const r = await server.post("/v1/messages", { model: "claude-x", messages: [] }, { "x-api-key": TEST_KEY });
  assert.equal(r.status, 200);
});

test("unknown model is 404 in the client's protocol", async () => {
  const r = await server.post("/v1/responses", { model: "nope" });
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error.code, "model_not_found");
});

test("messages passthrough streams native events and commits after the terminal", async () => {
  const r = await server.post("/v1/messages", { model: "claude-x-claude", stream: true, messages: [] });
  assert.equal(r.headers.get("content-type"), "text/event-stream");
  const events = await readSse(r);
  assert.deepEqual(events.map(e => e.type), ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
  assert.equal(claude.received[0].model, "claude-x", "alias resolves to the upstream id");
  assert.equal(claude.received[0].stream, true);
  assert.deepEqual(claude.finished, [{ ok: true }]);
  assert.equal(claude.closed, 1);
});

test("messages non-stream accumulates the final message", async () => {
  const r = await server.post("/v1/messages", { model: "claude-x", messages: [] });
  const body = await r.json();
  assert.equal(body.content[0].text, "Hi");
  assert.equal(body.stop_reason, "end_turn");
  assert.equal(body.usage.output_tokens, 2);
});

test("responses passthrough non-stream returns the terminal response and forces upstream streaming", async () => {
  const r = await server.post("/v1/responses", { model: "gpt-x-fast", input: "hi" });
  const body = await r.json();
  assert.equal(body.status, "completed");
  assert.equal(body.output[0].content[0].text, "Hi");
  assert.equal(gpt.received[0].model, "gpt-x-fast");
  assert.equal(gpt.received[0].stream, true);
});

test("responses recovers an elided terminal output from completed items", async () => {
  gpt.script.events = [
    { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "m", content: [{ type: "output_text", text: "X" }] } },
    { type: "response.completed", response: { id: "r", status: "completed", output: [] } },
  ];
  const body = await (await server.post("/v1/responses", { model: "gpt-x", input: "hi" })).json();
  assert.equal(body.output[0].content[0].text, "X");
});

test("a Messages client can use a Responses-native provider through the translator", async () => {
  const r = await server.post("/v1/messages", { model: "gpt-x", messages: [{ role: "user", content: "hi" }] });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.type, "message");
  assert.equal(body.content[0].text, "Hi");
  assert.ok(Array.isArray(gpt.received[0].input), "provider received a Responses body");
});
test("open() errors keep their status and do not commit", async () => {
  claude.script.openError = new ProxyError(429, "rate_limited", "Slow down.");
  const r = await server.post("/v1/messages", { model: "claude-x", messages: [] });
  assert.equal(r.status, 429);
  assert.equal((await r.json()).error.type, "rate_limit_error");
});

test("mid-stream failure ends the stream with a protocol error event and finish(false)", async () => {
  gpt.script.events = [{ type: "response.created", response: { id: "r", status: "in_progress", output: [] } }];
  gpt.script.streamError = new ProxyError(502, "upstream_error", "boom");
  const events = await readSse(await server.post("/v1/responses", { model: "gpt-x", input: "hi", stream: true }));
  assert.deepEqual(events.map(e => e.type), ["response.created", "error"]);
  assert.deepEqual(gpt.finished, [{ ok: false }]);
});

test("stream without a terminal event is an error, never a fabricated success", async () => {
  claude.script.events = [{ type: "message_start", message: { id: "m", content: [] } }];
  const r = await server.post("/v1/messages", { model: "claude-x", messages: [] });
  assert.equal(r.status, 502);
  assert.deepEqual(claude.finished, [{ ok: false }]);
});

test("account block signal trips the breaker and later requests are refused", async () => {
  gpt.script.openError = new ProxyError(403, "account_blocked", "blocked", true);
  assert.equal((await server.post("/v1/responses", { model: "gpt-x", input: "a" })).status, 403);
  gpt.script = {};
  const r = await server.post("/v1/responses", { model: "gpt-x", input: "b" });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error.code, "provider_blocked");
  assert.equal(gpt.received.length, 1, "no upstream call after the trip");
});

test("models list has OpenAI and Anthropic shapes and hides protocol-pinned legacy aliases", async () => {
  const openai = await (await fetch(server.base + "/v1/models", { headers: { authorization: `Bearer ${TEST_KEY}` } })).json();
  assert.equal(openai.object, "list");
  assert.ok(!openai.data.some((m: { id: string }) => m.id === "claude-x-claude"));
  const anthropic = await (await fetch(server.base + "/v1/models", { headers: { "x-api-key": TEST_KEY, "anthropic-version": "2023-06-01" } })).json();
  assert.equal(anthropic.data[0].type, "model");
});

test("a model switch is not silent: dropped reasoning is reported in a header", async () => {
  const { StateCodec } = await import("./state.js");
  const { TEST_STATE_KEY } = await import("./testing/fake.js");
  const sig = new StateCodec(TEST_STATE_KEY, 3600).seal("openai-reasoning", { id: "rs", summary: [], encrypted_content: "e" },
    { provider: "chatgpt", model: "gpt-older", principal: "key:625faa3fbbc3d2bd" });
  const fresh = new FakeProvider("chatgpt", "responses");
  const s = await startTestServer([fresh], [{ alias: "gpt-x", provider: "chatgpt", model: "gpt-x" }]);
  try {
    const r = await s.post("/v1/messages", { model: "gpt-x", messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: sig }, { type: "text", text: "ok" }] },
      { role: "user", content: "again" },
    ] });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-submock-reasoning-dropped"), "1");
    assert.ok(!fresh.received[0].input.some((i: { type: string }) => i.type === "reasoning"), "old model's reasoning not forwarded");
  } finally { await s.close(); }
});

test("image generation is bounded by the upstream timeout even if the provider ignores cancellation", async () => {
  const hanging = new FakeProvider("chatgpt", "responses");
  let aborted = false;
  (hanging as unknown as { images: (b: unknown, c: { signal: AbortSignal }) => Promise<never> }).images =
    (_b, c) => { c.signal.addEventListener("abort", () => { aborted = true; }); return new Promise<never>(() => {}); };
  const s = await startTestServer([hanging], [{ alias: "gpt-x", provider: "chatgpt", model: "gpt-x" }], { timeoutMs: 25 });
  try {
    const started = Date.now();
    const r = await s.post("/v1/images/generations", { prompt: "a cat" });
    assert.equal(r.status, 504);
    assert.equal((await r.json()).error.code, "timeout");
    assert.ok(Date.now() - started < 2000, "answered promptly");
    assert.ok(aborted, "provider was told to stop");
  } finally { await s.close(); }
});

test("health needs no key and reveals nothing", async () => {
  const body = await (await fetch(server.base + "/health")).json();
  assert.deepEqual(body, { status: "ok" });
});

test("a provider without a subscription login is refused locally and hidden from /v1/models", async () => {
  claude.authState = "login_required";
  const r = await server.post("/v1/messages", { model: "claude-x", messages: [] });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).type, "error");
  assert.equal(claude.received.length, 0, "upstream never touched");
  const m = await (await fetch(server.base + "/v1/models", { headers: { authorization: `Bearer ${TEST_KEY}` } })).json();
  assert.ok(!m.data.some((x: { owned_by: string }) => x.owned_by === "claude"));
  const status = await (await fetch(server.base + "/v1/status", { headers: { authorization: `Bearer ${TEST_KEY}` } })).json();
  assert.equal(status.providers.claude.state, "login_required");
});

test("an expired access token is not refused: the provider refreshes it itself", async () => {
  claude.authState = "expired";
  const r = await server.post("/v1/messages", { model: "claude-x", messages: [] });
  assert.equal(r.status, 200);
});
