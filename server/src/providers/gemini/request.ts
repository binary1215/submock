/**
 * Responses request parsing for the Gemini (agy) provider: validation, canonical conversation
 * items (used for history hashing and transcript rendering) and the text of one agy user turn.
 *
 * agy's stream-json input is text only and has no system-prompt flag, so instructions and
 * developer/system messages are rendered into the user turn text.
 */
import { createHash } from "node:crypto";
import { ProxyError, type JsonObject } from "../../types.js";

export const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Accepted but ignored: they have no agy equivalent. Logged by name only. */
const IGNORED = ["store", "include", "prompt_cache_key", "max_output_tokens", "temperature", "top_p", "parallel_tool_calls",
  "text", "truncation", "metadata", "user", "service_tier", "safety_identifier", "top_logprobs", "stream_options", "prompt"];

/** One conversation item in canonical form (ids, statuses and annotations dropped). */
export type Item =
  | { kind: "message"; role: "user" | "assistant" | "system" | "developer"; text: string }
  | { kind: "call"; callId: string; name: string; arguments: string }
  | { kind: "output"; callId: string; output: string }
  | { kind: "other"; type: string; json: string };

export interface ToolDef { name: string; description: string; inputSchema: JsonObject }

export interface ParsedRequest {
  model: string;
  effort?: string;
  instructions: string;
  items: Item[];
  tools: ToolDef[];
  /** Ignored request parameters (names only). */
  omitted: string[];
  toolsDropped: number;
}

const bad = (message: string, code = "invalid_request") => new ProxyError(400, code, message);

/** Deterministic JSON with sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as JsonObject;
    return `{${Object.keys(obj).sort().filter(k => obj[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export const sha256 = (value: unknown): string => createHash("sha256").update(canonicalJson(value)).digest("hex");

/** Function-call arguments compare by JSON value, not by spelling. */
export function canonicalArguments(args: unknown): string {
  if (typeof args !== "string") return canonicalJson(args ?? {});
  try { return canonicalJson(JSON.parse(args)); } catch { return args; }
}

function partText(part: unknown): string {
  if (typeof part === "string") return part;
  if (!part || typeof part !== "object") throw bad("Content parts must be objects.");
  const p = part as JsonObject;
  switch (p.type) {
    case "input_text": case "output_text": case "text": case "summary_text":
      return typeof p.text === "string" ? p.text : "";
    case "refusal":
      return typeof p.refusal === "string" ? p.refusal : "";
    case "input_image": case "input_file": case "input_audio": case "image": case "file":
      throw bad("This model accepts text input only (agy stream-json input is text-only).", "unsupported_content");
    default:
      throw bad(`Unsupported content part type '${String(p.type).slice(0, 32)}'.`, "unsupported_content");
  }
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content === undefined || content === null) return "";
  if (!Array.isArray(content)) throw bad("Message content must be a string or an array.");
  return content.map(partText).join("");
}

function toolOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) return output.map(partText).join("\n");
  if (output === undefined || output === null) return "";
  return canonicalJson(output);
}

/** Canonicalize one Responses input (or output) item. Returns undefined for items that carry no conversation content. */
export function canonicalItem(raw: unknown): Item | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("Each input item must be an object.");
  const item = raw as JsonObject;
  const type = item.type ?? (item.role !== undefined ? "message" : undefined);
  switch (type) {
    case "message": {
      const role = item.role;
      if (role !== "user" && role !== "assistant" && role !== "system" && role !== "developer") {
        throw bad(`Unsupported message role '${String(role).slice(0, 32)}'.`);
      }
      return { kind: "message", role, text: contentText(item.content) };
    }
    case "function_call":
      if (typeof item.call_id !== "string" || !item.call_id) throw bad("function_call items need a call_id.");
      return { kind: "call", callId: item.call_id, name: String(item.name ?? ""), arguments: canonicalArguments(item.arguments) };
    case "function_call_output":
      if (typeof item.call_id !== "string" || !item.call_id) throw bad("function_call_output items need a call_id.");
      return { kind: "output", callId: item.call_id, output: toolOutputText(item.output) };
    case "reasoning":
      // Reasoning from other providers cannot be replayed into agy; it carries no visible content.
      return undefined;
    case "item_reference":
      throw bad("item_reference requires server-side storage, which this model does not provide.", "unsupported_parameter");
    default: {
      if (typeof type !== "string") throw bad("Input items need a type.");
      const { id: _id, status: _status, ...rest } = item;
      return { kind: "other", type: type.slice(0, 64), json: canonicalJson(rest) };
    }
  }
}

export function canonicalItems(input: unknown): Item[] {
  if (typeof input === "string") return [{ kind: "message", role: "user", text: input }];
  if (!Array.isArray(input)) throw bad("input must be a string or an array.");
  return input.map(canonicalItem).filter((i): i is Item => i !== undefined);
}

function parseTools(tools: unknown, toolChoice: unknown): { tools: ToolDef[]; dropped: number } {
  if (tools === undefined || tools === null) return { tools: [], dropped: 0 };
  if (!Array.isArray(tools)) throw bad("tools must be an array.");
  const out: ToolDef[] = [];
  let dropped = 0;
  const seen = new Set<string>();
  for (const t of tools as JsonObject[]) {
    if (!t || typeof t !== "object") throw bad("Each tool must be an object.");
    // Hosted tools (web_search, code_interpreter, ...) would have to run here; they never do.
    if (t.type !== "function") { dropped++; continue; }
    const name = t.name ?? t.function?.name;
    if (typeof name !== "string" || !TOOL_NAME_RE.test(name)) throw bad("Function tool names must match ^[A-Za-z0-9_-]{1,64}$.", "invalid_tool");
    if (seen.has(name)) throw bad(`Duplicate tool name '${name}'.`, "invalid_tool");
    seen.add(name);
    const schema = t.parameters ?? t.function?.parameters;
    out.push({
      name,
      description: typeof (t.description ?? t.function?.description) === "string" ? (t.description ?? t.function?.description) : "",
      inputSchema: schema && typeof schema === "object" && !Array.isArray(schema) ? schema : { type: "object", properties: {} },
    });
  }
  if (toolChoice === "none") return { tools: [], dropped };
  return { tools: out, dropped };
}

/** Validate a Responses body and extract what the agy session needs. */
export function parseRequest(body: JsonObject, model: string): ParsedRequest {
  if (!body || typeof body !== "object") throw bad("Request body must be a JSON object.");
  if (body.previous_response_id !== undefined && body.previous_response_id !== null) {
    throw bad("previous_response_id is not supported; send the full conversation in input.", "unsupported_parameter");
  }
  if (body.background === true) throw bad("background mode is not supported by this model.", "unsupported_parameter");
  if (!MODEL_RE.test(model)) throw bad("Invalid model id for the gemini provider.", "invalid_model");
  let effort: string | undefined;
  const requested = body.reasoning?.effort;
  if (requested !== undefined && requested !== null) {
    if (typeof requested !== "string" || !EFFORTS.has(requested)) {
      throw bad("reasoning.effort must be one of low, medium, high, xhigh, max.", "unsupported_effort");
    }
    effort = requested;
  }
  const instructions = typeof body.instructions === "string" ? body.instructions : "";
  const items = canonicalItems(body.input ?? []);
  const { tools, dropped } = parseTools(body.tools, body.tool_choice);
  const omitted = IGNORED.filter(k => body[k] !== undefined && body[k] !== null);
  if (body.tool_choice !== undefined && body.tool_choice !== "auto" && body.tool_choice !== "none") omitted.push("tool_choice");
  return { model, effort, instructions, items, tools, omitted, toolsDropped: dropped };
}

/** Split at the last assistant-produced item: [history the proxy may already know, new items]. */
export function splitHistory(items: Item[]): { history: Item[]; next: Item[] } {
  let pivot = items.length - 1;
  while (pivot >= 0 && !(items[pivot].kind === "call" || (items[pivot].kind === "message" && (items[pivot] as { role: string }).role === "assistant"))) pivot--;
  return { history: items.slice(0, pivot + 1), next: items.slice(pivot + 1) };
}

const ROLE_LABEL: Record<string, string> = { user: "User", assistant: "Assistant", system: "System", developer: "Developer" };

function renderItem(item: Item): string {
  switch (item.kind) {
    case "message": return `[${ROLE_LABEL[item.role]}]\n${item.text}`;
    case "call": return `[Assistant tool call id=${item.callId} name=${item.name}]\n${item.arguments}`;
    case "output": return `[Tool result id=${item.callId}]\n${item.output}`;
    case "other": return `[${item.type}]\n${item.json}`;
  }
}

/** Text of a turn sent to a live (or resumed) agy conversation: only the new items. */
export function continuationText(next: Item[]): string {
  const onlyUser = next.every(i => i.kind === "message" && i.role === "user");
  if (onlyUser) return next.map(i => (i as { text: string }).text).join("\n\n");
  return next.map(i => (i.kind === "message" && i.role === "user") ? i.text
    : i.kind === "message" ? `<${i.role}_instructions>\n${i.text}\n</${i.role}_instructions>` : renderItem(i)).join("\n\n");
}

/**
 * Text of the first turn of a fresh agy process. Instructions (and leading system/developer
 * messages) come first; prior conversation is replayed as a clearly delimited transcript.
 */
export function freshText(instructions: string, items: Item[]): { text: string; replayed: boolean } {
  let start = 0;
  const system: string[] = instructions ? [instructions] : [];
  while (start < items.length) {
    const it = items[start];
    if (it.kind !== "message" || (it.role !== "system" && it.role !== "developer")) break;
    system.push(it.text);
    start++;
  }
  const rest = items.slice(start);
  const { history, next } = splitHistory(rest);
  const parts: string[] = [];
  if (system.length) parts.push(`<system_instructions>\n${system.join("\n\n")}\n</system_instructions>`);
  if (history.length) {
    parts.push("The conversation so far is replayed below as a transcript, including earlier tool calls and their results. "
      + "Continue it as the assistant.");
    parts.push(`<conversation_transcript>\n${history.map(renderItem).join("\n\n")}\n</conversation_transcript>`);
    if (next.length) parts.push(`<latest_input>\n${next.map(renderItem).join("\n\n")}\n</latest_input>`);
  } else {
    parts.push(continuationText(next));
  }
  return { text: parts.join("\n\n"), replayed: history.length > 0 };
}
