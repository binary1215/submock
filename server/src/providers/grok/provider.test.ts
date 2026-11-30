import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { Config } from "../../config.js";
import { readSse, startTestServer } from "../../testing/fake.js";
import { ProxyError, type JsonObject } from "../../types.js";
import { toChatRequest } from "./chat.js";
import { create, sanitizeError, toResponsesRequest } from "./index.js";
import { readAuthFile } from "./oauth.js";
import { fakeApiServer, fakeAuthServer, seedTokens, tempHome, withEnv } from "./testkit.js";

let auth: Awaited<ReturnType<typeof fakeAuthServer>>;
let api: Awaited<ReturnType<typeof fakeApiServer>>;
let restore: () => void;
let home: string;
const config = (): Config => ({ dataDir: tempHome() }) as Config;
const ctx = (model = "grok-up") => ({ requestId: "r", principal: "p", model, signal: new AbortController().signal });

const item = { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello", annotations: [] }] };
const responsesStream = (output: JsonObject[] = [item]) => [
  { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
  { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_1", delta: "Hello" },
  { type: "response.output_item.done", output_index: 0, item },
  { type: "response.completed", response: { id: "resp_1", status: "completed", output, usage: { input_tokens: 3, output_tokens: 1 } } },
];

async function collect(it: AsyncIterable<JsonObject>): Promise<JsonObject[]> {
  const out: JsonObject[] = [];
  for await (const e of it) out.push(e);
  return out;
}

before(async () => { auth = await fakeAuthServer(); api = await fakeApiServer(); });
after(async () => { await auth.close(); await api.close(); });
beforeEach(() => {
  home = tempHome();
  Object.assign(auth.state, { refreshCalls: 0, validRefresh: new Set(["r1"]), counter: 1, failStatus: undefined, delayMs: 0 });
  api.requests.length = 0;
  restore?.();
  restore = withEnv({ GROK_HOME: home, GROK_AUTH_ISSUER: auth.base, GROK_API_BASE: `${api.base}/v1`, GROK_WIRE: undefined, XAI_API_KEY: undefined });
  seedTokens(home, auth.base, { expiresAt: Date.now() + 3_600_000 });
});
after(() => restore?.());

test("responses wire: plain bearer, no impersonation, store:false, include only if asked, replay fill", async () => {
  api.onRequest((_r, res) => api.stream(res, responsesStream([]), true));
  const p = create(config());
  assert.equal(p.id, "grok");
  assert.equal(p.protocol, "responses");
  assert.equal((await p.status()).state, "ready");
  const call = await p.open({ model: "alias", input: "hi", stream: true, store: true }, ctx());
  const events = await collect(call.events);
  call.finish(true); call.close(); call.close();
  const req = api.requests[0];
  assert.equal(req.path, "/v1/responses");
  assert.equal(req.headers.authorization, "Bearer a1");
  assert.equal(req.headers["user-agent"], "subscription-router/0.1");
  assert.ok(!Object.keys(req.headers).some(h => /grok|x-client|originator/i.test(h)), "no client headers");
  assert.equal(req.body.model, "grok-up");
  assert.equal(req.body.store, false);
  assert.equal(req.body.stream, true);
  assert.equal(req.body.include, undefined);
  const terminal = events.at(-1)!;
  assert.equal(terminal.type, "response.completed");
  assert.equal(terminal.response.output[0].content[0].text, "Hello", "empty terminal output filled from output_item.done");

  await collect((await p.open({ input: "hi", include: ["reasoning.encrypted_content"] }, ctx())).events);
  assert.deepEqual(api.requests[1].body.include, ["reasoning.encrypted_content"]);
});

test("401 before streaming refreshes once and retries once", async () => {
  api.onRequest((r, res) => {
    if (r.headers.authorization === "Bearer a1") api.json(res, 401, { error: "expired" });
    else api.stream(res, responsesStream());
  });
  const p = create(config());
  const events = await collect((await p.open({ input: "hi" }, ctx())).events);
  assert.equal(events.at(-1)!.type, "response.completed");
  assert.deepEqual(api.requests.map(r => r.headers.authorization), ["Bearer a1", "Bearer a2"]);
  assert.equal(auth.state.refreshCalls, 1);
  assert.equal(readAuthFile(home)!.tokens.refresh_token, "r2");

  // A second 401 after the retry is surfaced, not retried again.
  api.requests.length = 0;
  api.onRequest((_r, res) => api.json(res, 401, { error: { message: "nope Bearer a3", code: "unauthorized" } }));
  await assert.rejects(p.open({ input: "hi" }, ctx()), (e: ProxyError) => e.status === 401 && !e.message.includes("a3"));
  assert.equal(api.requests.length, 2);
});

test("refusal 403 is a normal error; only a block signal marks the account blocked", async () => {
  const p = create(config());
  api.onRequest((_r, res) => api.json(res, 403, { code: "permission-denied", error: "I'm sorry, I can't help with that request." }));
  await assert.rejects(p.open({ input: "x" }, ctx()), (e: ProxyError) =>
    e.status === 403 && !e.accountBlocked && e.code === "permission-denied" && e.message.startsWith("I'm sorry"));
  api.onRequest((_r, res) => api.json(res, 403, { error: "Your account has been suspended for violation of the terms of service." }));
  await assert.rejects(p.open({ input: "x" }, ctx()), (e: ProxyError) => e.status === 403 && e.accountBlocked);
  api.onRequest((_r, res) => { res.writeHead(500, { "content-type": "text/html" }).end("<html>secret eyJa.b.c</html>"); });
  await assert.rejects(p.open({ input: "x" }, ctx()), (e: ProxyError) => e.status === 500 && e.message === "Grok upstream returned HTTP 500.");
  assert.equal(sanitizeError(400, JSON.stringify({ error: { message: "bad Bearer eyJabc.def.ghi" } })).message, "bad [redacted]");
});

test("API-key mode uses XAI_API_KEY and never touches OAuth", async () => {
  restore(); restore = withEnv({ GROK_HOME: tempHome(), GROK_AUTH_ISSUER: auth.base, GROK_API_BASE: `${api.base}/v1`, XAI_API_KEY: "xai-testkey" });
  api.onRequest((_r, res) => api.stream(res, responsesStream()));
  const p = create(config());
  assert.deepEqual(await p.status(), { state: "ready", detail: "Using XAI_API_KEY." });
  await collect((await p.open({ input: "hi" }, ctx())).events);
  assert.equal(api.requests[0].headers.authorization, "Bearer xai-testkey");
  assert.equal(auth.state.refreshCalls, 0);
});

test("chat wire: request translation", () => {
  const body = toChatRequest({
    instructions: "be brief",
    input: [
      { role: "developer", content: "dev" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "look" }, { type: "input_image", image_url: "data:image/png;base64,AA" }] },
      { type: "reasoning", summary: [] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "calling" }] },
      { type: "function_call", call_id: "c1", name: "ls", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "a.txt" },
    ],
    tools: [{ type: "function", name: "ls", parameters: { type: "object" } }, { type: "web_search" }],
    tool_choice: { type: "function", name: "ls" },
    max_output_tokens: 50,
    reasoning: { effort: "high" },
  }, "grok-up");
  assert.equal(body.model, "grok-up");
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.deepEqual(body.messages.map((m: JsonObject) => m.role), ["system", "system", "user", "assistant", "tool"]);
  assert.equal(body.messages[2].content[1].image_url.url, "data:image/png;base64,AA");
  assert.equal(body.messages[3].content, "calling");
  assert.deepEqual(body.messages[3].tool_calls, [{ id: "c1", type: "function", function: { name: "ls", arguments: "{}" } }]);
  assert.deepEqual(body.messages[4], { role: "tool", tool_call_id: "c1", content: "a.txt" });
  assert.equal(body.tools.length, 1);
  assert.deepEqual(body.tool_choice, { type: "function", function: { name: "ls" } });
  assert.equal(body.max_completion_tokens, 50);
  assert.equal(body.reasoning_effort, "high");
});

test("chat wire: SSE with reasoning, text and a tool call maps to Responses events", async () => {
  restore(); restore = withEnv({ GROK_HOME: home, GROK_AUTH_ISSUER: auth.base, GROK_API_BASE: `${api.base}/v1`, GROK_WIRE: "chat" });
  const chunk = (delta: JsonObject, extra: JsonObject = {}) => ({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }], ...extra });
  api.onRequest((_r, res) => api.stream(res, [
    chunk({ role: "assistant", reasoning_content: "think" }),
    chunk({ reasoning_content: "ing" }),
    chunk({ content: "Let me " }),
    chunk({ content: "check." }),
    chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "ls", arguments: "{\"p\":" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: "\".\"}" } }] }),
    { id: "c", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    { id: "c", choices: [], usage: { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 3 } } },
  ], true));
  const p = create(config());
  const events = await collect((await p.open({ input: "hi" }, ctx())).events);
  assert.equal(api.requests[0].path, "/v1/chat/completions");
  assert.deepEqual(events.map(e => e.type), [
    "response.created", "response.in_progress",
    "response.output_item.added", "response.reasoning_summary_part.added",
    "response.reasoning_summary_text.delta", "response.reasoning_summary_text.delta",
    "response.reasoning_summary_text.done", "response.reasoning_summary_part.done", "response.output_item.done",
    "response.output_item.added", "response.content_part.added", "response.output_text.delta", "response.output_text.delta",
    "response.output_text.done", "response.content_part.done", "response.output_item.done",
    "response.output_item.added", "response.function_call_arguments.delta", "response.function_call_arguments.delta",
    "response.function_call_arguments.done", "response.output_item.done",
    "response.completed",
  ]);
  assert.deepEqual(events.map(e => e.sequence_number), events.map((_e, i) => i));
  const final = events.at(-1)!.response;
  assert.equal(final.status, "completed");
  assert.deepEqual(final.output.map((o: JsonObject) => o.type), ["reasoning", "message", "function_call"]);
  assert.equal(final.output[0].summary[0].text, "thinking");
  assert.equal(final.output[1].content[0].text, "Let me check.");
  assert.deepEqual({ ...final.output[2], id: undefined }, { id: undefined, type: "function_call", status: "completed", call_id: "call_1", name: "ls", arguments: "{\"p\":\".\"}" });
  assert.deepEqual(final.usage, { input_tokens: 10, output_tokens: 7, total_tokens: 17, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 3 } });
});

test("chat wire: finish_reason length is incomplete; a stream without finish fails", async () => {
  restore(); restore = withEnv({ GROK_HOME: home, GROK_AUTH_ISSUER: auth.base, GROK_API_BASE: `${api.base}/v1`, GROK_WIRE: "chat" });
  const p = create(config());
  api.onRequest((_r, res) => api.stream(res, [{ choices: [{ index: 0, delta: { content: "x" }, finish_reason: "length" }] }]));
  const ev = await collect((await p.open({ input: "hi" }, ctx())).events);
  assert.equal(ev.at(-1)!.type, "response.incomplete");
  assert.deepEqual(ev.at(-1)!.response.incomplete_details, { reason: "max_output_tokens" });
  api.onRequest((_r, res) => api.stream(res, [{ choices: [{ index: 0, delta: { content: "x" } }] }]));
  await assert.rejects(collect((await p.open({ input: "hi" }, ctx())).events), (e: ProxyError) => e.code === "incomplete_stream");
});

test("end to end through the proxy: /v1/responses stream and non-stream, refusal vs block", async () => {
  seedTokens(home, auth.base, { expiresAt: Date.now() - 1 }); // forces a refresh on first use
  api.onRequest((_r, res) => api.stream(res, responsesStream([]), true));
  const server = await startTestServer([create(config())], [{ alias: "grok-4", provider: "grok", model: "grok-4-0709" }]);
  try {
    const r1 = await server.post("/v1/responses", { model: "grok-4", input: "hi" });
    assert.equal(r1.status, 200);
    const body = await r1.json();
    assert.equal(body.output[0].content[0].text, "Hello");
    assert.equal(api.requests[0].body.model, "grok-4-0709");
    assert.equal(api.requests[0].headers.authorization, "Bearer a2");

    const r2 = await server.post("/v1/responses", { model: "grok-4", input: "hi", stream: true });
    const events = await readSse(r2);
    assert.equal(events.at(-1)!.type, "response.completed");

    api.onRequest((_r, res) => api.json(res, 403, { code: "permission-denied", error: "I'm sorry, I can't help with that request." }));
    const r3 = await server.post("/v1/responses", { model: "grok-4", input: "x" });
    assert.equal(r3.status, 403);
    assert.equal((await r3.json()).error.code, "permission-denied");
    assert.equal(server.breaker.isOpen("grok"), false);

    api.onRequest((_r, res) => api.json(res, 403, { error: "TOS_VIOLATION" }));
    assert.equal((await server.post("/v1/responses", { model: "grok-4", input: "x" })).status, 403);
    assert.equal(server.breaker.isOpen("grok"), true);
  } finally {
    await server.close();
  }
});

test("Responses body is shaped like LiteLLM's XAIResponsesAPIConfig", () => {
  const out = toResponsesRequest({
    model: "alias", metadata: { user_id: "u" }, include: [],
    tools: [
      { type: "web_search", search_context_size: "high", allowed_domains: ["x.ai"] },
      { type: "code_interpreter", container: { type: "auto" } },
      { type: "function", name: "f", parameters: {} },
    ],
  }, "grok-4.7");
  assert.equal(out.model, "grok-4.7");
  assert.equal(out.stream, true);
  assert.equal(out.store, false);
  assert.ok(!("metadata" in out));
  assert.ok(!("include" in out));
  assert.deepEqual(out.tools[0], { type: "web_search", filters: { allowed_domains: ["x.ai"] } });
  assert.deepEqual(out.tools[1], { type: "code_interpreter" });
  assert.equal(out.tools[2].name, "f");
});
