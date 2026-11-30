/**
 * Proxy side of the client-tool broker. agy spawns `brokerServer.js` (a stdio MCP server) from the
 * session workspace's mcp_config.json; that process connects back here over loopback TCP and
 * authenticates with a per-session random nonce. The proxy answers `list` with the session's
 * client tool definitions and holds each `call` until the client sends the matching
 * function_call_output. Nothing is ever executed here.
 *
 * Wire (newline-delimited JSON, both directions):
 *   -> {type:"hello", session, nonce}            <- {type:"ready"} | {type:"error"} + close
 *   -> {type:"list", id}                         <- {type:"list_result", id, tools:[{name,description,inputSchema}]}
 *   -> {type:"call", id, name, arguments}        <- {type:"call_result", id, text, isError}
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import type { JsonObject } from "../../types.js";
import { LineSplitter } from "./lines.js";
import type { ToolDef } from "./request.js";

export const BROKER_MAX_LINE = 8 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 5000;

export interface BrokerCall {
  callId: string;
  name: string;
  /** JSON text of the arguments object. */
  arguments: string;
  resolve(text: string): void;
  reject(message: string): void;
}

interface Registration {
  nonce: Buffer;
  tools: ToolDef[];
  onCall: (call: BrokerCall) => void;
  sockets: Set<Socket>;
  pending: Map<string, BrokerCall>;
  closed: boolean;
}

export interface BrokerHandle {
  readonly sessionId: string;
  readonly nonce: string;
  readonly port: number;
  close(reason?: string): void;
}

export class Broker {
  private server?: Server;
  private starting?: Promise<number>;
  private readonly sessions = new Map<string, Registration>();
  /** Connections refused for a bad hello (observability for tests and status). */
  rejected = 0;

  async start(): Promise<number> {
    if (!this.starting) {
      this.starting = new Promise<number>((resolve, reject) => {
        const server = createServer(socket => this.accept(socket));
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
          this.server = server;
          const address = server.address();
          resolve(typeof address === "object" && address ? address.port : 0);
        });
      });
    }
    return this.starting;
  }

  async register(sessionId: string, tools: ToolDef[], onCall: (call: BrokerCall) => void): Promise<BrokerHandle> {
    const port = await this.start();
    const nonce = randomBytes(32);
    const reg: Registration = { nonce, tools, onCall, sockets: new Set(), pending: new Map(), closed: false };
    this.sessions.set(sessionId, reg);
    return {
      sessionId,
      nonce: nonce.toString("hex"),
      port,
      close: (reason = "The session closed before the client returned a tool result.") => {
        if (reg.closed) return;
        reg.closed = true;
        this.sessions.delete(sessionId);
        for (const call of reg.pending.values()) call.reject(reason);
        reg.pending.clear();
        for (const s of reg.sockets) { s.end(); setTimeout(() => s.destroy(), 1000).unref(); }
      },
    };
  }

  private accept(socket: Socket): void {
    socket.setNoDelay(true);
    let reg: Registration | undefined;
    const send = (msg: JsonObject) => { if (!socket.destroyed) socket.write(JSON.stringify(msg) + "\n"); };
    const refuse = () => { this.rejected++; send({ type: "error", code: "unauthorized" }); socket.end(); setTimeout(() => socket.destroy(), 100).unref(); };
    const hello = setTimeout(() => refuse(), HELLO_TIMEOUT_MS);
    hello.unref();
    const lines = new LineSplitter(BROKER_MAX_LINE, line => {
      let msg: JsonObject;
      try { msg = JSON.parse(line); } catch { socket.destroy(); return; }
      if (!msg || typeof msg !== "object") { socket.destroy(); return; }
      if (!reg) {
        clearTimeout(hello);
        const candidate = msg.type === "hello" && typeof msg.session === "string" ? this.sessions.get(msg.session) : undefined;
        const given = typeof msg.nonce === "string" && /^[0-9a-f]{64}$/.test(msg.nonce) ? Buffer.from(msg.nonce, "hex") : undefined;
        if (!candidate || candidate.closed || !given || !timingSafeEqual(given, candidate.nonce)) { lines.stop(); refuse(); return; }
        reg = candidate;
        reg.sockets.add(socket);
        send({ type: "ready" });
        return;
      }
      const r = reg;
      if (msg.type === "list") {
        send({ type: "list_result", id: msg.id, tools: r.tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
      } else if (msg.type === "call") {
        const name = typeof msg.name === "string" ? msg.name : "";
        if (!r.tools.some(t => t.name === name)) { send({ type: "call_result", id: msg.id, text: `Unknown tool '${name.slice(0, 64)}'.`, isError: true }); return; }
        const args = msg.arguments && typeof msg.arguments === "object" && !Array.isArray(msg.arguments) ? msg.arguments : {};
        let settled = false;
        const callId = `call_${randomBytes(12).toString("hex")}`;
        const settle = (text: string, isError: boolean) => {
          if (settled) return;
          settled = true;
          r.pending.delete(callId);
          send({ type: "call_result", id: msg.id, text, isError });
        };
        const call: BrokerCall = { callId, name, arguments: JSON.stringify(args), resolve: t => settle(t, false), reject: m => settle(m, true) };
        r.pending.set(callId, call);
        r.onCall(call);
      }
    }, () => socket.destroy());
    socket.on("data", chunk => lines.push(chunk));
    socket.on("error", () => { /* peer went away */ });
    socket.on("close", () => { clearTimeout(hello); lines.stop(); reg?.sockets.delete(socket); });
  }

  async close(): Promise<void> {
    for (const id of [...this.sessions.keys()]) {
      const reg = this.sessions.get(id)!;
      reg.closed = true;
      for (const call of reg.pending.values()) call.reject("The proxy is shutting down.");
      for (const s of reg.sockets) s.destroy();
    }
    this.sessions.clear();
    const server = this.server;
    this.server = undefined;
    this.starting = undefined;
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
