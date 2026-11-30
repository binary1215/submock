/**
 * GROK_WIRE=chat fallback: Responses request -> /v1/chat/completions, chat SSE chunks -> Responses
 * events. Used if api.x.ai refuses subscription OAuth tokens on /v1/responses (UNVERIFIED; LiteLLM's
 * verified `use_xai_oauth` path used chat completions).
 *
 * Mapping: text -> message item, `reasoning_content` -> reasoning item with a summary_text part,
 * `tool_calls` -> function_call items, usage -> Responses usage. Reasoning cannot be replayed on this
 * wire, so incoming `reasoning` items are dropped.
 */
import { randomUUID } from "node:crypto";
import { isBlockSignal } from "../../breaker.js";
import { ProxyError, type JsonObject } from "../../types.js";

const newId = (prefix: string): string => `${prefix}_${randomUUID().replace(/-/g, "")}`;
const TEXT_PARTS = new Set(["input_text", "output_text", "text", "summary_text", "refusal"]);

function partText(p: JsonObject): string {
  return typeof p?.text === "string" ? p.text : typeof p?.refusal === "string" ? p.refusal : "";
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter(p => TEXT_PARTS.has(p?.type)).map(partText).join("");
  return "";
}

function contentToChat(content: unknown, role: string): string | JsonObject[] {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  if (role !== "user") return textOf(content);
  const parts: JsonObject[] = [];
  let hasImage = false;
  for (const p of content) {
    if (TEXT_PARTS.has(p?.type)) parts.push({ type: "text", text: partText(p) });
    else if (p?.type === "input_image") {
      const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url;
      if (typeof url !== "string") throw new ProxyError(400, "unsupported_content", "Only URL or data-URL images are supported on the Grok chat wire.");
      parts.push({ type: "image_url", image_url: p.detail ? { url, detail: p.detail } : { url } });
      hasImage = true;
    } else throw new ProxyError(400, "unsupported_content", `Content part '${String(p?.type).slice(0, 64)}' is not supported on the Grok chat wire.`);
  }
  return hasImage ? parts : parts.map(p => p.text).join("");
}

/** Translate a Responses request body to a streaming chat.completions body. */
export function toChatRequest(body: JsonObject, model: string): JsonObject {
  const messages: JsonObject[] = [];
  if (typeof body.instructions === "string" && body.instructions) messages.push({ role: "system", content: body.instructions });
  const input: JsonObject[] = typeof body.input === "string" ? [{ type: "message", role: "user", content: body.input }]
    : Array.isArray(body.input) ? body.input : [];

  for (const item of input) {
    const type = item?.type ?? (item?.role ? "message" : undefined);
    if (type === "message") {
      const role = item.role === "developer" ? "system" : item.role;
      if (role !== "system" && role !== "user" && role !== "assistant") throw new ProxyError(400, "unsupported_input_item", "Unsupported message role.");
      messages.push({ role, content: contentToChat(item.content, role) });
    } else if (type === "function_call") {
      const call = {
        id: item.call_id, type: "function",
        function: { name: item.name, arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}) },
      };
      const last = messages[messages.length - 1];
      if (last?.role === "assistant") {
        (last.tool_calls ??= []).push(call);
        if (last.content === "") last.content = null;
      } else messages.push({ role: "assistant", content: null, tool_calls: [call] });
    } else if (type === "function_call_output") {
      const output = typeof item.output === "string" ? item.output : textOf(item.output) || JSON.stringify(item.output ?? "");
      messages.push({ role: "tool", tool_call_id: item.call_id, content: output });
    } else if (type === "reasoning" || type === "item_reference") {
      continue; // not replayable on chat completions
    } else {
      throw new ProxyError(400, "unsupported_input_item", `Input item type '${String(type).slice(0, 64)}' is not supported on the Grok chat wire.`);
    }
  }

  const out: JsonObject = { model, messages, stream: true, stream_options: { include_usage: true } };
  if (Array.isArray(body.tools)) {
    // Only function tools exist on chat completions; hosted/custom tools are dropped.
    const tools = body.tools.filter((t: JsonObject) => t?.type === "function").map((t: JsonObject) => ({
      type: "function",
      function: { name: t.name, ...(t.description ? { description: t.description } : {}), parameters: t.parameters ?? { type: "object", properties: {} }, ...(t.strict !== undefined ? { strict: t.strict } : {}) },
    }));
    if (tools.length) out.tools = tools;
  }
  if (out.tools && body.tool_choice !== undefined) {
    const tc = body.tool_choice;
    out.tool_choice = typeof tc === "string" ? tc : tc?.type === "function" ? { type: "function", function: { name: tc.name } } : "auto";
  }
  if (out.tools && typeof body.parallel_tool_calls === "boolean") out.parallel_tool_calls = body.parallel_tool_calls;
  if (typeof body.max_output_tokens === "number") out.max_completion_tokens = body.max_output_tokens;
  if (typeof body.temperature === "number") out.temperature = body.temperature;
  if (typeof body.top_p === "number") out.top_p = body.top_p;
  if (typeof body.reasoning?.effort === "string") out.reasoning_effort = body.reasoning.effort;
  const fmt = body.text?.format;
  if (fmt?.type === "json_schema") out.response_format = { type: "json_schema", json_schema: { name: fmt.name ?? "response", schema: fmt.schema, ...(fmt.strict !== undefined ? { strict: fmt.strict } : {}) } };
  else if (fmt?.type === "json_object") out.response_format = { type: "json_object" };
  return out;
}

function mapUsage(u: JsonObject | undefined): JsonObject | undefined {
  if (!u || typeof u !== "object") return undefined;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const out: JsonObject = {};
  if (n(u.prompt_tokens) !== undefined) out.input_tokens = u.prompt_tokens;
  if (n(u.completion_tokens) !== undefined) out.output_tokens = u.completion_tokens;
  if (n(u.total_tokens) !== undefined) out.total_tokens = u.total_tokens;
  const cached = n(u.prompt_tokens_details?.cached_tokens);
  if (cached !== undefined) out.input_tokens_details = { cached_tokens: cached };
  const reasoning = n(u.completion_tokens_details?.reasoning_tokens);
  if (reasoning !== undefined) out.output_tokens_details = { reasoning_tokens: reasoning };
  return out;
}

interface OpenItem { kind: "reasoning" | "message" | "function_call"; idx: number; id: string; text: string; callId?: string; name?: string }

/** Convert chat.completions stream chunks into a Responses event stream ending in a terminal event. */
export async function* chatToResponses(chunks: AsyncIterable<JsonObject>, model: string): AsyncGenerator<JsonObject> {
  let seq = 0;
  const ev = (e: JsonObject): JsonObject => ({ ...e, sequence_number: seq++ });
  const respId = newId("resp");
  const created = Math.floor(Date.now() / 1000);
  const base = (): JsonObject => ({ id: respId, object: "response", created_at: created, model, status: "in_progress", output: [] });
  const output: JsonObject[] = [];
  let opened = 0;
  let text: OpenItem | undefined; // the open reasoning or message item
  const tools = new Map<number, OpenItem>();
  let finishReason: string | undefined;
  let usage: JsonObject | undefined;

  yield ev({ type: "response.created", response: base() });
  yield ev({ type: "response.in_progress", response: base() });

  const closeText = (): JsonObject[] => {
    const t = text;
    if (!t) return [];
    text = undefined;
    if (t.kind === "reasoning") {
      const part = { type: "summary_text", text: t.text };
      const item = { id: t.id, type: "reasoning", summary: [part] };
      output[t.idx] = item;
      return [
        ev({ type: "response.reasoning_summary_text.done", item_id: t.id, output_index: t.idx, summary_index: 0, text: t.text }),
        ev({ type: "response.reasoning_summary_part.done", item_id: t.id, output_index: t.idx, summary_index: 0, part }),
        ev({ type: "response.output_item.done", output_index: t.idx, item }),
      ];
    }
    const part = { type: "output_text", text: t.text, annotations: [] };
    const item = { id: t.id, type: "message", role: "assistant", status: "completed", content: [part] };
    output[t.idx] = item;
    return [
      ev({ type: "response.output_text.done", item_id: t.id, output_index: t.idx, content_index: 0, text: t.text }),
      ev({ type: "response.content_part.done", item_id: t.id, output_index: t.idx, content_index: 0, part }),
      ev({ type: "response.output_item.done", output_index: t.idx, item }),
    ];
  };
  const closeTools = (): JsonObject[] => {
    const out: JsonObject[] = [];
    for (const t of [...tools.values()].sort((a, b) => a.idx - b.idx)) {
      const item = { id: t.id, type: "function_call", status: "completed", call_id: t.callId, name: t.name, arguments: t.text };
      output[t.idx] = item;
      out.push(ev({ type: "response.function_call_arguments.done", item_id: t.id, output_index: t.idx, arguments: t.text }));
      out.push(ev({ type: "response.output_item.done", output_index: t.idx, item }));
    }
    tools.clear();
    return out;
  };
  const openText = (kind: "reasoning" | "message"): JsonObject[] => {
    const out = [...closeText(), ...closeTools()];
    const t: OpenItem = { kind, idx: opened++, id: newId(kind === "reasoning" ? "rs" : "msg"), text: "" };
    text = t;
    if (kind === "reasoning") {
      out.push(ev({ type: "response.output_item.added", output_index: t.idx, item: { id: t.id, type: "reasoning", summary: [] } }));
      out.push(ev({ type: "response.reasoning_summary_part.added", item_id: t.id, output_index: t.idx, summary_index: 0, part: { type: "summary_text", text: "" } }));
    } else {
      out.push(ev({ type: "response.output_item.added", output_index: t.idx, item: { id: t.id, type: "message", role: "assistant", status: "in_progress", content: [] } }));
      out.push(ev({ type: "response.content_part.added", item_id: t.id, output_index: t.idx, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }));
    }
    return out;
  };

  for await (const chunk of chunks) {
    if (chunk.error) {
      const blocked = isBlockSignal(JSON.stringify(chunk.error));
      throw new ProxyError(blocked ? 403 : 502, blocked ? "account_blocked" : "upstream_stream_error", "Grok reported an error during the stream.", blocked);
    }
    if (chunk.usage) usage = chunk.usage;
    const choice = Array.isArray(chunk.choices) ? chunk.choices.find((c: JsonObject) => (c?.index ?? 0) === 0) : undefined;
    if (!choice) continue;
    const d: JsonObject = choice.delta ?? {};
    const reasoning = typeof d.reasoning_content === "string" ? d.reasoning_content : undefined;
    if (reasoning) {
      if (text?.kind !== "reasoning") yield* openText("reasoning");
      text!.text += reasoning;
      yield ev({ type: "response.reasoning_summary_text.delta", item_id: text!.id, output_index: text!.idx, summary_index: 0, delta: reasoning });
    }
    if (typeof d.content === "string" && d.content) {
      if (text?.kind !== "message") yield* openText("message");
      text!.text += d.content;
      yield ev({ type: "response.output_text.delta", item_id: text!.id, output_index: text!.idx, content_index: 0, delta: d.content });
    }
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        const key = typeof tc?.index === "number" ? tc.index : 0;
        let t = tools.get(key);
        if (!t) {
          yield* closeText();
          t = { kind: "function_call", idx: opened++, id: newId("fc"), text: "", callId: tc?.id ?? newId("call"), name: tc?.function?.name ?? "" };
          tools.set(key, t);
          yield ev({ type: "response.output_item.added", output_index: t.idx, item: { id: t.id, type: "function_call", status: "in_progress", call_id: t.callId, name: t.name, arguments: "" } });
        } else if (!t.name && typeof tc?.function?.name === "string") t.name = tc.function.name;
        const args = tc?.function?.arguments;
        if (typeof args === "string" && args) {
          t.text += args;
          yield ev({ type: "response.function_call_arguments.delta", item_id: t.id, output_index: t.idx, delta: args });
        }
      }
    }
    if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;
  }

  if (!finishReason) throw new ProxyError(502, "incomplete_stream", "Grok stream ended before a finish reason.");
  yield* closeText();
  yield* closeTools();

  const incomplete = finishReason === "length" ? "max_output_tokens" : finishReason === "content_filter" ? "content_filter" : undefined;
  const response: JsonObject = { ...base(), status: incomplete ? "incomplete" : "completed", output: output.filter(Boolean) };
  if (incomplete) response.incomplete_details = { reason: incomplete };
  const u = mapUsage(usage);
  if (u) response.usage = u;
  yield ev({ type: incomplete ? "response.incomplete" : "response.completed", response });
}
