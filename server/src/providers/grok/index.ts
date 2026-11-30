/**
 * Grok provider: SuperGrok / X Premium+ subscription through xAI OAuth (same approach as LiteLLM
 * v1.103.1 `use_xai_oauth`): a plain OAuth bearer token against api.x.ai, no client impersonation.
 *
 * Wire: LiteLLM v1.103.1 sends the OAuth bearer token to BOTH `{api_base}/responses`
 * (XAIResponsesAPIConfig) and `{api_base}/chat/completions` (XAIChatConfig), api_base
 * https://api.x.ai/v1, with no extra client headers. `responses` (default) mirrors the former,
 * including its request shaping (see toResponsesRequest). Not yet exercised against xAI from this
 * proxy; GROK_WIRE=chat switches to /chat/completions with translation (chat.ts) if needed.
 *
 * Environment (read when the provider is created):
 *   GROK_HOME          token directory (default `${DATA_DIR}/grok`), holds auth.json (0600)
 *   GROK_API_BASE      default https://api.x.ai/v1
 *   GROK_WIRE          `responses` (default) | `chat`
 *   GROK_AUTH_ISSUER   default https://auth.x.ai (loopback http only for tests)
 *   XAI_API_KEY        optional; when set it is used instead of OAuth
 *
 * Never logs tokens, prompts or raw upstream bodies.
 */
import { join } from "node:path";
import { isBlockSignal } from "../../breaker.js";
import type { Config } from "../../config.js";
import { sseEvents } from "../../sse.js";
import { ProxyError, type AuthStatus, type CallContext, type JsonObject, type Provider, type ProviderCall } from "../../types.js";
import { chatToResponses, toChatRequest } from "./chat.js";
import { DEFAULT_ISSUER, GrokAuth, USER_AGENT } from "./oauth.js";

export type GrokWire = "responses" | "chat";

export interface GrokSettings {
  home: string;
  apiBase: string;
  wire: GrokWire;
  issuer: string;
  apiKey?: string;
}

export function settingsFromEnv(config: Pick<Config, "dataDir">, env: NodeJS.ProcessEnv = process.env): GrokSettings {
  const wire = (env.GROK_WIRE || "responses").trim().toLowerCase();
  if (wire !== "responses" && wire !== "chat") throw new Error("GROK_WIRE must be 'responses' or 'chat'");
  const apiBase = (env.GROK_API_BASE || "https://api.x.ai/v1").replace(/\/+$/, "");
  const u = new URL(apiBase);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("GROK_API_BASE must be an http(s) URL");
  return {
    home: env.GROK_HOME || join(config.dataDir, "grok"),
    apiBase,
    wire,
    issuer: env.GROK_AUTH_ISSUER || DEFAULT_ISSUER,
    apiKey: env.XAI_API_KEY || undefined,
  };
}

const REDACT: RegExp[] = [/Bearer\s+[^\s"']+/gi, /eyJ[\w-]+\.[\w-]+\.[\w-]*/g, /\bxai-[\w-]{8,}/g];

/** Short, client-safe message and code from an upstream error body. The raw body is never returned. */
export function sanitizeError(status: number, text: string): { code: string; message: string } {
  let msg: unknown;
  let code: unknown;
  try {
    const j = JSON.parse(text);
    const e = j?.error;
    if (typeof e === "string") msg = e;
    else if (e && typeof e === "object") { msg = e.message; code = e.code ?? e.type; }
    if (msg === undefined && typeof j?.message === "string") msg = j.message;
    if (code === undefined) code = j?.code;
  } catch { /* non-JSON body: generic message */ }
  let message = typeof msg === "string" && msg.trim() ? msg : `Grok upstream returned HTTP ${status}.`;
  for (const re of REDACT) message = message.replace(re, "[redacted]");
  message = message.replace(/[\u0000-\u001f]+/g, " ").slice(0, 300);
  return { code: typeof code === "string" && /^[\w.-]{1,64}$/.test(code) ? code : `upstream_${status}`, message };
}

export async function upstreamError(res: Response): Promise<ProxyError> {
  let text = "";
  try { text = (await res.text()).slice(0, 65_536); } catch { /* ignore */ }
  const { code, message } = sanitizeError(res.status, text);
  // A 403 content refusal ("I'm sorry, I can't help with that request.") is an ordinary per-request
  // 403. Only an explicit ban/suspension text trips the provider breaker.
  const blocked = isBlockSignal(text);
  return new ProxyError(res.status, blocked ? "account_blocked" : code, message, blocked);
}

/** Fill an empty terminal `output` from `response.output_item.done` items (some backends elide it). */
export async function* fillTerminalOutput(events: AsyncIterable<JsonObject>): AsyncGenerator<JsonObject> {
  const items: JsonObject[] = [];
  for await (const e of events) {
    if (e.type === "response.output_item.done" && e.item) items[typeof e.output_index === "number" ? e.output_index : items.length] = e.item;
    else if ((e.type === "response.completed" || e.type === "response.incomplete") && e.response
      && (!Array.isArray(e.response.output) || !e.response.output.length) && items.length) {
      e.response.output = items.filter(Boolean);
    }
    yield e;
  }
}

/** Raise an account-block ProxyError if a streamed error/failure carries a ban signal. */
async function* guardBlocks(events: AsyncIterable<JsonObject>): AsyncGenerator<JsonObject> {
  for await (const e of events) {
    if ((e.type === "error" || e.type === "response.failed") && isBlockSignal(JSON.stringify(e))) {
      throw new ProxyError(403, "account_blocked", "Grok reported an account block.", true);
    }
    yield e;
  }
}

/**
 * Shape a Responses body for xAI the way LiteLLM's XAIResponsesAPIConfig does: drop `metadata`
 * (unsupported), strip `search_context_size` from web_search tools and lift flat domain filters
 * into `filters`, and drop `container` from code_interpreter tools.
 */
export function toResponsesRequest(body: JsonObject, model: string): JsonObject {
  const out: JsonObject = { ...body, model, stream: true, store: false };
  delete out.metadata;
  // `include` (e.g. reasoning.encrypted_content) is forwarded only as the client sent it.
  if (Array.isArray(out.include) && !out.include.length) delete out.include;
  if (Array.isArray(out.tools)) {
    out.tools = out.tools.map((tool: JsonObject) => {
      if (tool?.type === "web_search" || tool?.type === "web_search_preview") {
        const { search_context_size: _size, allowed_domains, excluded_domains, user_location: _loc, ...rest } = tool;
        const shaped: JsonObject = { ...rest, type: "web_search" };
        if ((allowed_domains || excluded_domains) && !shaped.filters) {
          shaped.filters = { ...(allowed_domains ? { allowed_domains } : {}), ...(excluded_domains ? { excluded_domains } : {}) };
        }
        return shaped;
      }
      if (tool?.type === "code_interpreter") {
        const { container: _container, ...rest } = tool;
        return rest;
      }
      return tool;
    });
  }
  return out;
}

export class GrokProvider implements Provider {
  readonly id = "grok";
  readonly protocol = "responses" as const;
  readonly auth?: GrokAuth;

  constructor(readonly settings: GrokSettings) {
    if (!settings.apiKey) this.auth = new GrokAuth({ home: settings.home, issuer: settings.issuer });
  }

  async status(): Promise<AuthStatus> {
    if (this.settings.apiKey) return { state: "ready", detail: "Using XAI_API_KEY." };
    return this.auth!.status();
  }

  private token(rejected?: string): Promise<string> {
    return this.settings.apiKey ? Promise.resolve(this.settings.apiKey) : this.auth!.getToken(rejected);
  }

  private async post(path: string, payload: string, token: string, signal: AbortSignal): Promise<Response> {
    try {
      return await fetch(this.settings.apiBase + path, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "text/event-stream", "user-agent": USER_AGENT },
        body: payload,
        redirect: "error",
        signal,
      });
    } catch (e) {
      if (signal.aborted) throw e;
      throw new ProxyError(502, "upstream_unreachable", "Could not reach the Grok API.");
    }
  }

  async open(body: JsonObject, ctx: CallContext): Promise<ProviderCall> {
    const local = new AbortController();
    const signal = AbortSignal.any([ctx.signal, local.signal]);
    const chat = this.settings.wire === "chat";
    const payload = JSON.stringify(chat ? toChatRequest(body, ctx.model) : toResponsesRequest(body, ctx.model));
    const path = chat ? "/chat/completions" : "/responses";

    let token = await this.token();
    let res = await this.post(path, payload, token, signal);
    if (res.status === 401 && this.auth) {
      // Before streaming: refresh once and retry once.
      await res.body?.cancel().catch(() => undefined);
      token = await this.token(token);
      res = await this.post(path, payload, token, signal);
    }
    if (!res.ok) throw await upstreamError(res);

    const raw = sseEvents(res.body);
    const events = guardBlocks(chat ? chatToResponses(raw, ctx.model) : fillTerminalOutput(raw));
    let closed = false;
    return {
      events,
      finish: () => { /* stateless: nothing to commit */ },
      close: () => {
        if (closed) return;
        closed = true;
        local.abort();
      },
    };
  }
}

export function create(config: Config): Provider {
  return new GrokProvider(settingsFromEnv(config));
}
