import http, { type ClientRequest, type IncomingHttpHeaders } from "node:http";
import https from "node:https";
import { randomBytes } from "node:crypto";
import { upstreamStateScope, type Credential } from "./credentials.js";
import { UsageObserver, type ObservedUsage } from "./usageObserver.js";

interface CliUpstreamRequest {
  kind: "inference" | "compaction";
  usage: UsageObserver;
  done: Promise<void>;
  outgoing?: ClientRequest;
}

export interface CliUpstreamTurn {
  active: boolean;
  calls: number;
  scope: string;
  model: string;
  failure?: { status: number; body: Buffer; contentType: string; code?: string };
  outgoing?: ClientRequest;
  compacting?: boolean;
  inferenceCalls?: number;
  requests?: CliUpstreamRequest[];
  thinkingDisplay?: "updates";
  nativeSystems?: { index: number; marker: string; message: Record<string, unknown>; wireMessage?: Record<string, unknown> | null }[];
  nativeSystemReplay?: boolean;
  importContinuation?: string;
}

/** Sum actual provider calls, including CLI compaction, without double-counting
 * the SDK's cumulative result counters or inventing missing usage. */
export async function cliTurnUsage(turn: CliUpstreamTurn): Promise<ObservedUsage | undefined> {
  const requests = [...(turn.requests ?? [])];
  if (!requests.length) return undefined;
  await Promise.all(requests.map(request => request.done));
  const values = requests.map(request => request.usage.snapshot());
  const fields = ["inputTokens", "outputTokens", "cacheCreationInputTokens", "cacheReadInputTokens",
    "cacheCreation5mTokens", "cacheCreation1hTokens"] as const;
  const result = { usageComplete: values.every(value => value.usageComplete) } as ObservedUsage;
  for (const field of fields) {
    const counts = values.map(value => value[field]);
    const known = counts.filter((value): value is number => value !== null);
    const total = known.length ? known.reduce((sum, value) => sum + value, 0) : null;
    result[field] = total !== null && Number.isSafeInteger(total) ? total : null;
  }
  return result;
}
const hop = new Set(["connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "proxy-authenticate", "proxy-authorization"]);

export function upstreamUrl(base: string, path: string, query = ""): URL {
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid upstream URL");
  }
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1" + path;
  url.search = query;
  return url;
}

/** Forward only Anthropic protocol headers from the worker's CLI; attach the real credential here. */
export function upstreamHeaders(incoming: IncomingHttpHeaders, credential: Credential, nativeBody: unknown): http.OutgoingHttpHeaders {
  const excluded = new Set([...hop, ...String(incoming.connection ?? "").split(",").map(v => v.trim().toLowerCase())]);
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (!excluded.has(name) && (name.startsWith("anthropic-") ||
      ["content-type", "accept", "user-agent", "x-request-id", "x-client-request-id", "idempotency-key"].includes(name))) {
      headers[name] = value;
    }
  }
  headers["anthropic-version"] ??= "2023-06-01";
  headers["accept-encoding"] = "identity";
  const value = nativeBody && typeof nativeBody === "object" && !Array.isArray(nativeBody)
    ? (nativeBody as Record<string, unknown>).thinking : undefined;
  const thinking = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const updates = thinking && (thinking.type === "adaptive" || thinking.type === "enabled") && thinking.display === "updates";
  if (credential.kind === "oauth" || updates) {
    const betas = String(headers["anthropic-beta"] || "").split(",").map(s => s.trim()).filter(Boolean);
    if (credential.kind === "oauth" && !betas.includes("oauth-2025-04-20")) betas.push("oauth-2025-04-20");
    if (updates && !betas.includes("thinking-display-updates-2026-08-18")) betas.push("thinking-display-updates-2026-08-18");
    headers["anthropic-beta"] = betas.join(",");
  }
  if (credential.kind === "oauth") headers.authorization = `Bearer ${credential.token}`;
  else headers["x-api-key"] = credential.token;
  return headers;
}

export interface CliUpstreamOptions {
  baseUrl: string;
  timeoutMs: number;
  resolveCredential: (signal: AbortSignal) => Promise<Credential | null>;
}

/**
 * Private loopback relay between the CLI worker and Anthropic. The worker only ever holds a
 * per-session random nonce; the real OAuth token/API key stays in this process.
 */
export class CliUpstream {
  private readonly clients = new Map<string, CliUpstreamTurn>();
  private server?: http.Server;
  private starting?: Promise<string>;

  constructor(private readonly options: CliUpstreamOptions) {}

  async register(turn: CliUpstreamTurn): Promise<{ base: string; token: string; close: () => void }> {
  const clients = this.clients, options = this.options;
  if (!this.starting) {
    const server = this.server = http.createServer((req, res) => {
      void (async () => {
        const authorization = req.headers.authorization;
        const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : req.headers["x-api-key"];
        const owner = typeof token === "string" ? clients.get(token) : undefined;
        const path = new URL(req.url ?? "/", "http://localhost");
        const messages = req.method === "POST" && path.pathname === "/v1/messages";
        const auxiliary = req.method === "GET" && path.pathname.startsWith("/v1/models") ||
          req.method === "POST" && path.pathname === "/v1/messages/count_tokens";
        if (!owner || (!messages && !auxiliary)) { res.writeHead(401).end(); return; }
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 10 * 1024 * 1024) { res.writeHead(413).end(); return; }
          chunks.push(Buffer.from(chunk));
        }
        let bytes = Buffer.concat(chunks);
        const body = bytes.length ? JSON.parse(bytes.toString("utf8")) : undefined;
        if (messages && (!owner.active || !owner.compacting && (owner.inferenceCalls ?? 0) > 0 || body?.model !== owner.model)) {
          res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ type: "error",
            error: { type: "invalid_request_error", message: "One configured-model inference belongs to each caller turn; CLI compaction is accounted separately." } }));
          return;
        }
        if (messages) { owner.calls++; if (!owner.compacting) owner.inferenceCalls = (owner.inferenceCalls ?? 0) + 1; }
        // Resuming a caller history ends in an unanswered caller turn. The
        // pinned CLI inserts an inert assistant reply before its stdin trigger.
        // Remove only the exact pair associated with this private nonce, on
        // every replay; otherwise the model sees the caller request as finished.
        if (messages && owner.importContinuation && Array.isArray(body?.messages)) {
          const marker = owner.importContinuation;
          const index = body.messages.findIndex((message: Record<string, any>) => message.role === "user" &&
            (message.content === marker || Array.isArray(message.content) && message.content.some((block: Record<string, any>) => block.type === "text" && block.text === marker)));
          if (index >= 0) {
            const message = body.messages[index];
            const remaining = typeof message.content === "string" ? [] : message.content.filter((block: Record<string, any>) => !(block.type === "text" && block.text === marker));
            if (remaining.length) message.content = remaining;
            else body.messages.splice(index, 1);
            const previous = body.messages[index - 1];
            const synthetic = previous?.role === "assistant" && (previous.content === "No response requested." ||
              Array.isArray(previous.content) && previous.content.length === 1 && previous.content[0].type === "text" && previous.content[0].text === "No response requested.");
            if (synthetic) body.messages.splice(index - 1, 1);
            bytes = Buffer.from(JSON.stringify(body));
          }
        }
        // The pinned CLI resume transport renders caller-owned system text via
        // attachment rows but cannot retain their native cache/lifetime fields.
        // Restore ONLY our exact role:system carrier, in place, before any model
        // call (including compaction). Caller-relative lifetimes have already
        // been resolved so the CLI's own helper users cannot expire them early.
        if (messages && owner.nativeSystems?.length && Array.isArray(body?.messages)) {
          let restored = false;
          const seen = new Set<string>();
          body.messages = body.messages.flatMap((message: Record<string, any>) => {
            if (message.role !== "system") return [message];
            const text = typeof message.content === "string" ? message.content : Array.isArray(message.content) ?
              message.content.filter((block: Record<string, any>) => block?.type === "text").map((block: Record<string, any>) => block.text).join("\n") : "";
            const mappings = owner.nativeSystems!.map(value => ({ value, offset: text.indexOf(value.marker) }))
              .filter(value => value.offset >= 0).sort((a, b) => a.offset - b.offset);
            if (!mappings.length) return [message];
            restored = true;
            // Adjacent persisted attachments are coalesced into one system
            // string by the pinned CLI. Expand every owned carrier in order,
            // keeping any unrelated CLI system text at its original position.
            const result: Record<string, unknown>[] = [];
            let cursor = 0;
            for (const { value, offset } of mappings) {
              seen.add(value.marker);
              const source = value.message.content;
              const sourceText = typeof source === "string" ? source : Array.isArray(source) ? source.map(block => block.text).join("\n\n") : "";
              const carrier = value.marker + "\n" + sourceText;
              if (offset < cursor || !text.startsWith(carrier, offset)) throw new Error("invalid_cli_system_carrier");
              const prefix = text.slice(cursor, offset);
              if (prefix.trim()) result.push({ ...message, content: prefix });
              const native = value.wireMessage === undefined ? value.message : value.wireMessage;
              if (native !== null) result.push(native);
              cursor = offset + carrier.length;
            }
            const suffix = text.slice(cursor);
            if (suffix.trim()) result.push({ ...message, content: suffix });
            return result;
          });
          // CLI compact replacement can remove imported attachment rows.
          // Reattach active caller instructions after the new summary; expired
          // caller text is still excluded by the current wireMessage policy.
          if (owner.nativeSystemReplay) for (const mapping of owner.nativeSystems) {
            const native = mapping.wireMessage === undefined ? mapping.message : mapping.wireMessage;
            if (!seen.has(mapping.marker) && native !== null) { body.messages.push(native); restored = true; }
          }
          if (restored) bytes = Buffer.from(JSON.stringify(body));
        }
        // The SDK's option union predates the public updates display. Complete
        // this explicit caller option on the genuine CLI's inference request;
        // internal compaction retains its own thinking/rendering policy.
        if (messages && !owner.compacting && owner.thinkingDisplay === "updates" && body?.thinking &&
            ["adaptive", "enabled"].includes(body.thinking.type) && body.thinking.display !== "updates") {
          body.thinking.display = "updates";
          bytes = Buffer.from(JSON.stringify(body));
        }
        const cancel = new AbortController();
        const onClose = () => cancel.abort();
        res.once("close", onClose);
        let credential: Credential | null;
        try { credential = await options.resolveCredential(cancel.signal); } finally { res.off("close", onClose); }
        // Refresh can outlive a cancelled caller. Recheck ownership after the
        // await before creating any provider request, as the HTTP relay does.
        if (res.destroyed || clients.get(String(token)) !== owner || messages && !owner.active) {
          res.destroy(); return;
        }
        if (!credential || upstreamStateScope(options.baseUrl, credential) !== owner.scope) {
          // Missing/expired login, or the account changed under a live session.
          if (messages && !owner.failure) owner.failure = { status: 503, body: Buffer.alloc(0), contentType: "application/json",
            code: credential ? "credential_changed" : "upstream_not_configured" };
          res.writeHead(503).end(); return;
        }
        const url = upstreamUrl(options.baseUrl, path.pathname.slice(3), path.search);
        const headers = upstreamHeaders(req.headers, credential, body);
        if (bytes.length) headers["content-length"] = bytes.length;
        let finishUsage: (() => void) | undefined;
        let receivedResponse = false;
        const record: CliUpstreamRequest | undefined = messages ? {
          kind: owner.compacting ? "compaction" : "inference", usage: new UsageObserver(true),
          done: new Promise<void>(resolve => { finishUsage = resolve; }),
        } : undefined;
        if (record) (owner.requests ??= []).push(record);
        const outgoing = (url.protocol === "https:" ? https : http).request(url, { method: req.method, headers }, incoming => {
          receivedResponse = true;
          void (async () => {
            const status = incoming.statusCode ?? 502;
            res.writeHead(status, Object.fromEntries(Object.entries(incoming.headers).filter(([name]) => !hop.has(name))));
            const errorChunks: Buffer[] = []; let errorSize = 0;
            for await (const chunk of incoming) {
              const value = Buffer.from(chunk);
              record?.usage.write(value);
              if (messages && status >= 400 && errorSize < 65536) {
                errorChunks.push(value.subarray(0, 65536 - errorSize)); errorSize += value.length;
              }
              if (res.destroyed) break;
              if (!res.write(value)) await new Promise<void>(resolve => {
                // Remove whichever listener did not fire (same pattern as front.write / cliRelay.writeCliBytes).
                const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
                res.once("drain", done); res.once("close", done);
              });
            }
            record?.usage.end();
            if (messages && status >= 400 && !owner.failure) owner.failure = { status, body: Buffer.concat(errorChunks),
              contentType: String(incoming.headers["content-type"] ?? "application/json") };
            res.end();
          })().catch(() => res.destroy()).finally(() => finishUsage?.());
        });
        if (record) record.outgoing = outgoing;
        if (messages) owner.outgoing = outgoing;
        outgoing.setTimeout(options.timeoutMs, () => outgoing.destroy());
        outgoing.on("error", () => { finishUsage?.(); if (!res.headersSent) res.writeHead(502).end(); else res.destroy(); });
        outgoing.on("close", () => { if (!receivedResponse) finishUsage?.(); });
        res.on("close", () => { if (!res.writableFinished) outgoing.destroy(); });
        outgoing.end(bytes.length ? bytes : undefined);
      })().catch(() => { if (!res.headersSent) res.writeHead(400).end(); else res.destroy(); });
    });
    this.starting = new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.unref(); resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
      });
    });
  }
  const base = await this.starting, token = randomBytes(32).toString("hex");
  clients.set(token, turn);
  return { base, token, close: () => { turn.outgoing?.destroy(); for (const request of turn.requests ?? []) request.outgoing?.destroy(); clients.delete(token); } };
  }

  async close(): Promise<void> {
    for (const turn of this.clients.values()) turn.outgoing?.destroy();
    this.clients.clear();
    const server = this.server;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    this.server = undefined; this.starting = undefined;
  }
}
