import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { accumulator, isErrorEvent, isTerminal } from "./accumulate.js";
import type { Breaker } from "./breaker.js";
import { encodeEvent } from "./sse.js";
import { translatorFor } from "./translate/index.js";
import { ProxyError, type JsonObject, type Protocol, type Provider, type ProviderCall, type StateSealer } from "./types.js";
import { logRequest, usageOf } from "./usage.js";
import type { Registry } from "./registry.js";
import type { Readiness } from "./readiness.js";

export interface FrontDeps {
  registry: Registry;
  providers: Map<string, Provider>;
  breaker: Breaker;
  state: StateSealer;
  timeoutMs: number;
  /** Subscription-login gate; createApp always provides one. */
  readiness?: Readiness;
}

/** Error body in the client's protocol. */
export function errorBody(protocol: Protocol, status: number, code: string, message: string): JsonObject {
  const type = status === 401 ? "authentication_error" : status === 403 ? "permission_error" : status === 404 ? "not_found_error"
    : status === 429 ? "rate_limit_error" : status === 529 ? "overloaded_error" : status < 500 ? "invalid_request_error" : "api_error";
  return protocol === "messages"
    ? { type: "error", error: { type, message } }
    : { error: { type: status < 500 ? "invalid_request_error" : "server_error", code, message, param: null } };
}

export function sendJson(res: ServerResponse, status: number, body: JsonObject, headers: Record<string, string> = {}): void {
  if (res.headersSent) { res.destroy(); return; }
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...headers });
  res.end(data);
}

async function write(res: ServerResponse, chunk: string, signal: AbortSignal): Promise<void> {
  if (res.destroyed || signal.aborted) throw new ProxyError(499, "request_cancelled", "Request cancelled.");
  if (res.write(chunk)) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => { res.off("drain", ok); res.off("close", bad); signal.removeEventListener("abort", bad); };
    const ok = () => { cleanup(); resolve(); };
    const bad = () => { cleanup(); reject(new ProxyError(499, "request_cancelled", "Request cancelled.")); };
    res.once("drain", ok); res.once("close", bad); signal.addEventListener("abort", bad, { once: true });
  });
}

/**
 * Serve one /v1/messages or /v1/responses request: route by model, translate if the provider speaks
 * the other protocol, stream (or accumulate) the result, and commit provider state only after a
 * clean terminal event.
 */
export async function serveTurn(front: Protocol, body: JsonObject, principal: string, res: ServerResponse, deps: FrontDeps): Promise<void> {
  const started = Date.now();
  const requestId = `req_${randomUUID().replace(/-/g, "")}`;
  const stream = body?.stream === true;
  const alias = typeof body?.model === "string" ? body.model : "";
  const route = deps.registry.routes.get(alias);
  const log = { id: requestId, principal, front, provider: route?.provider ?? "-", model: route?.model ?? alias, stream };

  if (!route) {
    sendJson(res, 404, errorBody(front, 404, "model_not_found", `Unknown model '${alias.slice(0, 128)}'.`));
    logRequest({ ...log, status: 404, outcome: "error", ms: Date.now() - started, usage: {}, code: "model_not_found" });
    return;
  }
  const provider = deps.providers.get(route.provider);
  if (!provider) {
    sendJson(res, 503, errorBody(front, 503, "provider_unavailable", `Provider '${route.provider}' is not enabled.`));
    logRequest({ ...log, status: 503, outcome: "error", ms: Date.now() - started, usage: {}, code: "provider_unavailable" });
    return;
  }
  if (deps.breaker.isOpen(provider.id)) {
    sendJson(res, 503, errorBody(front, 503, "provider_blocked", `Provider '${provider.id}' is paused after an account block signal.`));
    logRequest({ ...log, status: 503, outcome: "error", ms: Date.now() - started, usage: {}, code: "provider_blocked" });
    return;
  }

  if (deps.readiness && !(await deps.readiness.connected(provider))) {
    const code = `${provider.id}_login_required`;
    sendJson(res, 503, errorBody(front, 503, code, `The ${provider.id} subscription is not logged in on this proxy.`));
    logRequest({ ...log, status: 503, outcome: "error", ms: Date.now() - started, usage: {}, code });
    return;
  }

  const controller = new AbortController();
  let cancelled = false;
  const onClose = () => { if (!res.writableFinished) { cancelled = true; controller.abort(); } };
  res.once("close", onClose);
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs);
  timer.unref();

  const dropped = { other_scope: 0, expired: 0 };
  const tctx = {
    principal, provider: provider.id, model: route.model, state: deps.state,
    report: (_event: "reasoning_dropped", reason: "other_scope" | "expired") => { dropped[reason]++; },
  };
  const acc = accumulator(front);
  let call: ProviderCall | undefined;
  let mapper: ReturnType<ReturnType<typeof translatorFor>["events"]> | undefined;
  let status = 200;
  let outcome: "success" | "error" | "cancelled" = "error";
  let code: string | undefined;
  let finished = false;
  const finish = (ok: boolean, error?: Error) => { if (!finished && call) { finished = true; call.finish(ok, error); } };

  try {
    const translator = translatorFor(front, provider.protocol);
    const nativeBody = { ...translator.request(body, tctx), stream: true };
    mapper = translator.events(body, tctx);
    const droppedTotal = dropped.other_scope + dropped.expired;
    if (droppedTotal) res.setHeader("x-submock-reasoning-dropped", String(droppedTotal));
    call = await provider.open(nativeBody, { requestId, principal, model: route.model, signal: controller.signal });

    let terminal: JsonObject | undefined;
    const deliver = async (events: JsonObject[]) => {
      for (const e of events) {
        if (isErrorEvent(e)) throw new ProxyError(502, "upstream_stream_error", "Upstream reported an error during the stream.");
        acc.push(e);
        if (isTerminal(front, e)) { terminal = e; continue; }
        if (stream) {
          if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" });
          await write(res, encodeEvent(e), controller.signal);
        }
      }
    };
    for await (const native of call.events) {
      if (controller.signal.aborted) throw new ProxyError(cancelled ? 499 : 504, cancelled ? "request_cancelled" : "timeout", "Request did not complete.");
      await deliver(mapper.push(native));
    }
    await deliver(mapper.end());
    if (!terminal) throw new ProxyError(502, "incomplete_stream", "Upstream stream ended without a terminal event.");

    const failed = terminal.type === "response.failed";
    finish(!failed);
    if (stream) {
      if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" });
      await write(res, encodeEvent(terminal), controller.signal);
      res.end();
    } else {
      const result = acc.result();
      if (!result) throw new ProxyError(502, "incomplete_stream", "Upstream produced no result.");
      sendJson(res, failed ? 502 : 200, result);
      status = failed ? 502 : 200;
    }
    outcome = failed ? "error" : "success";
    if (failed) code = "response_failed";
  } catch (raw) {
    const error = raw instanceof ProxyError ? raw
      : new ProxyError(controller.signal.aborted ? (cancelled ? 499 : 504) : 502, controller.signal.aborted ? (cancelled ? "request_cancelled" : "timeout") : "upstream_error",
        "The upstream request failed.");
    finish(false, error);
    if (error.accountBlocked) deps.breaker.trip(provider.id, error.code);
    status = error.status; code = error.code;
    outcome = cancelled ? "cancelled" : "error";
    if (!res.destroyed) {
      if (!res.headersSent) sendJson(res, error.status, errorBody(front, error.status, error.code, error.message));
      else if (!controller.signal.aborted && mapper) {
        try {
          for (const e of mapper.fail(error.code, error.message)) res.write(encodeEvent(e));
          res.end();
        } catch { res.destroy(); }
      } else res.destroy();
    }
  } finally {
    clearTimeout(timer);
    res.off("close", onClose);
    call?.close();
    // Partial streams carry placeholder counters (e.g. message_start zeros); only a completed turn reports usage.
    const reasoningDropped = dropped.other_scope + dropped.expired ? { ...dropped } : undefined;
    logRequest({ ...log, status, outcome, ms: Date.now() - started, usage: outcome === "success" ? usageOf(front, acc.result()) : {}, code,
      ...(reasoningDropped ? { reasoningDropped } : {}) });
  }
}
