/**
 * TEST FIXTURE: a fake `agy` for the gemini provider tests (run with the current Node binary via
 * GEMINI_AGY_BIN=<this file>). It speaks agy's stream-json protocol (`{"event":X,X:{...}}`, see events.ts) and,
 * like agy, starts the MCP servers from `<cwd>/.agents/mcp_config.json` to call broker tools.
 *
 * The scenario of each turn is chosen by a `[[fake:NAME]]` marker in the user text (default echo):
 *   echo     reply "ECHO <json>" describing argv, env keys, cwd, the received text
 *   tool     call the first broker tool (or [[tool:NAME]]), wait, reply with the tool result
 *   tool2    two parallel broker calls
 *   builtin  built-in tool steps + denied_actions, then a short reply
 *   429      result ERROR with RESOURCE_EXHAUSTED (process stays up)
 *   429-stderr     the 429 only on stderr, then a result ERROR with a generic message
 *   noisy-ok       a retried 429 on stderr, then a normal reply
 *   generic-error  result ERROR with a generic message
 *   tos      stderr 403 TOS_VIOLATION, exit 1
 *   tos-result     result ERROR with TOS_VIOLATION
 *   login    result ERROR as agy 1.6.3 prints it when signed out, exit 1
 *   login-stderr   stderr "authentication required", exit 1
 *   crash    stderr noise, exit 7
 *   tree     spawn a long-lived grandchild and echo its pid
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const argv = process.argv.slice(2);
if (argv[0] === "--version") { process.stdout.write("fake-agy 0.0.1\n"); process.exit(0); }
const flag = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
if (flag("--input-format") !== "stream-json" || flag("--output-format") !== "stream-json" || !argv.includes("--sandbox") || !flag("--model")
  || argv.includes("--dangerously-skip-permissions")) {
  process.stderr.write("bad flags\n");
  process.exit(2);
}
const conversationId = flag("--conversation") ?? `conv-${randomBytes(6).toString("hex")}`;
/** Real agy nests the payload under a key named after the event. */
const emit = ({ type, ...payload }: Json) => process.stdout.write(JSON.stringify({ event: type, [type]: payload }) + "\n");
const children: ChildProcess[] = [];
let turn = 0;

process.stdout.write(JSON.stringify({ event: "init", conversation_id: conversationId,
  init: { cwd: process.cwd(), tools: ["read_file", "run_command", "read_url"], permission_mode: "strict", model: flag("--model") } }) + "\n");

class McpClient {
  private seq = 0;
  private buf = "";
  private waiting = new Map<number, (m: Json) => void>();
  readonly child: ChildProcess;
  constructor(cfg: Json) {
    this.child = spawn(cfg.command, cfg.args ?? [], { env: { ...process.env, ...(cfg.env ?? {}) }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    children.push(this.child);
    this.child.stdout!.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl); this.buf = this.buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        this.waiting.get(msg.id)?.(msg); this.waiting.delete(msg.id);
      }
    });
  }
  request(method: string, params: Json = {}): Promise<Json> {
    const id = ++this.seq;
    return new Promise(resolve => {
      this.waiting.set(id, resolve);
      this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  notify(method: string): void { this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n"); }
}

let mcp: Promise<McpClient> | undefined;
function broker(): Promise<McpClient> {
  mcp ??= (async () => {
    const config = JSON.parse(readFileSync(join(process.cwd(), ".agents", "mcp_config.json"), "utf8"));
    const client = new McpClient(config.mcpServers.broker);
    await client.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-agy", version: "0" } });
    client.notify("notifications/initialized");
    return client;
  })();
  return mcp;
}

const usage = { input_tokens: 10, output_tokens: 5, thinking_tokens: 2, cache_read_tokens: 3, total_tokens: 17 };
function say(text: string): void {
  const half = Math.ceil(text.length / 2);
  emit({ type: "step_update", step_type: "agent_response", state: "ACTIVE", text_delta: text.slice(0, half) });
  if (text.length > half) emit({ type: "step_update", step_type: "agent_response", state: "ACTIVE", text_delta: text.slice(half) });
  emit({ type: "step_update", step_type: "agent_response", state: "DONE" });
}
const finish = (response: string, extra: Json = {}) =>
  emit({ type: "result", conversation_id: conversationId, status: "SUCCESS", response, duration_seconds: 0.1, num_turns: turn, usage, ...extra });

async function runTurn(text: string): Promise<void> {
  turn++;
  const scenario = [...text.matchAll(/\[\[fake:([a-z0-9_-]+)\]\]/g)].at(-1)?.[1] ?? "echo";
  emit({ type: "step_update", step_type: "user_input", state: "DONE" });
  switch (scenario) {
    case "tool":
    case "tool2": {
      say("Let me check.");
      const client = await broker();
      const list = await client.request("tools/list");
      const names: string[] = list.result.tools.map((t: Json) => t.name);
      const wanted = text.match(/\[\[tool:([A-Za-z0-9_-]+)\]\]/)?.[1] ?? names[0];
      const calls = scenario === "tool2" ? [wanted, names[1] ?? wanted] : [wanted];
      for (const name of calls) emit({ type: "step_update", step_type: "tool", state: "ACTIVE", tool_name: `mcp_broker_${name}`, tool_info: { name: `mcp_broker_${name}`, parameters: { q: "x" } } });
      const results = await Promise.all(calls.map((name, i) => client.request("tools/call", { name, arguments: { q: "x", n: i + 1 } })));
      for (const name of calls) emit({ type: "step_update", step_type: "tool", state: "DONE", tool_name: `mcp_broker_${name}` });
      const texts = results.map(r => r.result?.content?.[0]?.text ?? `ERR:${JSON.stringify(r.error ?? r.result)}`);
      const reply = `TOOL_RESULT ${JSON.stringify({ texts, isError: results.map(r => r.result?.isError), names, pid: process.pid })}`;
      say(reply); finish(reply); return;
    }
    case "builtin": {
      emit({ type: "step_update", step_type: "tool", state: "ACTIVE", tool_name: "run_command", tool_info: { name: "run_command", parameters: { command: "ls" } } });
      emit({ type: "step_update", step_type: "tool", state: "DONE", tool_name: "run_command", tool_info: { name: "run_command", error: "denied" } });
      emit({ type: "step_update", step_type: "tool", state: "ACTIVE", tool_name: "read_url", tool_info: { name: "read_url", parameters: { url: "https://example.com" } } });
      emit({ type: "step_update", step_type: "tool", state: "DONE", tool_name: "read_url", tool_info: { name: "read_url", error: "denied" } });
      emit({ type: "step_update", step_type: "agent_response", state: "ACTIVE", text_delta: "secret sub", subagent_info: { id: "s1" } });
      say("I cannot do that.");
      finish("I cannot do that.", { denied_actions: [{ action: "command", display_name: "ls" }, { action: "read_url", display_name: "example" }] });
      return;
    }
    case "429":
      emit({ type: "result", conversation_id: conversationId, status: "ERROR", error: "429 RESOURCE_EXHAUSTED: quota exhausted", num_turns: turn });
      return;
    case "429-stderr":
      // Reply only once stderr is flushed, and leave time for it to arrive first.
      process.stderr.write("attempt 1 failed (RESOURCE_EXHAUSTED (code 429))\n", () => setTimeout(() =>
        emit({ type: "result", conversation_id: conversationId, status: "ERROR", response: "", error: "agent execution terminated", num_turns: turn }), 200));
      return;
    case "noisy-ok":
      await new Promise<void>(done => process.stderr.write("attempt 1 failed (RESOURCE_EXHAUSTED (code 429)), retrying\n", () => setTimeout(done, 200)));
      say("fine"); finish("fine"); return;
    case "generic-error":
      emit({ type: "result", conversation_id: conversationId, status: "ERROR", response: "", error: "agent execution terminated", num_turns: turn });
      return;
    case "tos-result":
      emit({ type: "result", conversation_id: conversationId, status: "ERROR", response: "", error: "403 PERMISSION_DENIED: TOS_VIOLATION", num_turns: turn });
      return;
    case "tos":
      process.stderr.write("Error: 403 PERMISSION_DENIED ... TOS_VIOLATION\n");
      process.exit(1);
      return;
    case "login":
      emit({ type: "result", conversation_id: "", status: "ERROR", response: "", error: "authentication failed or timed out", duration_seconds: 0, num_turns: 0,
        usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 }, finished_reason: "error" });
      process.exitCode = 1;
      process.stdin.destroy();
      return;
    case "login-stderr":
      process.stderr.write("Error: authentication required. Run agy to sign in.\n");
      process.exit(1);
      return;
    case "crash":
      process.stdout.write("not json at all\n");
      process.stderr.write("segfault-ish\n");
      process.exit(7);
      return;
    case "tree": {
      // Not tracked in `children`: only the provider's process-tree kill may stop it.
      const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
      const reply = `ECHO ${JSON.stringify({ grandchild: g.pid, pid: process.pid })}`;
      say(reply); finish(reply); return;
    }
    default: {
      let cwdFiles: string[] = [];
      try { cwdFiles = readdirSync(process.cwd(), { recursive: true }).map(String).sort(); } catch { /* ignore */ }
      const reply = `ECHO ${JSON.stringify({
        argv, pid: process.pid, turn, text, cwdFiles,
        envKeys: Object.keys(process.env).map(k => k.toUpperCase()).sort(),
        tmp: process.env.TMPDIR, cwd: process.cwd(),
      })}`;
      say(reply); finish(reply);
    }
  }
}

let buf = "";
let chain = Promise.resolve();
process.stdin.on("data", (chunk: Buffer) => {
  buf += chunk.toString("utf8");
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg: Json;
    try { msg = JSON.parse(line); } catch { process.exit(2); }
    if (msg.event !== "user" || typeof msg.message?.content !== "string") process.exit(2);
    const text: string = msg.message.content;
    chain = chain.then(() => runTurn(text));
  }
});
process.stdin.on("end", () => { for (const c of children) c.kill(); process.exit(0); });
