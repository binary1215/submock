import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ProxyError } from "../../types.js";
import { classifyFailure, isBrokerTool, parseAgyLine, TurnMapper, userTurnLine } from "./events.js";
import { canonicalArguments, freshText, parseRequest, splitHistory, canonicalItems } from "./request.js";
import { checkPolicy, mergePolicy, policyStatus, REQUIRED_DENY, writeManagedSettings } from "./settings.js";
import { tempDir } from "./testkit.js";

test("events: parses stream-json lines tolerantly and classifies tool steps", () => {
  assert.deepEqual(parseAgyLine('{"type":"init","cwd":"/w","tools":[]}'), { kind: "init", conversationId: undefined });
  assert.deepEqual(parseAgyLine('{"type":"step_update","step_type":"agent_response","state":"ACTIVE","text_delta":"Hi"}'), { kind: "text", delta: "Hi" });
  assert.deepEqual(parseAgyLine('{"type":"step_update","step_type":"agent_response","state":"DONE"}'), { kind: "message_done" });
  assert.equal(parseAgyLine('{"type":"step_update","step_type":"agent_response","text_delta":"x","subagent_info":{}}').kind, "subagent");
  assert.deepEqual(parseAgyLine('{"type":"step_update","step_type":"tool","state":"ACTIVE","tool_name":"run_command"}'),
    { kind: "tool_step", name: "run_command", builtin: true, done: false });
  assert.equal((parseAgyLine('{"type":"step_update","step_type":"tool","tool_name":"mcp_broker_lookup"}') as { builtin: boolean }).builtin, false);
  assert.ok(isBrokerTool("call_mcp_tool", { parameters: { server: "broker" } }));
  assert.ok(!isBrokerTool("call_mcp_tool", { parameters: { server: "other" } }));
  assert.ok(!isBrokerTool("mcp_brokerage_x"));
  const r = parseAgyLine(JSON.stringify({ type: "result", conversation_id: "c1", status: "success", response: "ok",
    usage: { input_tokens: 9, output_tokens: 4, thinking_tokens: 1, cache_read_tokens: 2, total_tokens: 16 }, denied_actions: [{}, {}], extra: 1 }));
  assert.deepEqual(r, { kind: "result", status: "SUCCESS", conversationId: "c1", response: "ok", error: undefined,
    usage: { input: 9, output: 4, thinking: 1, cacheRead: 2 }, denied: 2 });
  assert.equal(parseAgyLine('{"type":"brand_new_event"}').kind, "ignored");
  assert.equal(parseAgyLine("plain text error").kind, "noise");
  assert.equal(userTurnLine("a\nb"), '{"event":"user","message":{"content":"a\\nb"}}\n');
});

test("events: reads the payload agy nests under the event name", () => {
  const line = (event: string, payload: object, outer: object = {}) => parseAgyLine(JSON.stringify({ event, ...outer, [event]: payload }));
  assert.deepEqual(line("init", { cwd: "/w", tools: [] }, { conversation_id: "c1" }), { kind: "init", conversationId: "c1" });
  assert.deepEqual(line("step_update", { step_type: "agent_response", state: "ACTIVE", text_delta: "Hi" }), { kind: "text", delta: "Hi" });
  assert.deepEqual(line("step_update", { step_type: "agent_response", state: "DONE" }), { kind: "message_done" });
  assert.deepEqual(line("step_update", { step_type: "tool", state: "DONE", tool_name: "run_command", tool_info: { name: "run_command" } }),
    { kind: "tool_step", name: "run_command", builtin: true, done: true });
  assert.equal(line("step_update", { step_type: "subagent", state: "DONE", subagent_info: { subagents: [] } }).kind, "subagent");
  assert.deepEqual(line("result", { conversation_id: "c1", status: "SUCCESS", response: "ok", usage: { input_tokens: 9 }, denied_actions: [{}] }),
    { kind: "result", status: "SUCCESS", conversationId: "c1", response: "ok", error: undefined,
      usage: { input: 9, output: undefined, thinking: undefined, cacheRead: undefined }, denied: 1 });
});

test("events: a failed result is never reported as a completed response", () => {
  const fails = (result: object, status: number, code: string) => {
    const ev = parseAgyLine(JSON.stringify({ event: "result", result }));
    assert.ok(ev.kind === "result");
    assert.throws(() => new TurnMapper("gm").result(ev), (e: unknown) => e instanceof ProxyError && e.status === status && e.code === code, JSON.stringify(result));
  };
  // Line printed by agy 1.6.3 (linux_amd64) when it is not logged in.
  fails({ conversation_id: "", status: "ERROR", response: "", error: "authentication failed or timed out", duration_seconds: 0, num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0 }, finished_reason: "error" }, 503, "gemini_login_required");
  fails({ status: "ERROR", response: "", error: "429 RESOURCE_EXHAUSTED" }, 429, "gemini_rate_limited");
  fails({ status: "ERROR", error: { code: 429, message: "try later" } }, 429, "gemini_rate_limited");
  fails({ status: "ERROR", error: "403 PERMISSION_DENIED: TOS_VIOLATION" }, 403, "account_blocked");
  fails({ status: "ERROR" }, 502, "gemini_cli_failed");
  // Unknown shapes and statuses fail closed.
  fails({}, 502, "gemini_cli_failed");
  fails({ outcome: { status: "ERROR" } }, 502, "gemini_cli_failed");
  fails({ status: "BRAND_NEW" }, 502, "gemini_cli_failed");
});

test("events: failure classification", () => {
  assert.equal(classifyFailure("403 PERMISSION_DENIED: TOS_VIOLATION"), "blocked");
  assert.equal(classifyFailure("429 RESOURCE_EXHAUSTED"), "rate_limited");
  assert.equal(classifyFailure("Error: authentication required"), "login");
  assert.equal(classifyFailure("something else"), "failed");
});

test("events: mapper builds message and function_call items, usage and terminal", () => {
  const m = new TurnMapper("gm");
  const a = m.text("He");
  assert.deepEqual(a.map(e => e.type), ["response.created", "response.output_item.added", "response.content_part.added", "response.output_text.delta"]);
  m.text("llo");
  const done = m.functionCalls([{ callId: "call_1", name: "lookup", arguments: '{"q":1}' }]);
  assert.deepEqual(done.map(e => e.type), ["response.output_text.done", "response.content_part.done", "response.output_item.done",
    "response.output_item.added", "response.function_call_arguments.delta", "response.function_call_arguments.done", "response.output_item.done", "response.completed"]);
  const final = done.at(-1)!.response;
  assert.equal(final.output[0].content[0].text, "Hello");
  assert.deepEqual({ ...final.output[1], id: "x" }, { id: "x", type: "function_call", status: "completed", call_id: "call_1", name: "lookup", arguments: '{"q":1}' });
  assert.deepEqual(m.text("late"), [], "nothing after the terminal event");

  const m2 = new TurnMapper("gm");
  const out = m2.result({ kind: "result", status: "SUCCESS", response: "full text", usage: { input: 10, output: 5, thinking: 2, cacheRead: 3 }, denied: 0 });
  const t = out.at(-1)!;
  assert.equal(t.type, "response.completed");
  assert.equal(t.response.output[0].content[0].text, "full text", "result.response used when no deltas streamed");
  assert.deepEqual(t.response.usage, { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 3 }, output_tokens_details: { reasoning_tokens: 2 } });

  const m3 = new TurnMapper("gm");
  assert.equal(m3.result({ kind: "result", status: "CANCELED", denied: 0 }).at(-1)!.type, "response.incomplete");
  assert.equal(new TurnMapper("gm").result({ kind: "result", status: "SUCCESS", usage: { output: 1 }, denied: 0 }).at(-1)!.response.usage.input_tokens, undefined);
  assert.throws(() => new TurnMapper("gm").result({ kind: "result", status: "ERROR", error: "RESOURCE_EXHAUSTED", denied: 0 }),
    (e: unknown) => e instanceof ProxyError && e.status === 429 && e.code === "gemini_rate_limited");
});

test("request: validation and rejected parameters", () => {
  const bad = (body: object, code: string) => assert.throws(() => parseRequest(body, "gm"), (e: unknown) => e instanceof ProxyError && e.status === 400 && e.code === code);
  bad({ input: [{ role: "user", content: [{ type: "input_image", image_url: "data:x" }] }] }, "unsupported_content");
  bad({ input: [{ type: "function_call_output", call_id: "c", output: [{ type: "input_image" }] }] }, "unsupported_content");
  bad({ input: "hi", previous_response_id: "resp_1" }, "unsupported_parameter");
  bad({ input: "hi", background: true }, "unsupported_parameter");
  bad({ input: "hi", reasoning: { effort: "minimal" } }, "unsupported_effort");
  assert.throws(() => parseRequest({ input: "hi" }, "bad model; rm"), /Invalid model/);
  const ok = parseRequest({ input: "hi", store: true, include: ["x"], max_output_tokens: 5, reasoning: { effort: "high" },
    tools: [{ type: "function", name: "a", parameters: { type: "object" } }, { type: "web_search" }] }, "gm");
  assert.equal(ok.effort, "high");
  assert.deepEqual(ok.omitted, ["store", "include", "max_output_tokens"]);
  assert.equal(ok.toolsDropped, 1);
  assert.deepEqual(ok.tools.map(t => t.name), ["a"]);
  assert.equal(parseRequest({ input: "hi", tools: [{ type: "function", name: "a" }], tool_choice: "none" }, "gm").tools.length, 0);
  assert.equal(canonicalArguments('{ "b":1, "a":2 }'), '{"a":2,"b":1}');
});

test("request: fresh text puts instructions first and replays history as a transcript", () => {
  const items = canonicalItems([
    { role: "developer", content: "Be terse." },
    { role: "user", content: "find x" },
    { type: "function_call", call_id: "c1", name: "lookup", arguments: "{\"q\":\"x\"}" },
    { type: "function_call_output", call_id: "c1", output: "42" },
    { role: "assistant", content: [{ type: "output_text", text: "It is 42." }] },
    { role: "user", content: "thanks" },
  ]);
  const { history, next } = splitHistory(items);
  assert.equal(history.length, 5);
  assert.deepEqual(next, [{ kind: "message", role: "user", text: "thanks" }]);
  const { text, replayed } = freshText("SYS", items);
  assert.ok(replayed);
  assert.ok(text.startsWith("<system_instructions>\nSYS\n\nBe terse.\n</system_instructions>"));
  assert.match(text, /<conversation_transcript>\n\[User\]\nfind x\n\n\[Assistant tool call id=c1 name=lookup\]\n\{"q":"x"\}\n\n\[Tool result id=c1\]\n42/);
  assert.match(text, /<latest_input>\n\[User\]\nthanks\n<\/latest_input>$/);
  assert.deepEqual(freshText("", canonicalItems("hello")), { text: "hello", replayed: false });
});

test("settings: merge preserves unrelated keys; checker; writer refuses invalid JSON", () => {
  const existing = { theme: "dark", nested: { a: 1 }, permissions: { allow: ["command(regex:ls)"], ask: ["read_url(x)"], deny: ["write_file(/etc)"] } };
  const merged = mergePolicy(existing);
  assert.equal(merged.theme, "dark");
  assert.deepEqual(merged.nested, { a: 1 });
  assert.equal(merged.toolPermission, "strict");
  assert.deepEqual(merged.permissions.allow, ["mcp(broker/*)"]);
  assert.deepEqual(merged.permissions.ask, ["read_url(x)"]);
  assert.deepEqual(merged.permissions.deny, ["write_file(/etc)", ...REQUIRED_DENY]);
  assert.deepEqual(checkPolicy(merged), { ok: true, problems: [] });
  const weak = checkPolicy(existing);
  assert.ok(!weak.ok);
  assert.ok(weak.problems.includes("toolPermission is not \"strict\""));
  assert.ok(weak.problems.includes("missing deny rule command(regex:.*)"));
  assert.ok(weak.problems.includes("unexpected allow rules (1)"));

  const dir = tempDir();
  const path = join(dir, "a", "settings.json");
  assert.deepEqual(policyStatus(path), { ok: false, problems: ["agy settings.json not found"] });
  assert.ok(writeManagedSettings(path).ok);
  assert.ok(policyStatus(path).ok);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  writeFileSync(path, JSON.stringify({ keep: true, permissions: { deny: ["x"] } }));
  assert.ok(writeManagedSettings(path).ok);
  const after = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(after.keep, true);
  assert.ok(after.permissions.deny.includes("x"));
  mkdirSync(join(dir, "b"));
  writeFileSync(join(dir, "b", "settings.json"), "{not json");
  assert.equal(writeManagedSettings(join(dir, "b", "settings.json")).ok, false);
  assert.equal(readFileSync(join(dir, "b", "settings.json"), "utf8"), "{not json", "unparsable file left untouched");
});
