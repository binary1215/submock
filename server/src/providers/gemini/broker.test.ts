import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { connect } from "node:net";
import { test } from "node:test";
import type { JsonObject } from "../../types.js";
import { Broker, type BrokerCall } from "./broker.js";
import { BROKER_SERVER } from "./testkit.js";

const tools = [{ name: "lookup", description: "Find things", inputSchema: { type: "object", properties: { q: { type: "string" } } } }];

/** Spawn brokerServer.js like agy would and talk MCP JSON-RPC over its stdio. */
function mcp(env: Record<string, string>) {
  const child = spawn(process.execPath, [BROKER_SERVER], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }) as ChildProcessWithoutNullStreams;
  let buf = "";
  const waiting = new Map<number, (m: JsonObject) => void>();
  const all: JsonObject[] = [];
  child.stdout.on("data", chunk => {
    buf += String(chunk);
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
      all.push(msg);
      waiting.get(msg.id)?.(msg); waiting.delete(msg.id);
    }
  });
  let id = 0;
  const exited = new Promise<number | null>(r => child.on("close", code => r(code)));
  return {
    child, all, exited,
    request: (method: string, params: JsonObject = {}) => new Promise<JsonObject>(resolve => {
      const i = ++id;
      waiting.set(i, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n");
    }),
    notify: (method: string) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n"),
  };
}

test("broker: MCP initialize, tools/list and a held tools/call resolved by the proxy", async () => {
  const broker = new Broker();
  const calls: BrokerCall[] = [];
  const handle = await broker.register("s1", tools, call => calls.push(call));
  const m = mcp({ BROKER_PORT: String(handle.port), BROKER_NONCE: handle.nonce, BROKER_SESSION: "s1" });
  try {
    const init = await m.request("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
    assert.deepEqual(init.result.capabilities, { tools: {} });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    m.notify("notifications/initialized");
    assert.deepEqual((await m.request("ping")).result, {});
    const list = await m.request("tools/list");
    assert.deepEqual(list.result.tools, tools);
    assert.equal((await m.request("resources/list")).error.code, -32601);

    const pending = m.request("tools/call", { name: "lookup", arguments: { q: "x" } });
    while (!calls.length) await new Promise(r => setTimeout(r, 10));
    assert.equal(calls[0].name, "lookup");
    assert.equal(calls[0].arguments, '{"q":"x"}');
    assert.match(calls[0].callId, /^call_[0-9a-f]{24}$/);
    await new Promise(r => setTimeout(r, 100));
    assert.equal(m.all.filter(x => x.result?.content).length, 0, "the call is held until the client answers");
    calls[0].resolve("42");
    assert.deepEqual((await pending).result, { content: [{ type: "text", text: "42" }], isError: false });

    const unknown = await m.request("tools/call", { name: "rm_rf", arguments: {} });
    assert.equal(unknown.result.isError, true);

    // Session close rejects held calls and ends the broker process.
    const held = m.request("tools/call", { name: "lookup", arguments: {} });
    while (calls.length < 2) await new Promise(r => setTimeout(r, 10));
    handle.close("closed for test");
    const rejected = await held;
    assert.equal(rejected.result.isError, true);
    assert.equal(await m.exited, 0);
  } finally {
    m.child.kill();
    await broker.close();
  }
});

test("broker: wrong nonce or session is rejected; oversized frames close the connection", async () => {
  const broker = new Broker();
  const calls: BrokerCall[] = [];
  const handle = await broker.register("s1", tools, call => calls.push(call));
  try {
    // Raw TCP with a wrong nonce: error frame, then close; no tool listing.
    const frames = await new Promise<string>(resolve => {
      const s = connect({ host: "127.0.0.1", port: handle.port }, () => {
        s.write(JSON.stringify({ type: "hello", session: "s1", nonce: "0".repeat(64) }) + "\n");
        s.write(JSON.stringify({ type: "list", id: 1 }) + "\n");
      });
      let data = "";
      s.on("data", d => { data += d; });
      s.on("close", () => resolve(data));
      s.on("error", () => {});
    });
    assert.ok(frames.includes("unauthorized"));
    assert.ok(!frames.includes("list_result"));
    assert.equal(broker.rejected, 1);

    // brokerServer with a wrong nonce exits 3 and never lists tools.
    const m = mcp({ BROKER_PORT: String(handle.port), BROKER_NONCE: "ab".repeat(32), BROKER_SESSION: "s1" });
    void m.request("tools/list");
    assert.equal(await m.exited, 3);
    assert.equal(m.all.filter(x => x.result?.tools).length, 0);
    // Right nonce, wrong session id.
    const m2 = mcp({ BROKER_PORT: String(handle.port), BROKER_NONCE: handle.nonce, BROKER_SESSION: "s2" });
    void m2.request("tools/list");
    assert.equal(await m2.exited, 3);
    assert.equal(broker.rejected, 3);

    // An unterminated frame larger than the bound is dropped.
    const closed = await new Promise<boolean>(resolve => {
      const s = connect({ host: "127.0.0.1", port: handle.port }, () => {
        s.write(JSON.stringify({ type: "hello", session: "s1", nonce: handle.nonce }) + "\n");
        s.write("x".repeat(9 * 1024 * 1024));
      });
      s.on("close", () => resolve(true));
      s.on("error", () => {});
    });
    assert.ok(closed);
    assert.equal(calls.length, 0);
  } finally {
    await broker.close();
  }
});
