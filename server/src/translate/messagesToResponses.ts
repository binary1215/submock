/**
 * Anthropic Messages client -> OpenAI Responses provider (ChatGPT Codex backend, xAI Grok).
 *
 * Request: Messages body -> Responses body (stateless: store=false, encrypted reasoning included).
 * Events: Responses SSE -> Messages SSE. Reasoning items are sealed into the `signature` of the
 * thinking block so the next request can replay them; foreign or expired capsules are dropped.
 */
import { createHash } from "node:crypto";
import { ProxyError, type EventMapper, type JsonObject, type TranslateContext, type Translator } from "../types.js";
import { failureEvents, registerTranslator } from "./index.js";

const REASONING_KIND = "openai-reasoning";
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
// context_management (Anthropic context editing) has no Responses equivalent; it is dropped, not
// rejected, because Claude Code sends it on ordinary turns.
const REJECTED_FIELDS = ["container", "mcp_servers"];

const bad = (message: string, code = "invalid_request") => new ProxyError(400, code, message);
const aadOf = (ctx: TranslateContext) => ({ provider: ctx.provider, model: ctx.model, principal: ctx.principal });

function blocksOf(content: unknown): JsonObject[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (Array.isArray(content)) return content.filter(b => b && typeof b === "object");
  return [];
}

function imagePart(block: JsonObject): JsonObject {
  const src = block.source ?? {};
  if (src.type === "base64" && typeof src.data === "string") {
    return { type: "input_image", image_url: `data:${src.media_type ?? "image/png"};base64,${src.data}`, detail: "auto" };
  }
  if (src.type === "url" && typeof src.url === "string") return { type: "input_image", image_url: src.url, detail: "auto" };
  throw bad("Unsupported image source.", "unsupported_content");
}

function documentPart(block: JsonObject): JsonObject {
  const src = block.source ?? {};
  const filename = typeof block.title === "string" && block.title ? block.title : "document.pdf";
  if (src.type === "base64" && typeof src.data === "string") {
    return { type: "input_file", filename, file_data: `data:${src.media_type ?? "application/pdf"};base64,${src.data}` };
  }
  if (src.type === "url" && typeof src.url === "string") return { type: "input_file", file_url: src.url };
  if (src.type === "text" && typeof src.data === "string") return { type: "input_text", text: src.data };
  throw bad("Unsupported document source.", "unsupported_content");
}

function userPart(block: JsonObject): JsonObject | undefined {
  switch (block.type) {
    case "text": return { type: "input_text", text: String(block.text ?? "") };
    case "image": return imagePart(block);
    case "document": return documentPart(block);
    default: return undefined;
  }
}

function toolOutput(content: unknown): string | JsonObject[] {
  if (typeof content === "string") return content;
  const parts = blocksOf(content).map(userPart).filter((p): p is JsonObject => !!p);
  // Text-only results become one string (widest backend support); images keep structure.
  if (parts.every(p => p.type === "input_text")) return parts.map(p => p.text).join("\n");
  return parts;
}

function convertMessages(messages: JsonObject[], ctx: TranslateContext): JsonObject[] {
  const input: JsonObject[] = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") throw bad("Each message must be an object.");
    const role = msg.role;
    if (role !== "user" && role !== "assistant") throw bad(`Unsupported message role '${String(role).slice(0, 32)}'.`);
    let parts: JsonObject[] = [];
    const flush = () => {
      if (parts.length) input.push({ type: "message", role, content: parts });
      parts = [];
    };
    for (const block of blocksOf(msg.content)) {
      if (role === "user") {
        if (block.type === "tool_result") {
          flush();
          input.push({ type: "function_call_output", call_id: String(block.tool_use_id ?? ""), output: toolOutput(block.content) });
          continue;
        }
        const part = userPart(block);
        if (part) parts.push(part);
        continue;
      }
      // assistant
      if (block.type === "text") {
        parts.push({ type: "output_text", text: String(block.text ?? "") });
      } else if (block.type === "tool_use") {
        flush();
        input.push({ type: "function_call", call_id: String(block.id ?? ""), name: String(block.name ?? ""), arguments: JSON.stringify(block.input ?? {}) });
      } else if (block.type === "thinking") {
        const found = ctx.state.inspect(REASONING_KIND, block.signature, aadOf(ctx));
        // Not one of our capsules (e.g. a Claude signature from an earlier Claude turn): another provider's state.
        if (found.status === "foreign") continue;
        // A model/provider switch or an old conversation: the reasoning is not transferable, the visible
        // history is. Continue without it, but say so (header + log), never silently.
        if (found.status === "other_scope" || found.status === "expired") {
          ctx.report?.("reasoning_dropped", found.status);
          continue;
        }
        // Same model and provider but not authentic: corrupted, tampered, or another client key.
        if (found.status !== "ok") {
          throw new ProxyError(409, "invalid_reasoning_state",
            "A thinking block's reasoning state is corrupted or was issued to another client key. Remove it or start a new conversation.");
        }
        const item = found.value;
        if (typeof item.encrypted_content === "string") {
          flush();
          input.push({ type: "reasoning", id: item.id, summary: Array.isArray(item.summary) ? item.summary : [], encrypted_content: item.encrypted_content });
        }
        // Opened but without encrypted_content: the provider returned no replayable state for that turn.
      }
      // redacted_thinking, server tool blocks and others: dropped.
    }
    flush();
  }
  return input;
}

function convertTools(tools: unknown): JsonObject[] | undefined {
  if (tools === undefined || tools === null) return undefined;
  if (!Array.isArray(tools)) throw bad("tools must be an array.");
  // Anthropic server tools (web_search_*, bash_*, ...) cannot run on this backend. On ordinary
  // agent turns they are dropped so the client's own tools keep working; a request made only of
  // server tools is rejected rather than silently answered without the tool.
  const isServer = (t: JsonObject) => t?.type !== undefined && t.type !== "custom";
  const custom = tools.filter((t: JsonObject) => !isServer(t));
  if (!custom.length && tools.length) {
    throw bad(`Tool type '${String(tools[0]?.type).slice(0, 64)}' is not supported by this model.`, "unsupported_tool");
  }
  return custom.map((t: JsonObject) => {
    if (typeof t?.name !== "string" || !t.name) throw bad("Each tool needs a name.");
    const tool: JsonObject = { type: "function", name: t.name, parameters: t.input_schema ?? { type: "object", properties: {} }, strict: false };
    if (typeof t.description === "string") tool.description = t.description;
    return tool;
  });
}

function convertToolChoice(choice: JsonObject | undefined): string | JsonObject | undefined {
  switch (choice?.type) {
    case "auto": return "auto";
    case "any": return "required";
    case "none": return "none";
    case "tool": return { type: "function", name: String(choice.name ?? "") };
    default: return undefined;
  }
}

function effortFromBudget(budget: unknown): string | undefined {
  if (typeof budget !== "number") return undefined;
  return budget < 4096 ? "low" : budget < 16384 ? "medium" : budget < 32768 ? "high" : "xhigh";
}

export function translateRequest(body: JsonObject, ctx: TranslateContext): JsonObject {
  for (const f of REJECTED_FIELDS) {
    if (body[f] !== undefined && body[f] !== null) throw bad(`'${f}' is not supported by this model.`, "unsupported_parameter");
  }
  if (!Array.isArray(body.messages)) throw bad("messages must be an array.");

  const out: JsonObject = {
    model: ctx.model,
    input: convertMessages(body.messages, ctx),
    store: false,
    include: ["reasoning.encrypted_content"],
  };

  const system = typeof body.system === "string" ? body.system
    : blocksOf(body.system).filter(b => b.type === "text").map(b => String(b.text ?? "")).join("\n\n");
  if (system) out.instructions = system;

  const tools = convertTools(body.tools);
  if (tools) out.tools = tools;
  const choice = convertToolChoice(body.tool_choice);
  if (choice !== undefined) out.tool_choice = choice;
  if (body.tool_choice?.disable_parallel_tool_use === true) out.parallel_tool_calls = false;

  if (typeof body.max_tokens === "number") out.max_output_tokens = body.max_tokens;
  if (typeof body.temperature === "number") out.temperature = body.temperature;
  if (typeof body.top_p === "number") out.top_p = body.top_p;

  const userId = body.metadata?.user_id;
  if (typeof userId === "string" && userId) {
    out.prompt_cache_key = createHash("sha256").update(`${ctx.principal}\0${userId}`).digest("hex").slice(0, 32);
  }

  const thinking = body.thinking;
  if (thinking?.type === "disabled") {
    // Make "no reasoning" explicit where the backend has such a level; otherwise the provider's default
    // effort would apply silently. ChatGPT validates "none" per model and rejects it with a clear 400
    // where the model cannot disable reasoning. Grok and Gemini have no "none" level.
    if (ctx.provider === "chatgpt") out.reasoning = { effort: "none" };
  } else {
    const configured = body.output_config?.effort;
    const effort = EFFORTS.has(configured) ? configured
      : thinking?.type === "enabled" ? effortFromBudget(thinking.budget_tokens) : undefined;
    if (effort || thinking?.type === "enabled" || thinking?.type === "adaptive") {
      out.reasoning = effort ? { effort, summary: "auto" } : { summary: "auto" };
    }
  }
  return out;
}

interface OpenBlock {
  index: number;
  kind: "text" | "thinking" | "tool_use";
  sent: boolean;
  summaryIndex?: number;
  closed: boolean;
}

class Mapper implements EventMapper {
  private started = false;
  private done = false;
  private next = 0;
  private sawToolCall = false;
  private readonly blocks = new Map<number, OpenBlock>();
  private readonly byItemId = new Map<string, number>();

  constructor(private readonly body: JsonObject, private readonly ctx: TranslateContext) {}

  private start(response?: JsonObject): JsonObject[] {
    if (this.started) return [];
    this.started = true;
    const rid = typeof response?.id === "string" ? response.id.replace(/^resp_/, "") : "";
    return [{
      type: "message_start",
      message: {
        id: `msg_${rid || Date.now().toString(36)}`, type: "message", role: "assistant",
        model: typeof this.body.model === "string" ? this.body.model : this.ctx.model,
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 },
      },
    }];
  }

  private blockFor(e: JsonObject): OpenBlock | undefined {
    if (typeof e.output_index === "number" && this.blocks.has(e.output_index)) return this.blocks.get(e.output_index);
    const viaId = typeof e.item_id === "string" ? this.byItemId.get(e.item_id) : undefined;
    return viaId === undefined ? undefined : this.blocks.get(viaId);
  }

  private open(e: JsonObject, item: JsonObject): JsonObject[] {
    const key = typeof e.output_index === "number" ? e.output_index : -1 - this.blocks.size;
    if (this.blocks.has(key)) return [];
    let kind: OpenBlock["kind"];
    let content_block: JsonObject;
    if (item.type === "message") { kind = "text"; content_block = { type: "text", text: "" }; }
    else if (item.type === "reasoning") { kind = "thinking"; content_block = { type: "thinking", thinking: "" }; }
    else if (item.type === "function_call") {
      kind = "tool_use"; this.sawToolCall = true;
      content_block = { type: "tool_use", id: String(item.call_id ?? item.id ?? ""), name: String(item.name ?? ""), input: {} };
    } else return [];
    const block: OpenBlock = { index: this.next++, kind, sent: false, closed: false };
    this.blocks.set(key, block);
    if (typeof item.id === "string") this.byItemId.set(item.id, key);
    return [...this.start(), { type: "content_block_start", index: block.index, content_block }];
  }

  private delta(block: OpenBlock | undefined, kind: OpenBlock["kind"], delta: JsonObject): JsonObject[] {
    if (!block || block.closed || block.kind !== kind) return [];
    block.sent = true;
    return [{ type: "content_block_delta", index: block.index, delta }];
  }

  private stop(block: OpenBlock): JsonObject[] {
    if (block.closed) return [];
    block.closed = true;
    return [{ type: "content_block_stop", index: block.index }];
  }

  private finishItem(e: JsonObject): JsonObject[] {
    const item: JsonObject = e.item ?? {};
    let block = this.blockFor({ output_index: e.output_index, item_id: item.id });
    const out: JsonObject[] = [];
    if (!block) {
      out.push(...this.open(e, item));
      block = this.blockFor({ output_index: e.output_index, item_id: item.id });
      if (!block) return out;
    }
    if (block.closed) return out;
    if (block.kind === "text" && !block.sent) {
      const text = (Array.isArray(item.content) ? item.content : [])
        .map((c: JsonObject) => (c.type === "output_text" ? c.text : c.type === "refusal" ? c.refusal : "") ?? "").join("");
      if (text) out.push(...this.delta(block, "text", { type: "text_delta", text }));
    } else if (block.kind === "thinking") {
      const summary = Array.isArray(item.summary) ? item.summary : [];
      if (!block.sent) {
        const text = summary.map((s: JsonObject) => String(s?.text ?? "")).filter(Boolean).join("\n\n");
        if (text) out.push(...this.delta(block, "thinking", { type: "thinking_delta", thinking: text }));
      }
      const signature = this.ctx.state.seal(REASONING_KIND, { id: item.id, summary, encrypted_content: item.encrypted_content }, aadOf(this.ctx));
      out.push({ type: "content_block_delta", index: block.index, delta: { type: "signature_delta", signature } });
    } else if (block.kind === "tool_use" && !block.sent) {
      if (typeof item.arguments === "string" && item.arguments) {
        out.push(...this.delta(block, "tool_use", { type: "input_json_delta", partial_json: item.arguments }));
      }
    }
    out.push(...this.stop(block));
    return out;
  }

  private closeAll(): JsonObject[] {
    return [...this.blocks.values()].sort((a, b) => a.index - b.index).flatMap(b => this.stop(b));
  }

  private terminal(response: JsonObject, incomplete: boolean): JsonObject[] {
    this.done = true;
    const out = [...this.start(response), ...this.closeAll()];
    const reason = response?.incomplete_details?.reason;
    const stop_reason = this.sawToolCall ? "tool_use"
      : incomplete && reason === "max_output_tokens" ? "max_tokens"
      : incomplete && reason === "content_filter" ? "refusal"
      : "end_turn";
    const u = response?.usage ?? {};
    const usage: JsonObject = {};
    const cached = u.input_tokens_details?.cached_tokens;
    if (typeof u.input_tokens === "number") usage.input_tokens = Math.max(0, u.input_tokens - (typeof cached === "number" ? cached : 0));
    if (typeof cached === "number") usage.cache_read_input_tokens = cached;
    if (typeof u.output_tokens === "number") usage.output_tokens = u.output_tokens;
    out.push({ type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage });
    out.push({ type: "message_stop" });
    return out;
  }

  push(e: JsonObject): JsonObject[] {
    if (this.done) return [];
    switch (e?.type) {
      case "response.created":
        return this.start(e.response);
      case "response.output_item.added":
        return this.open(e, e.item ?? {});
      case "response.output_text.delta":
      case "response.refusal.delta":
        if (typeof e.delta !== "string" || !e.delta) return [];
        return this.delta(this.blockFor(e), "text", { type: "text_delta", text: e.delta });
      case "response.reasoning_summary_text.delta": {
        const block = this.blockFor(e);
        if (!block || typeof e.delta !== "string" || !e.delta) return [];
        let text = e.delta;
        const idx = typeof e.summary_index === "number" ? e.summary_index : 0;
        if (block.sent && block.summaryIndex !== undefined && idx !== block.summaryIndex) text = `\n\n${text}`;
        block.summaryIndex = idx;
        return this.delta(block, "thinking", { type: "thinking_delta", thinking: text });
      }
      case "response.function_call_arguments.delta":
        if (typeof e.delta !== "string" || !e.delta) return [];
        return this.delta(this.blockFor(e), "tool_use", { type: "input_json_delta", partial_json: e.delta });
      case "response.output_item.done":
        return this.finishItem(e);
      case "response.completed":
        return this.terminal(e.response ?? {}, false);
      case "response.incomplete":
        return this.terminal(e.response ?? {}, true);
      case "response.failed":
      case "error":
        this.done = true;
        return [{ type: "error", error: { type: "api_error", message: "The upstream provider reported an error." } }];
      default:
        return [];
    }
  }

  end(): JsonObject[] {
    if (this.done) return [];
    this.done = true;
    return this.closeAll();
  }

  fail(code: string, message: string): JsonObject[] {
    this.done = true;
    return failureEvents("messages", code, message);
  }
}

export const messagesToResponses: Translator = {
  from: "messages",
  to: "responses",
  request: translateRequest,
  events: (body, ctx) => new Mapper(body, ctx),
};

registerTranslator(messagesToResponses);
