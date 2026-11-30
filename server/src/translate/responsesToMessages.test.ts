import assert from "node:assert/strict";
import { test } from "node:test";
import { StateCodec } from "../state.js";
import { TEST_STATE_KEY } from "../testing/fake.js";
import { ProxyError, type JsonObject, type TranslateContext } from "../types.js";
import { translatorFor } from "./index.js";
import { createResponsesToMessages, responsesToMessages } from "./responsesToMessages.js";

const state = new StateCodec(TEST_STATE_KEY, 3600);
const ctx: TranslateContext = { principal: "key:a", provider: "claude", model: "claude-native-1", state };
const options = { applyPatchMode: "reject" as const, developerMessageMode: "reject" as const, defaultMaxTokens: 4096, defaultThinkingBudget: 1024 };
const lookup = { type: "function", name: "lookup", parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } };
const thinking = { type: "thinking", thinking: "Private chain", signature: "sig-123" };

/** Native Messages stream: signed thinking + one caller tool call. */
const nativeToolTurn = (model: string): JsonObject[] => [
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: thinking.thinking } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: thinking.signature } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "lookup", input: {} } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"q\":\"x\"}" } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 7 } },
  { type: "message_stop" },
];

test("the module registers the responses->messages translator", () => {
  assert.equal(translatorFor("responses", "messages"), responsesToMessages);
});

test("request uses the routed model, defaults from options, and maps adapter errors to ProxyError", () => {
  const t = createResponsesToMessages(options);
  const native = t.request({ model: "alias", input: "Hi", stream: true }, ctx);
  assert.equal(native.model, "claude-native-1");
  assert.equal(native.max_tokens, 4096);
  assert.deepEqual(native.messages, [{ role: "user", content: [{ type: "text", text: "Hi" }] }]);
  assert.throws(() => t.request({ model: "alias", input: "Hi", previous_response_id: "resp_x" }, ctx),
    (e: unknown) => e instanceof ProxyError && e.status === 400 && e.code === "unsupported_parameter");
});

test("stream maps tool turns, seals thinking as an anthropic-thinking capsule, and replays it next turn", () => {
  const t = createResponsesToMessages(options);
  const body = { model: "alias", input: "Find x", tools: [lookup], include: ["reasoning.encrypted_content"] };
  t.request(body, ctx);
  const mapper = t.events(body, ctx);
  const out = [...nativeToolTurn(ctx.model).flatMap(e => mapper.push(e)), ...mapper.end()];
  const terminal = out.at(-1)!;
  assert.equal(terminal.type, "response.completed");
  const reasoning = terminal.response.output.find((i: JsonObject) => i.type === "reasoning");
  const call = terminal.response.output.find((i: JsonObject) => i.type === "function_call");
  assert.equal(call.name, "lookup");
  assert.equal(call.call_id, "toolu_1");
  assert.ok(state.isCapsule(reasoning.encrypted_content));
  assert.ok(!JSON.stringify(out).includes("sig-123"), "signature never leaves in clear text");

  const next = { model: "alias", tools: [lookup], input: [{ role: "user", content: "Find x" }, reasoning, call,
    { type: "function_call_output", call_id: "toolu_1", output: "found" }] };
  const native = t.request(next, ctx);
  assert.deepEqual(native.messages[1].content[0], thinking, "exact signed block restored");

  // Another principal (or model/provider) cannot replay the capsule.
  assert.throws(() => t.request(next, { ...ctx, principal: "key:b" }),
    (e: unknown) => e instanceof ProxyError && e.status === 409 && e.code === "invalid_reasoning_state");
  assert.throws(() => t.request(next, { ...ctx, model: "claude-native-2" }), (e: unknown) => e instanceof ProxyError && e.status === 409);
});

test("end() without a native message_stop yields one response.failed; fail() is protocol-correct", () => {
  const t = createResponsesToMessages(options);
  const body = { model: "alias", input: "Hi" };
  t.request(body, ctx);
  const mapper = t.events(body, ctx);
  mapper.push(nativeToolTurn(ctx.model)[0]);
  const ended = mapper.end();
  assert.equal(ended.length, 1);
  assert.equal(ended[0].type, "response.failed");
  assert.equal(ended[0].response.error.code, "incomplete_upstream_stream");
  // Already terminal: the front still gets a protocol error event.
  assert.deepEqual(mapper.fail("upstream_error", "x").map(e => e.type), ["error"]);

  const other = createResponsesToMessages(options);
  other.request(body, ctx);
  const m2 = other.events(body, ctx);
  const failed = m2.fail("timeout", "ignored");
  assert.equal(failed[0].type, "response.failed");
  assert.equal(failed[0].response.error.code, "upstream_timeout");
});
