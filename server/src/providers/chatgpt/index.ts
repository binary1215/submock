/**
 * ChatGPT subscription provider: OpenAI Responses passthrough to the ChatGPT Codex backend,
 * ported from GPTMock (providers/chatgpt). Configuration (all optional):
 *   CHATGPT_HOME                 auth.json directory (default `${DATA_DIR}/chatgpt`)
 *   CHATGPT_BASE_URL             Codex backend (default https://chatgpt.com/backend-api/codex)
 *   CHATGPT_ISSUER               OAuth issuer (default https://auth.openai.com)
 *   CHATGPT_CLIENT_ID            OAuth client id (default: Codex CLI's)
 *   CHATGPT_REASONING_EFFORT     default effort (medium)
 *   CHATGPT_REASONING_SUMMARY    default summary (auto)
 *   CHATGPT_OUTPUT_TOKEN_POLICY  omit (default, drop max_output_tokens) | reject (400)
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isBlockSignal } from "../../breaker.js";
import type { Config } from "../../config.js";
import { sseEvents } from "../../sse.js";
import { ProxyError, type AuthStatus, type CallContext, type JsonObject, type Provider, type ProviderCall } from "../../types.js";
import { ChatGptAuth, loginRequired, type Credentials } from "./auth.js";
import { checkedImageResponse, MAX_RESPONSE_BYTES, nativeImagePayload } from "./images.js";
import { buildUpstreamRequest, loadPrompts, replayEvents, upstreamHeaders, type Prompts } from "./upstream.js";

export const BASE_URL_DEFAULT = "https://chatgpt.com/backend-api/codex";
const ERROR_BODY_LIMIT = 65536;
const PROMPT_DIR = new URL("../../../assets/chatgpt/", import.meta.url);

export interface ChatGptOptions {
  home: string;
  baseUrl?: string;
  issuer?: string;
  clientId?: string;
  reasoningEffort?: string;
  reasoningSummary?: string;
  outputTokenPolicy?: "omit" | "reject";
  prompts?: Prompts;
  now?: () => number;
}

/** Read up to `limit` bytes of a body; never throws. */
async function readLimited(res: Response, limit: number): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: "", truncated: false };
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      if (size + chunk.length > limit) { truncated = true; chunks.push(Buffer.from(chunk.subarray(0, limit - size))); break; }
      chunks.push(Buffer.from(chunk));
      size += chunk.length;
    }
  } catch { /* partial body is fine for classification */ }
  if (truncated) await res.body.cancel().catch(() => undefined);
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}

const IDENT = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Map a non-2xx upstream response to a ProxyError. The body is read only to classify it; its text
 * never reaches logs and only short identifier-like codes reach the client.
 */
export function classifyUpstreamError(status: number, text: string): ProxyError {
  const blocked = isBlockSignal(text);
  let err: JsonObject = {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") err = parsed.error && typeof parsed.error === "object" ? parsed.error : parsed;
  } catch { /* not JSON */ }
  const upstreamCode = [err.code, err.type].find(v => typeof v === "string" && IDENT.test(v)) as string | undefined;

  if (blocked) return new ProxyError(status, "account_blocked", "The ChatGPT account appears to be suspended or disabled.", true);
  if (status === 401) return loginRequired();
  if (status === 429) {
    const usage = /usage_limit/i.test(`${err.type ?? ""} ${err.code ?? ""}`) || /usage limit/i.test(text);
    const resets = Number(err.resets_in_seconds);
    const when = Number.isFinite(resets) && resets > 0 ? ` Resets in about ${Math.ceil(resets / 60)} minute(s).` : "";
    return usage
      ? new ProxyError(429, "usage_limit_reached", `ChatGPT subscription usage limit reached.${when}`)
      : new ProxyError(429, "rate_limited", `ChatGPT rate limit reached.${when}`);
  }
  if (status === 403) return new ProxyError(403, "upstream_forbidden", "The ChatGPT backend refused the request.");
  if (status >= 500) return new ProxyError(status, "upstream_error", `ChatGPT backend error (HTTP ${status}).`);
  return new ProxyError(status, upstreamCode ?? "upstream_rejected", `ChatGPT backend rejected the request (HTTP ${status}${upstreamCode ? `: ${upstreamCode}` : ""}).`);
}

export class ChatGptProvider implements Provider {
  readonly id = "chatgpt";
  readonly protocol = "responses" as const;
  readonly auth: ChatGptAuth;
  private readonly baseUrl: string;
  private readonly prompts: Prompts;

  constructor(readonly options: ChatGptOptions) {
    this.auth = new ChatGptAuth({ home: options.home, issuer: options.issuer, clientId: options.clientId, now: options.now });
    this.baseUrl = (options.baseUrl ?? BASE_URL_DEFAULT).replace(/\/+$/, "");
    this.prompts = options.prompts ?? loadPrompts(PROMPT_DIR);
  }

  async status(): Promise<AuthStatus> {
    return this.auth.status();
  }

  /**
   * POST with current credentials; on 401 before any byte is streamed, force one refresh and retry.
   * Returns a 2xx response or throws a classified ProxyError.
   */
  private async send(path: string, makeHeaders: (c: Credentials) => Record<string, string>, body: string, signal: AbortSignal): Promise<Response> {
    let creds = await this.auth.credentials();
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${this.baseUrl}${path}`, { method: "POST", headers: makeHeaders(creds), body, signal });
      } catch (error) {
        if (signal.aborted) throw error;
        throw new ProxyError(502, "upstream_unreachable", "The ChatGPT backend could not be reached.");
      }
      if (res.ok) return res;
      const { text } = await readLimited(res, ERROR_BODY_LIMIT);
      if (res.status === 401 && attempt === 0 && !isBlockSignal(text)) {
        creds = await this.auth.credentials(true, creds.accessToken);
        continue;
      }
      throw classifyUpstreamError(res.status, text);
    }
  }

  async open(body: JsonObject, ctx: CallContext): Promise<ProviderCall> {
    const built = buildUpstreamRequest({ ...body, model: ctx.model || body.model }, ctx.principal, {
      reasoningEffort: this.options.reasoningEffort ?? "medium",
      reasoningSummary: this.options.reasoningSummary ?? "auto",
      outputTokenPolicy: this.options.outputTokenPolicy ?? "omit",
      prompts: this.prompts,
    });
    if (built.omitted.length) {
      console.error(JSON.stringify({ level: "info", event: "chatgpt_output_token_limit_omitted", id: ctx.requestId, params: built.omitted }));
    }
    const local = new AbortController();
    const signal = AbortSignal.any([ctx.signal, local.signal]);
    const res = await this.send("/responses", c => upstreamHeaders(c.accessToken, c.accountId, built.sessionId), JSON.stringify(built.payload), signal);
    return {
      events: replayEvents(sseEvents(res.body)),
      finish: () => { /* stateless: nothing to commit */ },
      close: () => { if (!local.signal.aborted) local.abort(); },
    };
  }

  async images(body: JsonObject, ctx: CallContext): Promise<JsonObject> {
    const native = nativeImagePayload(body);
    const res = await this.send("/images/generations", c => ({
      Authorization: `Bearer ${c.accessToken}`,
      "chatgpt-account-id": c.accountId,
      "Content-Type": "application/json",
      Accept: "application/json",
      "x-codex-image-turn-id": randomUUID(),
    }), JSON.stringify(native), ctx.signal);
    const { text, truncated } = await readLimited(res, MAX_RESPONSE_BYTES);
    if (truncated) throw new ProxyError(502, "invalid_image_response", "Upstream image response exceeds the supported size");
    let decoded: unknown;
    try { decoded = JSON.parse(text); } catch { throw new ProxyError(502, "invalid_image_response", "Upstream returned invalid image JSON"); }
    return checkedImageResponse(decoded);
  }
}

const env = (name: string): string | undefined => {
  const v = process.env[name];
  return v === undefined || v.trim() === "" ? undefined : v.trim();
};

export function homeFromEnv(dataDir: string): string {
  return env("CHATGPT_HOME") ?? join(dataDir, "chatgpt");
}

export function create(config: Config): Provider {
  const policy = env("CHATGPT_OUTPUT_TOKEN_POLICY") ?? "omit";
  if (policy !== "omit" && policy !== "reject") throw new Error("CHATGPT_OUTPUT_TOKEN_POLICY must be 'omit' or 'reject'");
  return new ChatGptProvider({
    home: homeFromEnv(config.dataDir),
    baseUrl: env("CHATGPT_BASE_URL"),
    issuer: env("CHATGPT_ISSUER"),
    clientId: env("CHATGPT_CLIENT_ID"),
    reasoningEffort: env("CHATGPT_REASONING_EFFORT")?.toLowerCase(),
    reasoningSummary: env("CHATGPT_REASONING_SUMMARY")?.toLowerCase(),
    outputTokenPolicy: policy,
  });
}
