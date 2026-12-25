import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ProxyError, type JsonObject } from "../../types.js";
import { alive, ctx, echoOf, makeProvider, tempDir, textOf, turn, user, waitFor } from "./testkit.js";

const lookupTool = { type: "function", name: "lookup", description: "Look things up", parameters: { type: "object", properties: { q: { type: "string" } } } };
const rejects = (p: Promise<unknown>, status: number, code: string, blocked?: boolean) =>
  assert.rejects(p, (e: unknown) => e instanceof ProxyError && e.status === status && e.code === code && (blocked === undefined || e.accountBlocked === blocked));

test("plain text turn: event sequence, usage, spawn flags, minimal env, empty workspace", async () => {
  process.env.GEMINI_TEST_SECRET = "do-not-leak";
  const p = makeProvider();
  try {
    assert.equal(p.id, "gemini");
    assert.equal(p.protocol, "responses");
    const status = await p.status();
    assert.equal(status.state, "ready");
    assert.match(status.detail ?? "", /fake-agy 0\.0\.1/);
    const { events, response } = await turn(p, { model: "alias", input: "hello there", instructions: "Be nice.", reasoning: { effort: "high" }, store: false });
    assert.deepEqual(events.map(e => e.type), ["response.created", "response.output_item.added", "response.content_part.added",
      "response.output_text.delta", "response.output_text.delta", "response.output_text.done", "response.content_part.done",
      "response.output_item.done", "response.completed"]);
    assert.equal(response.status, "completed");
    assert.equal(response.model, "gemini-test-flash");
    assert.deepEqual(response.usage, { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 3 }, output_tokens_details: { reasoning_tokens: 2 } });
    const echo = echoOf(response);
    assert.deepEqual(echo.argv, ["--input-format", "stream-json", "--output-format", "stream-json", "--sandbox", "--model", "gemini-test-flash", "--effort", "high"]);
    assert.equal(echo.text, "<system_instructions>\nBe nice.\n</system_instructions>\n\nhello there");
    assert.ok(!echo.envKeys.includes("GEMINI_TEST_SECRET"), "proxy environment is not inherited");
    assert.ok(echo.envKeys.includes("PATH"));
    assert.ok(echo.tmp.startsWith(join(p.options.home, "sessions")), "TMPDIR points into the session directory");
    assert.deepEqual(echo.cwdFiles.map((f: string) => f.replace(/\\/g, "/")), [".agents", ".agents/mcp_config.json"]);
  } finally {
    delete process.env.GEMINI_TEST_SECRET;
    await p.shutdown();
  }
});

test("live continuation reuses the same process and sends only the new user turn", async () => {
  const p = makeProvider();
  try {
    const input1 = [user("first")];
    const r1 = (await turn(p, { input: input1, instructions: "SYS" })).response;
    const e1 = echoOf(r1);
    const input2 = [...input1, ...r1.output, user("second")];
    const r2 = (await turn(p, { input: input2, instructions: "SYS" })).response;
    const e2 = echoOf(r2);
    assert.equal(e2.pid, e1.pid);
    assert.equal(e2.turn, 2);
    assert.equal(e2.text, "second");
    assert.equal(p.sessions.sessions.size, 1);
    // Different instructions are a different conversation: fresh replay, not the live process.
    const r3 = (await turn(p, { input: input2, instructions: "OTHER" })).response;
    assert.notEqual(echoOf(r3).pid, e1.pid);
    assert.match(echoOf(r3).text, /<conversation_transcript>/);
  } finally { await p.shutdown(); }
});

test("client tool call is relayed as function_call and resumed on the same live process", async () => {
  const p = makeProvider();
  try {
    const input1 = [user("[[fake:tool]] find x")];
    const { events, response: r1 } = await turn(p, { input: input1, tools: [lookupTool] });
    const types = events.map(e => e.type);
    assert.ok(types.includes("response.function_call_arguments.delta") && types.includes("response.function_call_arguments.done"));
    assert.equal(types.at(-1), "response.completed");
    assert.equal(r1.output.length, 2);
    assert.equal(textOf(r1), "Let me check.");
    const fc = r1.output[1];
    assert.equal(fc.type, "function_call");
    assert.equal(fc.name, "lookup");
    assert.deepEqual(JSON.parse(fc.arguments), { q: "x", n: 1 });
    assert.match(fc.call_id, /^call_/);
    const session = [...p.sessions.sessions.values()][0];
    assert.equal(session.state, "awaiting");
    assert.equal(r1.usage, undefined, "no usage until agy reports a result");
    // Nothing stored for path 1.5 while the run is waiting on a tool.
    const convFile = join(p.options.home, "conversations.json");
    assert.ok(!existsSync(convFile) || Object.keys(JSON.parse(readFileSync(convFile, "utf8"))).length === 0);

    const input2 = [...input1, ...r1.output, { type: "function_call_output", call_id: fc.call_id, output: "forty-two" }];
    const r2 = (await turn(p, { input: input2, tools: [lookupTool] })).response;
    const result = JSON.parse(textOf(r2).replace(/^TOOL_RESULT /, ""));
    assert.deepEqual(result.texts, ["forty-two"]);
    assert.deepEqual(result.names, ["lookup"]);
    assert.equal(r2.status, "completed");
    assert.equal(p.sessions.sessions.size, 1);
    assert.equal([...p.sessions.sessions.values()][0], session, "same live session");
    assert.equal(session.state, "idle");

    // Parallel broker calls are batched into one client turn.
    const input3 = [...input2, ...r2.output, user("[[fake:tool2]] again")];
    const r3 = (await turn(p, { input: input3, tools: [lookupTool] })).response;
    const calls = r3.output.filter((i: JsonObject) => i.type === "function_call");
    assert.equal(calls.length, 2);
    const input4 = [...input3, ...r3.output, ...calls.map((c: JsonObject, i: number) => ({ type: "function_call_output", call_id: c.call_id, output: `r${i}` }))];
    const r4 = (await turn(p, { input: input4, tools: [lookupTool] })).response;
    assert.deepEqual(JSON.parse(textOf(r4).replace(/^TOOL_RESULT /, "")).texts, ["r0", "r1"]);
  } finally { await p.shutdown(); }
});

test("path 1.5: a dead session is resumed with --conversation and only the new turn", async () => {
  const p = makeProvider();
  try {
    const input1 = [user("remember: plum")];
    const r1 = (await turn(p, { input: input1 })).response;
    const pid1 = echoOf(r1).pid;
    const convFile = join(p.options.home, "conversations.json");
    const stored = Object.values(JSON.parse(readFileSync(convFile, "utf8"))) as JsonObject[];
    assert.equal(stored.length, 1);
    if (process.platform !== "win32") assert.equal(statSync(convFile).mode & 0o777, 0o600);
    for (const s of [...p.sessions.sessions.values()]) { s.close(); await s.exited; }
    await waitFor(() => !alive(pid1));

    const r2 = (await turn(p, { input: [...input1, ...r1.output, user("what was it?")] })).response;
    const e2 = echoOf(r2);
    assert.notEqual(e2.pid, pid1);
    assert.deepEqual(e2.argv.slice(-2), ["--conversation", stored[0].id]);
    assert.equal(e2.text, "what was it?");
    assert.equal(e2.turn, 1);
  } finally { await p.shutdown(); }
});

test("path 2: unknown history is replayed as one serialized turn in a fresh process", async () => {
  const p = makeProvider();
  try {
    const input = [
      { role: "system", content: "Old system." },
      user("find x"),
      { type: "function_call", call_id: "c1", name: "lookup", arguments: "{\"q\":\"x\"}" },
      { type: "function_call_output", call_id: "c1", output: "42" },
      { role: "assistant", content: [{ type: "output_text", text: "It is 42." }] },
      user("thanks"),
    ];
    const e = echoOf((await turn(p, { input, instructions: "SYS", tools: [lookupTool] })).response);
    assert.ok(!e.argv.includes("--conversation"));
    assert.ok(e.text.startsWith("<system_instructions>\nSYS\n\nOld system.\n</system_instructions>"));
    assert.match(e.text, /\[Assistant tool call id=c1 name=lookup\]\n\{"q":"x"\}\n\n\[Tool result id=c1\]\n42\n\n\[Assistant\]\nIt is 42\./);
    assert.match(e.text, /<latest_input>\n\[User\]\nthanks\n<\/latest_input>$/);

    // A tool output for a session that is gone (never stored for 1.5) is replayed too.
    const input1 = [user("[[fake:tool]] q")];
    const r1 = (await turn(p, { input: input1, tools: [lookupTool] })).response;
    for (const s of [...p.sessions.sessions.values()]) { s.close(); await s.exited; }
    const fc = r1.output.find((i: JsonObject) => i.type === "function_call");
    const r2 = (await turn(p, { input: [...input1, ...r1.output, { type: "function_call_output", call_id: fc.call_id, output: "v [[fake:echo]]" }], tools: [lookupTool] })).response;
    const e2 = echoOf(r2);
    assert.ok(!e2.argv.includes("--conversation"));
    assert.match(e2.text, new RegExp(`\\[Tool result id=${fc.call_id}\\]\\nv \\[\\[fake:echo\\]\\]`));
  } finally { await p.shutdown(); }
});

test("built-in tool attempts and denied actions produce no client events", async () => {
  const p = makeProvider();
  const logs: string[] = [];
  const original = console.error;
  console.error = (line: string) => { logs.push(String(line)); };
  try {
    const { events, response } = await turn(p, { input: "[[fake:builtin]] list files" });
    assert.ok(!events.some(e => e.type.includes("function_call")));
    assert.equal(response.output.length, 1);
    assert.equal(textOf(response), "I cannot do that.", "subagent text is not relayed");
    const log = logs.map(l => JSON.parse(l)).find(l => l.event === "gemini_turn");
    assert.equal(log.builtinToolSteps, 2);
    assert.equal(log.deniedActions, 2);
    assert.equal(log.subagentSteps, 1);
    assert.equal(log.history, "fresh");
    assert.ok(!logs.join("\n").includes("list files"), "prompts never logged");
  } finally {
    console.error = original;
    await p.shutdown();
  }
});

test("429 starts a cooldown: 503 gemini_cooling_down until it expires, no retry", async () => {
  let now = Date.now();
  const p = makeProvider({ now: () => now, cooldownSeconds: 600 });
  try {
    await rejects(turn(p, { input: "[[fake:429]] hi" }), 429, "gemini_rate_limited");
    assert.equal(p.sessions.sessions.size, 0);
    await rejects(turn(p, { input: "hi" }), 503, "gemini_cooling_down");
    assert.match((await p.status()).detail ?? "", /Cooling down/);
    // Cooldown survives a restart (persisted under GEMINI_HOME).
    const p2 = makeProvider({ home: p.options.home, now: () => now });
    await rejects(p2.open({ input: "hi" }, ctx()), 503, "gemini_cooling_down");
    await p2.shutdown();
    now += 601_000;
    assert.equal(textOf((await turn(p, { input: "hi" })).response).startsWith("ECHO"), true);
  } finally { await p.shutdown(); }
});

test("429 reported only on stderr starts the cooldown; stderr of a finished turn is not reused", async () => {
  const p = makeProvider();
  try {
    const first = await turn(p, { input: [user("[[fake:noisy-ok]] hi")] });
    assert.equal(textOf(first.response), "fine");
    await rejects(turn(p, { input: [user("[[fake:noisy-ok]] hi"), ...first.response.output, user("[[fake:generic-error]] again")] }), 502, "gemini_cli_failed");
    await rejects(turn(p, { input: "[[fake:429-stderr]] hi" }), 429, "gemini_rate_limited");
    await rejects(turn(p, { input: "hi" }), 503, "gemini_cooling_down");
  } finally { await p.shutdown(); }
});

test("TOS_VIOLATION trips the breaker; login and crash map to sanitized errors", async () => {
  const p = makeProvider();
  try {
    await rejects(turn(p, { input: "[[fake:tos]] hi" }), 403, "account_blocked", true);
    await rejects(turn(p, { input: "[[fake:tos-result]] hi" }), 403, "account_blocked", true);
    await rejects(turn(p, { input: "[[fake:crash]] hi" }), 502, "gemini_cli_failed", false);
    await assert.rejects(turn(p, { input: "[[fake:crash]] hi" }), (e: ProxyError) => !e.message.includes("segfault"));
    await rejects(turn(p, { input: "[[fake:login]] hi" }), 503, "gemini_login_required");
    assert.equal((await p.status()).state, "login_required");
    await turn(p, { input: "hi" });
    assert.equal((await p.status()).state, "ready", "a successful turn clears the login flag");
    await rejects(turn(p, { input: "[[fake:login-stderr]] hi" }), 503, "gemini_login_required");
  } finally { await p.shutdown(); }
});

test("rejected inputs never spawn agy; missing policy fails closed", async () => {
  const p = makeProvider();
  try {
    await rejects(p.open({ input: [{ role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AA" }] }] }, ctx()), 400, "unsupported_content");
    await rejects(p.open({ input: "hi", previous_response_id: "resp_1" }, ctx()), 400, "unsupported_parameter");
    await rejects(p.open({ input: "hi", background: true }, ctx()), 400, "unsupported_parameter");
    await rejects(p.open({ input: "hi", reasoning: { effort: "ultra" } }, ctx()), 400, "unsupported_effort");
    assert.equal(p.sessions.sessions.size, 0);
  } finally { await p.shutdown(); }
  const unmanaged = makeProvider({ manageSettings: false });
  try {
    await rejects(unmanaged.open({ input: "hi" }, ctx()), 503, "gemini_policy_missing");
    const s = await unmanaged.status();
    assert.equal(s.state, "error");
    assert.match(s.detail ?? "", /policy/);
  } finally { await unmanaged.shutdown(); }
  const missing = makeProvider({ agyBin: join(tempDir(), "no-such-agy") });
  try {
    assert.match((await missing.status()).detail ?? "", /not found/);
  } finally { await missing.shutdown(); }
});

test("close and TTL kill the agy process tree and remove the session directory", async () => {
  const p = makeProvider({ sessionTtlSeconds: 1, sweepIntervalMs: 100 });
  try {
    const e = echoOf((await turn(p, { input: "[[fake:tree]] go" })).response);
    assert.ok(alive(e.pid) && alive(e.grandchild));
    await waitFor(() => p.sessions.sessions.size === 0, 5000);
    await waitFor(() => !alive(e.pid) && !alive(e.grandchild));
    await waitFor(() => readdirCount(join(p.options.home, "sessions")) === 0);
  } finally { await p.shutdown(); }

  const q = makeProvider();
  const e = echoOf((await turn(q, { input: "[[fake:tree]] go" })).response);
  // Leave a tool call pending, then shut down: held broker calls are rejected and everything dies.
  await turn(q, { input: "[[fake:tool]] x", tools: [lookupTool] });
  const pids = [...q.sessions.sessions.values()].map(s => s.child!.pid!);
  await q.shutdown();
  await waitFor(() => !alive(e.pid) && !alive(e.grandchild) && pids.every(pid => !alive(pid)));
});

function readdirCount(dir: string): number {
  return existsSync(dir) ? readdirSync(dir).length : 0;
}
