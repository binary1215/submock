import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { accumulator } from "../accumulate.js";
import { StateCodec } from "../state.js";
import { FakeProvider, TEST_STATE_KEY, readSse, startTestServer } from "../testing/fake.js";
import { ProxyError, type JsonObject, type TranslateContext } from "../types.js";
import { translatorFor } from "./index.js";
import { messagesToResponses as t } from "./messagesToResponses.js";

const state = new StateCodec(TEST_STATE_KEY, 3600);
const ctx: TranslateContext = { principal: "p1", provider: "chatgpt", model: "gpt-up", state };
const req = (body: JsonObject, c: TranslateContext = ctx) => t.request({ model: "gpt-alias", messages: [], ...body }, c);
const run = (events: JsonObject[], c: TranslateContext = ctx, body: JsonObject = { model: "gpt-alias" }) => {
  const m = t.events(body, c);
  return [...events.flatMap(e => m.push(e)), ...m.end()];
};
const rejects = (body: JsonObject, code: string) =>
  assert.throws(() => req(body), (e: unknown) => e instanceof ProxyError && e.status === 400 && e.code === code);

const created = { type: "response.created", response: { id: "resp_abc", status: "in_progress", output: [] } };
const completed = (usage?: JsonObject, extra: JsonObject = {}) => ({ type: "response.completed", response: { id: "resp_abc", status: "completed", output: [], usage, ...extra } });
const reasoningItem = { id: "rs_1", type: "reasoning", summary: [{ type: "summary_text", text: "Think." }], encrypted_content: "ENC" };
const reasoningEvents = [
  { type: "response.output_item.added", output_index: 0, item: { id: "rs_1", type: "reasoning", summary: [] } },
  { type: "response.reasoning_summary_part.added", output_index: 0, item_id: "rs_1", summary_index: 0 },
  { type: "response.reasoning_summary_text.delta", output_index: 0, item_id: "rs_1", summary_index: 0, delta: "Think." },
  { type: "response.output_item.done", output_index: 0, item: reasoningItem },
];
const textEvents = (i: number, text: string) => [
  { type: "response.output_item.added", output_index: i, item: { id: `msg_${i}`, type: "message", role: "assistant", content: [] } },
  { type: "response.output_text.delta", output_index: i, item_id: `msg_${i}`, content_index: 0, delta: text },
  { type: "response.output_item.done", output_index: i, item: { id: `msg_${i}`, type: "message", role: "assistant", content: [{ type: "output_text", text }] } },
];
const callEvents = (i: number, args = '{"cmd":"ls"}', deltas = true) => [
  { type: "response.output_item.added", output_index: i, item: { id: `fc_${i}`, type: "function_call", call_id: `call_${i}`, name: "Bash", arguments: "" } },
  ...(deltas ? [
    { type: "response.function_call_arguments.delta", output_index: i, item_id: `fc_${i}`, delta: args.slice(0, 4) },
    { type: "response.function_call_arguments.delta", output_index: i, item_id: `fc_${i}`, delta: args.slice(4) },
  ] : []),
  { type: "response.output_item.done", output_index: i, item: { id: `fc_${i}`, type: "function_call", call_id: `call_${i}`, name: "Bash", arguments: args } },
];
const accumulate = (events: JsonObject[]) => {
  const acc = accumulator("messages");
  events.forEach(e => acc.push(e));
  return acc.result()!;
};

describe("request", () => {
  test("model, system, base fields", () => {
    const out = req({ system: [{ type: "text", text: "A", cache_control: { type: "ephemeral" } }, { type: "text", text: "B" }], max_tokens: 100, temperature: 0.5, top_p: 0.9, stop_sequences: ["x"], unknown_field: 1 });
    assert.equal(out.model, "gpt-up");
    assert.equal(out.instructions, "A\n\nB");
    assert.equal(out.max_output_tokens, 100);
    assert.equal(out.temperature, 0.5);
    assert.equal(out.top_p, 0.9);
    assert.equal(out.store, false);
    assert.deepEqual(out.include, ["reasoning.encrypted_content"]);
    for (const k of ["stop_sequences", "unknown_field", "max_tokens", "system", "messages", "reasoning"]) assert.ok(!(k in out), k);
    assert.equal(req({ system: "S" }).instructions, "S");
  });

  test("user content blocks", () => {
    const out = req({ messages: [{ role: "user", content: [
      { type: "text", text: "hi" },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } },
      { type: "image", source: { type: "url", url: "https://x/i.png" } },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "UERG" } },
    ] }, { role: "user", content: "plain" }] });
    assert.deepEqual(out.input, [
      { type: "message", role: "user", content: [
        { type: "input_text", text: "hi" },
        { type: "input_image", image_url: "data:image/jpeg;base64,QUJD", detail: "auto" },
        { type: "input_image", image_url: "https://x/i.png", detail: "auto" },
        { type: "input_file", filename: "document.pdf", file_data: "data:application/pdf;base64,UERG" },
      ] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "plain" }] },
    ]);
  });

  test("assistant text and tool_use, then tool_result, preserving order", () => {
    const out = req({ messages: [
      { role: "user", content: "run ls" },
      { role: "assistant", content: [{ type: "text", text: "ok" }, { type: "tool_use", id: "call_1", name: "Bash", input: { cmd: "ls" } }, { type: "text", text: "after" }] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "call_1", content: "a.txt" },
        { type: "tool_result", tool_use_id: "call_2", is_error: true, content: [{ type: "text", text: "boom" }, { type: "text", text: "x" }] },
        { type: "tool_result", tool_use_id: "call_3", content: [{ type: "text", text: "see" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AA" } }] },
        { type: "text", text: "continue" },
      ] },
    ] });
    assert.deepEqual(out.input.slice(1), [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
      { type: "function_call", call_id: "call_1", name: "Bash", arguments: '{"cmd":"ls"}' },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "after" }] },
      { type: "function_call_output", call_id: "call_1", output: "a.txt" },
      { type: "function_call_output", call_id: "call_2", output: "boom\nx" },
      { type: "function_call_output", call_id: "call_3", output: [{ type: "input_text", text: "see" }, { type: "input_image", image_url: "data:image/png;base64,AA", detail: "auto" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
    ]);
  });

  test("thinking without our capsule is dropped, never sent as text", () => {
    const out = req({ messages: [{ role: "assistant", content: [
      { type: "thinking", thinking: "secret", signature: "EqAnthropicSig" },
      { type: "redacted_thinking", data: "xyz" },
      { type: "text", text: "hi" },
    ] }] });
    assert.deepEqual(out.input, [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] }]);
    assert.ok(!JSON.stringify(out).includes("secret"));
  });

  test("model/provider switch and expiry drop reasoning explicitly; corruption or another key is a 409", () => {
    const sig = state.seal("openai-reasoning", reasoningItem, { provider: "chatgpt", model: "gpt-up", principal: "p1" });
    const msgs = [{ role: "assistant", content: [{ type: "thinking", thinking: "t", signature: sig }] }];
    assert.equal(req({ messages: msgs }).input.length, 1, "own capsule replays");
    // A Claude-style signature is another provider's state: dropped, not reported.
    const reports: string[] = [];
    const withReport = (c: TranslateContext) => ({ ...c, report: (_e: string, r: string) => { reports.push(r); } });
    assert.deepEqual(t.request({ messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "EqQBCkYIBxgCKkB" }] }] }, withReport(ctx)).input, []);
    assert.deepEqual(reports, []);
    // Deliberate switch to another model or provider: continue without the old reasoning, reported.
    for (const other of [{ ...ctx, provider: "grok" }, { ...ctx, model: "gpt-other" }]) {
      assert.deepEqual(t.request({ messages: msgs }, withReport(other)).input, []);
    }
    assert.deepEqual(reports, ["other_scope", "other_scope"]);
    // Expired: continue, reported.
    const realNow = Date.now;
    Date.now = () => realNow() + 7200_000;
    try { assert.deepEqual(t.request({ messages: msgs }, withReport(ctx)).input, []); }
    finally { Date.now = realNow; }
    assert.equal(reports.at(-1), "expired");
    // Same model/provider but not authentic: no silent loss.
    const is409 = (e: unknown) => e instanceof ProxyError && e.status === 409 && e.code === "invalid_reasoning_state";
    assert.throws(() => t.request({ messages: msgs }, { ...ctx, principal: "p2" }), is409, "another client key");
    const body = sig.slice(sig.lastIndexOf(".") + 1);
    const corrupted = sig.slice(0, sig.lastIndexOf(".") + 1) + (body[0] === "A" ? "B" : "A") + body.slice(1);
    assert.throws(() => req({ messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "t", signature: corrupted }] }] }), is409, "corrupted");
  });

  test("tools and tool_choice", () => {
    const out = req({ tools: [{ name: "Bash", description: "run", input_schema: { type: "object", properties: { cmd: { type: "string" } } }, cache_control: {} }], tool_choice: { type: "any", disable_parallel_tool_use: true } });
    assert.deepEqual(out.tools, [{ type: "function", name: "Bash", description: "run", parameters: { type: "object", properties: { cmd: { type: "string" } } }, strict: false }]);
    assert.equal(out.tool_choice, "required");
    assert.equal(out.parallel_tool_calls, false);
    assert.equal(req({ tool_choice: { type: "auto" } }).tool_choice, "auto");
    assert.equal(req({ tool_choice: { type: "none" } }).tool_choice, "none");
    assert.deepEqual(req({ tool_choice: { type: "tool", name: "Bash" } }).tool_choice, { type: "function", name: "Bash" });
    assert.ok(!("parallel_tool_calls" in req({ tool_choice: { type: "auto" } })));
    for (const type of ["web_search_20250305", "bash_20250124", "text_editor_20250728", "computer_20250124", "code_execution_20250825"]) {
      rejects({ tools: [{ type, name: "x" }] }, "unsupported_tool");
      const mixed = req({ tools: [{ type, name: "x" }, { name: "Read", input_schema: { type: "object" } }] });
      assert.deepEqual(mixed.tools.map((x: { name: string }) => x.name), ["Read"], "server tools dropped on agent turns");
    }
  });

  test("rejected top-level fields", () => {
    for (const f of ["container", "mcp_servers"]) rejects({ [f]: {} }, "unsupported_parameter");
    assert.ok(!("context_management" in req({ context_management: { edits: [] } })), "context_management is dropped");
    rejects({ messages: "nope" }, "invalid_request");
  });

  test("prompt_cache_key derives from principal and user_id", () => {
    const out = req({ metadata: { user_id: "session-42" } });
    assert.equal(out.prompt_cache_key, createHash("sha256").update("p1\0session-42").digest("hex").slice(0, 32));
    assert.ok(!("metadata" in out));
    assert.ok(!("prompt_cache_key" in req({})));
    assert.notEqual(t.request({ messages: [], metadata: { user_id: "session-42" } }, { ...ctx, principal: "p2" }).prompt_cache_key, out.prompt_cache_key);
  });

  test("reasoning controls", () => {
    assert.deepEqual(req({ output_config: { effort: "xhigh" } }).reasoning, { effort: "xhigh", summary: "auto" });
    assert.deepEqual(req({ output_config: { effort: "max" }, thinking: { type: "adaptive" } }).reasoning, { effort: "max", summary: "auto" });
    const budget = (b: number) => req({ thinking: { type: "enabled", budget_tokens: b } }).reasoning.effort;
    assert.deepEqual([budget(1024), budget(4096), budget(16384), budget(32768)], ["low", "medium", "high", "xhigh"]);
    assert.deepEqual(req({ thinking: { type: "adaptive" } }).reasoning, { summary: "auto" });
    // thinking disabled wins over effort and becomes an explicit "none" on ChatGPT (its default would be medium) ...
    assert.deepEqual(req({ thinking: { type: "disabled" }, output_config: { effort: "high" } }).reasoning, { effort: "none" });
    // ... while providers without a "none" level keep their own behaviour.
    assert.ok(!("reasoning" in t.request({ messages: [], thinking: { type: "disabled" } }, { ...ctx, provider: "grok" })));
  });
});

describe("events", () => {
  test("text reply with usage", () => {
    const out = run([created, ...textEvents(0, "Hello"), completed({ input_tokens: 100, input_tokens_details: { cached_tokens: 40 }, output_tokens: 7 })]);
    assert.deepEqual(out, [
      { type: "message_start", message: { id: "msg_abc", type: "message", role: "assistant", model: "gpt-alias", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { input_tokens: 60, cache_read_input_tokens: 40, output_tokens: 7 } },
      { type: "message_stop" },
    ]);
  });

  test("usage omits unreported counters", () => {
    const md = (u?: JsonObject) => run([created, completed(u)]).find(e => e.type === "message_delta")!.usage;
    assert.deepEqual(md(undefined), {});
    assert.deepEqual(md({ input_tokens: 10 }), { input_tokens: 10 });
    assert.deepEqual(md({ output_tokens: 3 }), { output_tokens: 3 });
  });

  test("refusal deltas become text", () => {
    const out = run([created,
      { type: "response.output_item.added", output_index: 0, item: { id: "m", type: "message", content: [] } },
      { type: "response.refusal.delta", output_index: 0, item_id: "m", delta: "No." },
      { type: "response.output_item.done", output_index: 0, item: { id: "m", type: "message", content: [{ type: "refusal", refusal: "No." }] } },
      completed()]);
    assert.equal(accumulate(out).content[0].text, "No.");
  });

  test("reasoning -> thinking with sealed signature; capsule round trip", () => {
    const out = run([created, ...reasoningEvents, ...textEvents(1, "Done"), completed()]);
    const msg = accumulate(out);
    assert.equal(msg.content[0].type, "thinking");
    assert.equal(msg.content[0].thinking, "Think.");
    assert.ok(state.isCapsule(msg.content[0].signature));
    assert.equal(msg.content[1].text, "Done");
    const next = req({ messages: [{ role: "user", content: "q" }, { role: "assistant", content: msg.content }, { role: "user", content: "more" }] });
    assert.deepEqual(next.input[1], { type: "reasoning", id: "rs_1", summary: reasoningItem.summary, encrypted_content: "ENC" });
    assert.equal(next.input[2].content[0].text, "Done");
  });

  test("multiple summary parts are separated", () => {
    const out = run([created,
      { type: "response.output_item.added", output_index: 0, item: { id: "rs", type: "reasoning", summary: [] } },
      { type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 0, delta: "A" },
      { type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 1, delta: "B" },
      { type: "response.output_item.done", output_index: 0, item: { id: "rs", type: "reasoning", summary: [], encrypted_content: "E" } },
      completed()]);
    assert.equal(accumulate(out).content[0].thinking, "A\n\nB");
  });

  test("function_call -> tool_use, tool loop next turn", () => {
    const out = run([created, ...textEvents(0, "Running"), ...callEvents(1), completed({ input_tokens: 5, output_tokens: 5 })]);
    const msg = accumulate(out);
    assert.equal(msg.stop_reason, "tool_use");
    assert.deepEqual(msg.content[1], { type: "tool_use", id: "call_1", name: "Bash", input: { cmd: "ls" } });
    const next = req({ messages: [
      { role: "user", content: "list" },
      { role: "assistant", content: msg.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "a.txt" }] },
    ] });
    assert.deepEqual(next.input.slice(2), [
      { type: "function_call", call_id: "call_1", name: "Bash", arguments: '{"cmd":"ls"}' },
      { type: "function_call_output", call_id: "call_1", output: "a.txt" },
    ]);
  });

  test("function_call without deltas sends the arguments once", () => {
    const out = run([created, ...callEvents(0, '{"a":1}', false), completed()]);
    const deltas = out.filter(e => e.type === "content_block_delta");
    assert.deepEqual(deltas, [{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"a":1}' } }]);
  });

  test("other item types are ignored and indexes stay dense", () => {
    const out = run([created,
      { type: "response.output_item.added", output_index: 0, item: { id: "ws", type: "web_search_call" } },
      { type: "response.output_item.done", output_index: 0, item: { id: "ws", type: "web_search_call", status: "completed" } },
      ...textEvents(1, "x"), completed()]);
    assert.deepEqual(out.filter(e => e.type === "content_block_start").map(e => e.index), [0]);
  });

  test("incomplete maps max_output_tokens to max_tokens", () => {
    const out = run([created, ...textEvents(0, "x"), { type: "response.incomplete", response: { id: "resp_abc", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: { output_tokens: 9 } } }]);
    assert.equal(accumulate(out).stop_reason, "max_tokens");
    const other = run([created, { type: "response.incomplete", response: { incomplete_details: { reason: "something" } } }]);
    assert.equal(accumulate(other).stop_reason, "end_turn");
  });

  test("failed and error become sanitized api_error", () => {
    for (const bad of [{ type: "response.failed", response: { error: { message: "internal secret detail" } } }, { type: "error", message: "secret upstream text" }]) {
      const out = run([created, bad, ...textEvents(0, "late")]);
      const err = out.at(-1)!;
      assert.equal(err.type, "error");
      assert.equal(err.error.type, "api_error");
      assert.ok(!JSON.stringify(err).includes("secret"));
      assert.equal(out.filter(e => e.type === "content_block_start").length, 0, "nothing after the error");
    }
  });

  test("end() without terminal closes open blocks only", () => {
    const m = t.events({ model: "a" }, ctx);
    m.push(created);
    m.push(textEvents(0, "x")[0]!);
    assert.deepEqual(m.end(), [{ type: "content_block_stop", index: 0 }]);
    assert.deepEqual(m.fail("overloaded", "busy"), [{ type: "error", error: { type: "overloaded_error", message: "busy" } }]);
  });

  test("registered with the translator table", () => {
    assert.equal(translatorFor("messages", "responses"), t);
  });
});

describe("end to end through the front", () => {
  const gpt = new FakeProvider("chatgpt", "responses");
  let server: Awaited<ReturnType<typeof startTestServer>>;
  const script = [
    { type: "response.created", response: { id: "resp_e2e", object: "response", model: "gpt-up", status: "in_progress", output: [] } },
    { type: "response.in_progress", response: { id: "resp_e2e", status: "in_progress" } },
    ...reasoningEvents,
    { type: "response.reasoning_summary_text.done", output_index: 0, item_id: "rs_1", summary_index: 0, text: "Think." },
    { type: "response.output_item.added", output_index: 1, item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] } },
    { type: "response.content_part.added", output_index: 1, item_id: "msg_1", content_index: 0, part: { type: "output_text", text: "" } },
    { type: "response.output_text.delta", output_index: 1, item_id: "msg_1", content_index: 0, delta: "Let me " },
    { type: "response.output_text.delta", output_index: 1, item_id: "msg_1", content_index: 0, delta: "check." },
    { type: "response.output_text.done", output_index: 1, item_id: "msg_1", content_index: 0, text: "Let me check." },
    { type: "response.output_item.done", output_index: 1, item: { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Let me check.", annotations: [] }] } },
    ...callEvents(2),
    { type: "response.completed", response: { id: "resp_e2e", status: "completed", output: [], usage: { input_tokens: 50, input_tokens_details: { cached_tokens: 20 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 10 } } } },
  ];

  before(async () => {
    server = await startTestServer([gpt], [{ alias: "gpt-alias", provider: "chatgpt", model: "gpt-up" }]);
  });
  after(() => server.close());
  beforeEach(() => { gpt.script = { events: script }; gpt.received.length = 0; gpt.finished.length = 0; });

  const body = { model: "gpt-alias", max_tokens: 1000, system: "sys", thinking: { type: "enabled", budget_tokens: 8000 },
    tools: [{ name: "Bash", input_schema: { type: "object", properties: {} } }], messages: [{ role: "user", content: "list files" }] };

  test("streaming", async () => {
    const r = await server.post("/v1/messages", { ...body, stream: true });
    assert.equal(r.status, 200);
    const events = await readSse(r);
    assert.deepEqual(events.map(e => e.type), [
      "message_start",
      "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop",
      "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop",
      "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop",
      "message_delta", "message_stop",
    ]);
    assert.equal(events[0]!.message.model, "gpt-alias");
    assert.deepEqual(events.at(-2)!.usage, { input_tokens: 30, cache_read_input_tokens: 20, output_tokens: 30 });
    const sent = gpt.received[0]!;
    assert.equal(sent.model, "gpt-up");
    assert.equal(sent.stream, true);
    assert.equal(sent.instructions, "sys");
    assert.deepEqual(sent.reasoning, { effort: "medium", summary: "auto" });
    assert.deepEqual(gpt.finished, [{ ok: true }]);
  });

  test("non-streaming, then replay of the reasoning capsule", async () => {
    const r = await server.post("/v1/messages", body);
    assert.equal(r.status, 200);
    const msg = await r.json();
    assert.equal(msg.id, "msg_e2e");
    assert.equal(msg.stop_reason, "tool_use");
    assert.deepEqual(msg.content.map((b: JsonObject) => b.type), ["thinking", "text", "tool_use"]);
    assert.equal(msg.content[1].text, "Let me check.");
    assert.deepEqual(msg.content[2].input, { cmd: "ls" });

    const r2 = await server.post("/v1/messages", { ...body, messages: [
      ...body.messages,
      { role: "assistant", content: msg.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_2", content: "a.txt" }] },
    ] });
    assert.equal(r2.status, 200);
    const input = gpt.received[1]!.input;
    assert.deepEqual(input.map((i: JsonObject) => i.type), ["message", "reasoning", "message", "function_call", "function_call_output"]);
    assert.equal(input[1].encrypted_content, "ENC");
  });

  test("upstream failure mid-stream yields a Messages error event", async () => {
    gpt.script = { events: [script[0]!, { type: "response.failed", response: { id: "resp_e2e", status: "failed", error: { message: "x" } } }] };
    const r = await server.post("/v1/messages", { ...body, stream: true });
    const events = await readSse(r);
    assert.equal(events.at(-1)!.type, "error");
    assert.deepEqual(gpt.finished, [{ ok: false }]);
  });
});
