/**
 * agy stream-json -> OpenAI Responses SSE events.
 *
 * Every assumption about agy's output format lives in this module (field names, status values,
 * how broker MCP tool steps are named, error texts) so the real-binary spike can adjust one place.
 * Unknown events and fields are ignored.
 *
 * Each line is `{"event":X, X:{...payload}}` (https://antigravity.google/docs/cli/headless/, and a
 * signed-out agy 1.6.3 run). Fields on the outer object are still accepted as a fallback.
 */
import { randomBytes } from "node:crypto";
import { isBlockSignal } from "../../breaker.js";
import { ProxyError, type JsonObject } from "../../types.js";

/** Name of the MCP server entry in the workspace mcp_config.json (and of the allow rule). */
export const BROKER_SERVER_NAME = "broker";

export interface AgyUsage {
  input?: number;
  output?: number;
  thinking?: number;
  cacheRead?: number;
}

export type AgyEvent =
  | { kind: "init"; conversationId?: string }
  | { kind: "text"; delta: string }
  | { kind: "message_done" }
  | { kind: "tool_step"; name: string; builtin: boolean; done: boolean }
  | { kind: "subagent" }
  | { kind: "result"; status: string; conversationId?: string; response?: string; error?: string; usage?: AgyUsage; denied: number }
  | { kind: "ignored" }
  /** Non-JSON output: kept (bounded, in memory) only to classify a failure; never logged. */
  | { kind: "noise"; text: string };

const str = (...values: unknown[]): string | undefined => values.find((v): v is string => typeof v === "string" && v.length > 0);
const count = (...values: unknown[]): number | undefined =>
  values.find((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);

function usageOf(u: unknown): AgyUsage | undefined {
  if (!u || typeof u !== "object") return undefined;
  const o = u as JsonObject;
  const usage: AgyUsage = {
    input: count(o.input_tokens, o.inputTokens, o.prompt_tokens),
    output: count(o.output_tokens, o.outputTokens, o.candidates_tokens),
    thinking: count(o.thinking_tokens, o.thinkingTokens, o.reasoning_tokens),
    cacheRead: count(o.cache_read_tokens, o.cacheReadTokens, o.cached_tokens),
  };
  return Object.values(usage).some(v => v !== undefined) ? usage : undefined;
}

/** True when a tool step is the proxy's broker (client tool relay) rather than an agy built-in tool. */
export function isBrokerTool(name: string, info?: JsonObject): boolean {
  const n = name.toLowerCase();
  if (n.startsWith(`mcp_${BROKER_SERVER_NAME}_`) || n.startsWith(`${BROKER_SERVER_NAME}/`) || n.startsWith(`${BROKER_SERVER_NAME}.`)
    || n.startsWith(`mcp(${BROKER_SERVER_NAME}/`)) return true;
  if (n === "call_mcp_tool") {
    const p = info?.parameters ?? {};
    return [p.server, p.server_name, p.serverName].some(v => v === BROKER_SERVER_NAME);
  }
  return false;
}

/** One stdin line of `agy --input-format stream-json` (one user turn, text only). */
export const userTurnLine = (text: string): string => JSON.stringify({ event: "user", message: { content: text } }) + "\n";

/** Parse one stdout line of `agy --output-format stream-json`. */
export function parseAgyLine(line: string): AgyEvent {
  const trimmed = line.trim();
  if (!trimmed) return { kind: "ignored" };
  let e: JsonObject;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "noise", text: trimmed };
    e = parsed;
  } catch { return { kind: "noise", text: trimmed }; }
  const type = str(e.event, e.type);
  const payload = type ? e[type] : undefined;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) e = { ...e, ...payload };
  if (type === "init") return { kind: "init", conversationId: str(e.conversation_id, e.conversationId, e.session_id) };
  if (type === "step_update") {
    const step = str(e.step_type, e.stepType) ?? "";
    if (step === "subagent" || e.subagent_info || e.subagentInfo) return { kind: "subagent" };
    const state = (str(e.state) ?? "").toUpperCase();
    if (step === "agent_response") {
      const delta = str(e.text_delta, e.textDelta, e.delta);
      if (delta) return { kind: "text", delta };
      return state === "DONE" ? { kind: "message_done" } : { kind: "ignored" };
    }
    if (step === "tool") {
      const info = (e.tool_info ?? e.toolInfo ?? {}) as JsonObject;
      const name = str(e.tool_name, e.toolName, info.name) ?? "unknown";
      return { kind: "tool_step", name: name.slice(0, 128), builtin: !isBrokerTool(name, info), done: state === "DONE" };
    }
    return { kind: "ignored" };
  }
  if (type === "result") {
    const denied = Array.isArray(e.denied_actions) ? e.denied_actions.length : Array.isArray(e.deniedActions) ? e.deniedActions.length : 0;
    const err = e.error;
    // Only classified, never surfaced: keep the whole value so a bare code (e.g. 429) is not lost.
    const error = typeof err === "string" ? err : err === undefined || err === null ? undefined : JSON.stringify(err);
    return {
      kind: "result",
      // Fail closed: a result without a status is not a success.
      status: (str(e.status) ?? "ERROR").toUpperCase(),
      conversationId: str(e.conversation_id, e.conversationId, e.session_id),
      response: typeof e.response === "string" ? e.response : undefined,
      error,
      usage: usageOf(e.usage),
      denied,
    };
  }
  return { kind: "ignored" };
}

export type FailureKind = "blocked" | "rate_limited" | "login" | "failed";

const RATE_LIMIT = [/\b429\b/, /RESOURCE_EXHAUSTED/i, /rate[ _-]?limit/i, /quota (exceeded|exhausted)/i, /too many requests/i];
const LOGIN = [/authentication (required|failed|timed out)/i, /not (logged|signed) in/i, /(please|must) (log|sign) ?in/i, /login required/i,
  /\bUNAUTHENTICATED\b/, /run [`'"]?agy[`'"]? to (log|sign) ?in/i];

/** Classify failure text (agy error field, stderr, non-JSON stdout). The text itself is never surfaced. */
export function classifyFailure(text: string): FailureKind {
  if (isBlockSignal(text)) return "blocked";
  if (RATE_LIMIT.some(re => re.test(text))) return "rate_limited";
  if (LOGIN.some(re => re.test(text))) return "login";
  return "failed";
}

/** Sanitized client-facing error for a failure kind. */
export function failureError(kind: FailureKind, cooldownSeconds?: number): ProxyError {
  switch (kind) {
    case "blocked": return new ProxyError(403, "account_blocked", "The Google account appears to be suspended (Antigravity reported a terms-of-service block).", true);
    case "rate_limited": return new ProxyError(429, "gemini_rate_limited",
      `Antigravity rate limit reached; the gemini provider is paused${cooldownSeconds ? ` for ${cooldownSeconds} seconds` : ""}.`);
    case "login": return new ProxyError(503, "gemini_login_required", "agy is not logged in. Run `agy` once interactively on the proxy host to sign in.");
    case "failed": return new ProxyError(502, "gemini_cli_failed", "The agy CLI failed to complete the turn.");
  }
}

/** Results that end a turn without an answer but are not failures. Any other non-SUCCESS status is one. */
const INCOMPLETE = new Set(["CANCELED", "INTERRUPTED", "WAITING", "RUNNING"]);

export interface FunctionCallSpec { callId: string; name: string; arguments: string }

const newId = (prefix: string) => `${prefix}_${randomBytes(12).toString("hex")}`;

/**
 * Builds the Responses events of one client turn. `response.created` is emitted lazily with the
 * first content (or terminal) event, so failures before any output keep a proper HTTP status.
 */
export class TurnMapper {
  readonly responseId = newId("resp");
  readonly output: JsonObject[] = [];
  private started = false;
  private message?: { id: string; index: number; text: string };
  sawText = false;
  ended = false;

  constructor(private readonly model: string, private readonly createdAt = Math.floor(Date.now() / 1000)) {}

  private response(status: string, extra: JsonObject = {}): JsonObject {
    return { id: this.responseId, object: "response", created_at: this.createdAt, status, model: this.model, output: [], ...extra };
  }

  private start(): JsonObject[] {
    if (this.started) return [];
    this.started = true;
    return [{ type: "response.created", response: this.response("in_progress") }];
  }

  text(delta: string): JsonObject[] {
    if (this.ended || !delta) return [];
    const out = this.start();
    this.sawText = true;
    if (!this.message) {
      this.message = { id: newId("msg"), index: this.output.length, text: "" };
      this.output.push({ id: this.message.id, type: "message", role: "assistant", status: "in_progress", content: [] });
      const { id, index } = this.message;
      out.push(
        { type: "response.output_item.added", output_index: index, item: { id, type: "message", role: "assistant", status: "in_progress", content: [] } },
        { type: "response.content_part.added", item_id: id, output_index: index, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
      );
    }
    this.message.text += delta;
    out.push({ type: "response.output_text.delta", item_id: this.message.id, output_index: this.message.index, content_index: 0, delta });
    return out;
  }

  endMessage(): JsonObject[] {
    const m = this.message;
    if (!m) return [];
    this.message = undefined;
    const part = { type: "output_text", text: m.text, annotations: [] };
    const item = { id: m.id, type: "message", role: "assistant", status: "completed", content: [part] };
    this.output[m.index] = item;
    return [
      { type: "response.output_text.done", item_id: m.id, output_index: m.index, content_index: 0, text: m.text },
      { type: "response.content_part.done", item_id: m.id, output_index: m.index, content_index: 0, part },
      { type: "response.output_item.done", output_index: m.index, item },
    ];
  }

  /** Relay broker calls as function_call items and end the turn (the agy run stays paused). */
  functionCalls(calls: FunctionCallSpec[]): JsonObject[] {
    if (this.ended) return [];
    const out = [...this.start(), ...this.endMessage()];
    for (const call of calls) {
      const index = this.output.length;
      const id = newId("fc");
      const item = { id, type: "function_call", status: "completed", call_id: call.callId, name: call.name, arguments: call.arguments };
      this.output.push(item);
      out.push(
        { type: "response.output_item.added", output_index: index, item: { ...item, status: "in_progress", arguments: "" } },
        { type: "response.function_call_arguments.delta", item_id: id, output_index: index, delta: call.arguments },
        { type: "response.function_call_arguments.done", item_id: id, output_index: index, arguments: call.arguments },
        { type: "response.output_item.done", output_index: index, item },
      );
    }
    this.ended = true;
    out.push({ type: "response.completed", response: this.response("completed", { output: [...this.output] }) });
    return out;
  }

  /**
   * Terminal events for an agy `result`. ERROR, INVALID and unknown statuses throw a classified ProxyError;
   * the caller handles cooldown for `rate_limited`.
   */
  result(r: Extract<AgyEvent, { kind: "result" }>): JsonObject[] {
    if (this.ended) return [];
    if (r.status !== "SUCCESS" && !INCOMPLETE.has(r.status)) {
      const kind = classifyFailure(r.error ?? "");
      throw Object.assign(failureError(kind), { failureKind: kind });
    }
    const out = [...this.start()];
    if (!this.sawText && r.response) out.push(...this.text(r.response));
    out.push(...this.endMessage());
    this.ended = true;
    const usage = responsesUsage(r.usage);
    const extra: JsonObject = { output: [...this.output], ...(usage ? { usage } : {}) };
    if (r.status === "SUCCESS") return [...out, { type: "response.completed", response: this.response("completed", extra) }];
    const reason = r.status === "CANCELED" || r.status === "INTERRUPTED" ? "interrupted" : r.status.toLowerCase().slice(0, 32);
    return [...out, { type: "response.incomplete", response: this.response("incomplete", { ...extra, incomplete_details: { reason } }) }];
  }
}

/** agy usage -> Responses usage. Unknown counters are omitted, never reported as 0. */
export function responsesUsage(u: AgyUsage | undefined): JsonObject | undefined {
  if (!u) return undefined;
  const usage: JsonObject = {};
  if (u.input !== undefined) usage.input_tokens = u.input;
  if (u.output !== undefined) usage.output_tokens = u.output;
  if (u.input !== undefined && u.output !== undefined) usage.total_tokens = u.input + u.output;
  if (u.cacheRead !== undefined) usage.input_tokens_details = { cached_tokens: u.cacheRead };
  if (u.thinking !== undefined) usage.output_tokens_details = { reasoning_tokens: u.thinking };
  return Object.keys(usage).length ? usage : undefined;
}
