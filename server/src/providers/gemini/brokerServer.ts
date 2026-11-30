/**
 * Standalone stdio MCP server spawned by agy (from the session workspace's
 * `.agents/mcp_config.json`). It exposes the client's tools and forwards every call to the proxy
 * over loopback TCP; it executes nothing itself. Minimal MCP over newline-delimited JSON-RPC 2.0:
 * initialize, notifications/initialized, ping, tools/list, tools/call.
 *
 * Environment: BROKER_PORT, BROKER_NONCE, BROKER_SESSION. Writes only JSON-RPC to stdout and
 * nothing to stderr (agy may log it). Exits when the proxy connection or stdin closes; exits 3 if
 * the proxy refuses the nonce.
 */
import { connect, type Socket } from "node:net";
import { LineSplitter } from "./lines.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const MAX_LINE = 8 * 1024 * 1024;
const PROTOCOL_VERSION = "2025-06-18";

const port = Number(process.env.BROKER_PORT);
const nonce = process.env.BROKER_NONCE ?? "";
const session = process.env.BROKER_SESSION ?? "";

let socket: Socket | undefined;
let seq = 0;
const waiting = new Map<number, (msg: Json) => void>();
let exiting = false;

function out(msg: Json): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
}

function exit(code: number): void {
  if (exiting) return;
  exiting = true;
  for (const resolve of waiting.values()) resolve({ type: "call_result", text: "The tool broker connection closed.", isError: true });
  waiting.clear();
  // Let pending stdout writes flush before exiting.
  process.stdout.write("", () => process.exit(code));
}

const ready = new Promise<void>((resolve) => {
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !nonce || !session) { exit(2); return; }
  const s = connect({ host: "127.0.0.1", port });
  socket = s;
  s.setNoDelay(true);
  let authenticated = false;
  const lines = new LineSplitter(MAX_LINE, line => {
    let msg: Json;
    try { msg = JSON.parse(line); } catch { exit(4); return; }
    if (!authenticated) {
      if (msg.type === "ready") { authenticated = true; resolve(); } else exit(3);
      return;
    }
    const id = typeof msg.id === "number" ? msg.id : -1;
    const done = waiting.get(id);
    if (done) { waiting.delete(id); done(msg); }
  }, () => exit(4));
  s.on("connect", () => s.write(JSON.stringify({ type: "hello", session, nonce }) + "\n"));
  s.on("data", chunk => lines.push(chunk));
  s.on("error", () => exit(authenticated ? 0 : 5));
  s.on("close", () => exit(authenticated ? 0 : 3));
});

function ask(msg: Json): Promise<Json> {
  const id = ++seq;
  return new Promise(resolve => {
    waiting.set(id, resolve);
    socket!.write(JSON.stringify({ ...msg, id }) + "\n");
  });
}

async function handle(req: Json): Promise<void> {
  const hasId = req.id !== undefined && req.id !== null;
  const reply = (result: Json) => { if (hasId) out({ id: req.id, result }); };
  const fail = (code: number, message: string) => { if (hasId) out({ id: req.id, error: { code, message } }); };
  switch (req.method) {
    case "initialize": {
      const requested = req.params?.protocolVersion;
      reply({
        protocolVersion: typeof requested === "string" ? requested : PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "broker", version: "0.1.0" },
      });
      return;
    }
    case "ping": reply({}); return;
    case "tools/list": {
      await ready;
      const res = await ask({ type: "list" });
      reply({ tools: Array.isArray(res.tools) ? res.tools : [] });
      return;
    }
    case "tools/call": {
      await ready;
      const name = req.params?.name;
      if (typeof name !== "string") { fail(-32602, "Tool name is required."); return; }
      const args = req.params?.arguments;
      const res = await ask({ type: "call", name, arguments: args && typeof args === "object" ? args : {} });
      reply({ content: [{ type: "text", text: typeof res.text === "string" ? res.text : "" }], isError: res.isError === true });
      return;
    }
    default:
      if (typeof req.method === "string" && req.method.startsWith("notifications/")) return;
      fail(-32601, "Method not found.");
  }
}

const input = new LineSplitter(MAX_LINE, line => {
  if (!line.trim()) return;
  let req: Json;
  try { req = JSON.parse(line); } catch { out({ id: null, error: { code: -32700, message: "Parse error." } }); return; }
  if (!req || typeof req !== "object" || Array.isArray(req)) { out({ id: null, error: { code: -32600, message: "Invalid request." } }); return; }
  handle(req).catch(() => { if (req.id !== undefined) out({ id: req.id, error: { code: -32603, message: "Internal error." } }); });
}, () => exit(4));
process.stdin.on("data", chunk => input.push(chunk));
process.stdin.on("end", () => exit(0));
process.stdin.on("error", () => exit(0));
