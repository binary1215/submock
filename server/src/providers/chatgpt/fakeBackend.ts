/** Test-only fake of the ChatGPT Codex backend and OAuth issuer (no real network). */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import type { JsonObject } from "../../types.js";

export const jwt = (claims: JsonObject): string =>
  `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

// Fixed once per test run: building the same tag twice must give the same token, even across a second boundary.
const DEFAULT_EXP = Math.floor(Date.now() / 1000) + 3600;
export const accessToken = (tag: string, expSeconds = DEFAULT_EXP) => jwt({ exp: expSeconds, tag });
export const idToken = (accountId = "acct_123") => jwt({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } });

export interface Seen { path: string; headers: IncomingMessage["headers"]; body: string; json?: JsonObject }

export type Handler = (req: Seen, res: ServerResponse) => void | Promise<void>;

export function sse(res: ServerResponse, events: JsonObject[]): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end("data: [DONE]\n\n");
}

export function json(res: ServerResponse, status: number, body: JsonObject): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/** Codex-shaped stream whose terminal `output` is elided (empty), as the real backend does. */
export function codexEvents(text = "Hello", elide = true): JsonObject[] {
  const reasoning = { id: "rs_1", type: "reasoning", summary: [], encrypted_content: "enc" };
  const msg = { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  return [
    { type: "response.created", response: { id: "resp_1", object: "response", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...reasoning } },
    { type: "response.output_item.done", output_index: 0, item: reasoning },
    { type: "response.output_item.added", output_index: 1, item: { ...msg, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", output_index: 1, content_index: 0, item_id: "msg_1", delta: text },
    { type: "response.output_item.done", output_index: 1, item: msg },
    { type: "response.completed", response: { id: "resp_1", object: "response", status: "completed", output: elide ? [] : [reasoning, msg], usage: { input_tokens: 7, output_tokens: 3 } } },
  ];
}

/** Minimal valid PNG of the given size (IHDR + IEND, CRC-correct). */
export function tinyPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", Buffer.alloc(4)), chunk("IEND", Buffer.alloc(0))]);
}

export async function startFakeBackend() {
  const seen: Seen[] = [];
  const handlers: Record<string, Handler> = {};
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    let parsed: JsonObject | undefined;
    try { parsed = JSON.parse(body); } catch { parsed = undefined; }
    const s: Seen = { path: (req.url ?? "/").split("?")[0], headers: req.headers, body, json: parsed };
    seen.push(s);
    const h = handlers[s.path];
    if (!h) { json(res, 404, { error: { message: "no handler" } }); return; }
    await h(s, res);
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    seen,
    handlers,
    of: (path: string) => seen.filter(s => s.path === path),
    close: () => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

export function tempHome(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "chatgpt-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
