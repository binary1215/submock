import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { KeyRing } from "./auth.js";
import { errorBody, sendJson, serveTurn, type FrontDeps } from "./front.js";
import "./translate/all.js";
import { Readiness } from "./readiness.js";
import { ProxyError, type JsonObject, type Protocol } from "./types.js";

/** Client request body ceiling; long sessions with screenshots grow large. Override: MAX_REQUEST_BYTES. */
const MAX_BODY = (() => {
  const v = Number(process.env.MAX_REQUEST_BYTES ?? 64 * 1024 * 1024);
  return Number.isSafeInteger(v) && v >= 1024 * 1024 ? v : 64 * 1024 * 1024;
})();

async function readJson(req: IncomingMessage): Promise<JsonObject> {
  const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") throw new ProxyError(415, "unsupported_media_type", "Content-Type must be application/json.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new ProxyError(413, "request_too_large", "Request body is too large.");
    chunks.push(chunk);
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new ProxyError(400, "invalid_json", "Request body must be valid JSON."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ProxyError(400, "invalid_json", "Request body must be a JSON object.");
  return body as JsonObject;
}

export interface AppDeps extends FrontDeps {
  keys: KeyRing;
}

/** In-flight request tracking for graceful shutdown. */
export interface Lifecycle {
  inflight: number;
  draining: boolean;
}

/** HTTP surface: /v1/messages, /v1/responses(/compact), /v1/images/generations, /v1/models, /health. */
export function createApp(input: AppDeps, lifecycle: Lifecycle = { inflight: 0, draining: false }): Server {
  const deps: AppDeps = { ...input, readiness: input.readiness ?? new Readiness() };
  return createServer((req, res) => {
    if (lifecycle.draining && (req.url ?? "/").split("?")[0] !== "/health") {
      // Shutting down: finish what is running, refuse new turns so clients retry elsewhere/later.
      sendJson(res, 503, { error: { type: "server_error", code: "shutting_down", message: "The proxy is restarting; retry shortly." } }, { connection: "close", "retry-after": "5" });
      return;
    }
    lifecycle.inflight++;
    let done = false;
    const finish = () => { if (!done) { done = true; lifecycle.inflight--; } };
    res.once("finish", finish);
    res.once("close", finish);
    void handle(req, res, deps).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: { type: "server_error", code: "internal_error", message: "Internal error." } });
      else res.destroy();
    });
  });
}

async function handle(req: IncomingMessage, res: ServerResponse, deps: AppDeps): Promise<void> {
  const path = (req.url ?? "/").split("?")[0];
  const front: Protocol = path.startsWith("/v1/messages") ? "messages" : "responses";

  if (req.method === "GET" && path === "/health") {
    sendJson(res, 200, { status: "ok" });
    return;
  }

  const principal = deps.keys.authenticate(req);
  if (!principal) {
    sendJson(res, 401, errorBody(front, 401, "invalid_api_key", "Missing or invalid API key."));
    return;
  }

  try {
    if (req.method === "GET" && path === "/v1/models") return await sendModels(req, res, deps);
    if (req.method === "GET" && path === "/v1/status") return await sendStatus(res, deps);
    if (req.method !== "POST") throw new ProxyError(404, "not_found", "Not found.");

    if (path === "/v1/messages/count_tokens") {
      throw new ProxyError(501, "count_tokens_unsupported", "Token counting is not available on subscription backends.");
    }
    const body = await readJson(req);
    if (path === "/v1/messages") return await serveTurn("messages", body, principal, res, deps);
    if (path === "/v1/responses") return await serveTurn("responses", body, principal, res, deps);
    if (path === "/v1/responses/compact") return await extra("compact", body, principal, res, deps);
    if (path === "/v1/images/generations") return await extra("images", body, principal, res, deps);
    throw new ProxyError(404, "not_found", "Not found.");
  } catch (error) {
    const e = error instanceof ProxyError ? error : new ProxyError(500, "internal_error", "Internal error.");
    sendJson(res, e.status, errorBody(front, e.status, e.code, e.message));
  }
}

async function extra(kind: "compact" | "images", body: JsonObject, principal: string, res: ServerResponse, deps: AppDeps): Promise<void> {
  // Images route to the provider that offers them; compaction routes by model.
  const route = kind === "compact" ? deps.registry.routes.get(String(body.model ?? "")) : undefined;
  const provider = kind === "compact"
    ? (route ? deps.providers.get(route.provider) : undefined)
    : [...deps.providers.values()].find(p => p.images);
  const fn = provider?.[kind];
  if (!provider || !fn) throw new ProxyError(kind === "compact" && !route ? 404 : 501, `${kind}_unavailable`, `No enabled provider supports ${kind}.`);
  if (deps.breaker.isOpen(provider.id)) throw new ProxyError(503, "provider_blocked", `Provider '${provider.id}' is paused after an account block signal.`);
  if (!(await deps.readiness!.connected(provider))) {
    throw new ProxyError(503, `${provider.id}_login_required`, `The ${provider.id} subscription is not logged in on this proxy.`);
  }
  const controller = new AbortController();
  res.once("close", () => { if (!res.writableFinished) controller.abort(); });
  // Same per-turn upstream timeout as /v1/messages and /v1/responses. The race answers on time even if a
  // provider ignores the abort signal; the abort still tells it to release its resources.
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ProxyError(504, "timeout", `The ${kind} request did not complete in time.`));
    }, deps.timeoutMs);
    timer.unref();
  });
  try {
    const result = await Promise.race([fn.call(provider, { ...body, ...(route ? { model: route.model } : {}) },
      { requestId: `req_${Date.now()}`, principal, model: route?.model ?? String(body.model ?? ""), signal: controller.signal }), deadline]);
    sendJson(res, 200, result);
  } catch (error) {
    if (error instanceof ProxyError && error.accountBlocked) deps.breaker.trip(provider.id, error.code);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Only models whose subscription is connected (and not paused) are advertised. */
async function sendModels(req: IncomingMessage, res: ServerResponse, deps: AppDeps): Promise<void> {
  const usable = new Set<string>();
  for (const [id, p] of deps.providers) {
    if (!deps.breaker.isOpen(id) && await deps.readiness!.connected(p)) usable.add(id);
  }
  const routes = deps.registry.list().filter(r => usable.has(r.provider) && !r.protocol);
  if (req.headers["anthropic-version"]) {
    const data = routes.map(r => ({ type: "model", id: r.alias, display_name: r.alias, created_at: "2026-01-01T00:00:00Z" }));
    sendJson(res, 200, { data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null });
  } else {
    sendJson(res, 200, { object: "list", data: routes.map(r => ({ id: r.alias, object: "model", created: 0, owned_by: r.provider })) });
  }
}

async function sendStatus(res: ServerResponse, deps: AppDeps): Promise<void> {
  const out: JsonObject = {};
  for (const [id, p] of deps.providers) {
    out[id] = deps.breaker.isOpen(id) ? { state: "blocked", ...deps.breaker.info(id) } : await deps.readiness!.status(p);
  }
  sendJson(res, 200, { providers: out });
}
