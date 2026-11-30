/**
 * Request building for the ChatGPT Codex backend, ported from GPTMock
 * (`services/upstream.py`, `services/responses.py`, `services/model_registry.py`,
 * `services/reasoning.py`, `infra/session.py`, `services/chat.py` output-token policy).
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { ProxyError, type JsonObject } from "../../types.js";

// ---------------------------------------------------------------------------------------------
// reasoning.py
// ---------------------------------------------------------------------------------------------

export const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const DEFAULT_REASONING_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh"]);
const MODEL_IDS_ENDING_IN_EFFORT_WORDS = new Set(["gpt-5.1-codex-max"]);
const GPT56_REASONING_MODELS = new Set([
  "gpt-5.6", "gpt-5.6-fast", "gpt-5.6-sol", "gpt-5.6-sol-fast",
  "gpt-5.6-terra", "gpt-5.6-terra-fast", "gpt-5.6-luna", "gpt-5.6-luna-fast",
]);
const SUMMARIES = new Set(["auto", "concise", "detailed", "none"]);

export function stripEffortSuffix(model: string): string {
  const base = model.split(":", 1)[0];
  if (MODEL_IDS_ENDING_IN_EFFORT_WORDS.has(base)) return base;
  for (const sep of ["-", "_"]) {
    for (const effort of EFFORT_ORDER) {
      if (base.endsWith(`${sep}${effort}`)) return base.slice(0, -(sep.length + effort.length));
    }
  }
  return base;
}

export function allowedEffortsForModel(model: string | undefined): Set<string> {
  const raw = (model ?? "").trim().toLowerCase();
  if (!raw) return DEFAULT_REASONING_EFFORTS;
  const n = stripEffortSuffix(raw);
  if (["gpt-6-astra", "gpt-6-astra-fast", "gpt-6.1-sol", "gpt-6.1-sol-fast",
    "gpt-6.2-astra", "gpt-6.2-astra-fast", "gpt-6.2-sol", "gpt-6.2-sol-fast"].includes(n)) {
    return new Set(["low", "medium", "high", "xhigh", "max"]);
  }
  if (["gpt-6-sol", "gpt-6-sol-fast", "gpt-6-luna", "gpt-6-luna-fast", "gpt-6.1-terra", "gpt-6.1-terra-fast"].includes(n)) {
    return new Set(["none", "low", "medium", "high", "xhigh", "max"]);
  }
  if (GPT56_REASONING_MODELS.has(n)) return new Set(["none", "low", "medium", "high", "xhigh", "max"]);
  if (["gpt-5.5", "gpt-5.4", "gpt-5.3", "gpt-5.2"].some(p => n.startsWith(p))) return new Set(["low", "medium", "high", "xhigh"]);
  if (n.startsWith("gpt-5.1-codex-max")) return new Set(["low", "medium", "high", "xhigh"]);
  if (n.startsWith("gpt-5.1")) return new Set(["low", "medium", "high"]);
  if (n.startsWith("gpt-5-codex")) return new Set(["low", "medium", "high"]);
  if (n.startsWith("gpt-5")) return new Set(["minimal", "low", "medium", "high"]);
  return DEFAULT_REASONING_EFFORTS;
}

/** Effort implied by a model name suffix (`gpt-6-sol-high`, `gpt-6-sol:high`). */
export function extractReasoningFromModelName(model: unknown): JsonObject | undefined {
  if (typeof model !== "string") return undefined;
  const s = model.trim().toLowerCase();
  if (!s) return undefined;
  const efforts = new Set<string>(EFFORT_ORDER);
  if (s.includes(":")) {
    const maybe = s.slice(s.lastIndexOf(":") + 1).trim();
    if (efforts.has(maybe)) return { effort: maybe };
  }
  if (MODEL_IDS_ENDING_IN_EFFORT_WORDS.has(s)) return undefined;
  for (const sep of ["-", "_"]) {
    for (const effort of EFFORT_ORDER) if (s.endsWith(sep + effort)) return { effort };
  }
  return undefined;
}

const invalid = (message: string, param: string | null = null, code = "invalid_request") =>
  Object.assign(new ProxyError(400, code, message), { param });

export function buildReasoningParam(baseEffort: string, baseSummary: string, overrides: JsonObject | undefined, allowed: Set<string>): JsonObject {
  let effort = (baseEffort || "").trim().toLowerCase();
  let summary = (baseSummary || "").trim().toLowerCase();
  if (overrides && typeof overrides === "object") {
    const oEff = typeof overrides.effort === "string" ? overrides.effort.trim().toLowerCase() : "";
    const oSum = typeof overrides.summary === "string" ? overrides.summary.trim().toLowerCase() : "";
    if (oEff) {
      if (!allowed.has(oEff)) {
        throw invalid(oEff === "none"
          ? "This model cannot disable reasoning (no 'none' effort); request a low effort or use a model that supports 'none'."
          : `Unsupported reasoning effort: ${oEff.slice(0, 32)}`, "reasoning.effort", "invalid_reasoning");
      }
      effort = oEff;
    }
    if (oSum) {
      if (!SUMMARIES.has(oSum)) throw invalid(`Unsupported reasoning summary: ${oSum.slice(0, 32)}`, "reasoning.summary", "invalid_reasoning");
      summary = oSum;
    }
    if (overrides.mode !== undefined && overrides.mode !== null) {
      throw invalid("Unsupported reasoning mode", "reasoning.mode", "invalid_reasoning");
    }
  }
  if (!allowed.has(effort)) throw invalid(`Unsupported reasoning effort: ${effort.slice(0, 32)}`, "reasoning.effort", "invalid_reasoning");
  if (!SUMMARIES.has(summary)) throw invalid(`Unsupported reasoning summary: ${summary.slice(0, 32)}`, "reasoning.summary", "invalid_reasoning");
  const reasoning: JsonObject = { effort };
  if (summary !== "none") reasoning.summary = summary;
  return reasoning;
}

// ---------------------------------------------------------------------------------------------
// model_registry.py
// ---------------------------------------------------------------------------------------------

const UPSTREAM_MODEL_ALIASES: Record<string, string> = { "gpt-5.6": "gpt-5.6-sol" };

export const FAST_MODEL_ALIASES: Record<string, string> = {
  "gpt-5.5-fast": "gpt-5.5",
  "gpt-5.6-fast": "gpt-5.6-sol",
  "gpt-5.6-sol-fast": "gpt-5.6-sol",
  "gpt-5.6-terra-fast": "gpt-5.6-terra",
  "gpt-5.6-luna-fast": "gpt-5.6-luna",
  "gpt-6-astra-fast": "gpt-6-astra",
  "gpt-6-sol-fast": "gpt-6-sol",
  "gpt-6-luna-fast": "gpt-6-luna",
  "gpt-6.1-sol-fast": "gpt-6.1-sol",
  "gpt-6.1-terra-fast": "gpt-6.1-terra",
  "gpt-6.2-astra-fast": "gpt-6.2-astra",
  "gpt-6.2-sol-fast": "gpt-6.2-sol",
};
export const FAST_SERVICE_TIER = "priority";

/** Exact-name aliases from GPTMock's mapping table (identity entries omitted). */
const NAME_ALIASES: Record<string, string> = (() => {
  const out: Record<string, string> = {
    gpt5: "gpt-5", "gpt-5-latest": "gpt-5", "codex-mini": "gpt-5.1-codex-mini",
    "gpt5.1-codex-mini": "gpt-5.1-codex-mini", "gpt-5.1-codex-mini-latest": "gpt-5.1-codex-mini",
    "gpt5-codex": "gpt-5-codex", "gpt-5-codex-latest": "gpt-5-codex",
  };
  const families = [
    "5.2", "5.2-codex", "5.3-codex", "5.3-codex-spark", "5.5", "5.6", "5.6-sol", "5.6-terra", "5.6-luna",
    "6-astra", "6-sol", "6-luna", "6.1-sol", "6.1-terra", "6.2-astra", "6.2-sol",
    "5.5-fast", "5.6-fast", "5.6-sol-fast", "5.6-terra-fast", "5.6-luna-fast", "6-astra-fast", "6-sol-fast",
    "6-luna-fast", "6.1-sol-fast", "6.1-terra-fast", "6.2-astra-fast", "6.2-sol-fast",
  ];
  for (const f of families) {
    out[`gpt${f}`] = `gpt-${f}`;
    out[`gpt-${f}-latest`] = `gpt-${f}`;
  }
  return out;
})();

/** Port of `normalize_model_name`: strip effort suffixes and resolve legacy spellings. */
export function normalizeModelName(name: unknown): string {
  const raw = (typeof name === "string" ? name : "").trim().toLowerCase().split(":", 1)[0].replace(/_/g, "-").replace(/^gpt6-/, "gpt-6-");
  if (raw === "gptmock-image") throw invalid("gptmock-image is an image model; use /v1/images/generations", "model", "invalid_model");
  if (raw === "gpt-6-astra-max" || raw === "gpt-6-astra-fast-max") {
    throw invalid("Removed model alias: use gpt-6-astra with reasoning.effort='max'", "model", "invalid_model");
  }
  if (typeof name !== "string" || !name.trim()) throw invalid("A non-empty model name is required", "model", "invalid_model");
  let base = name.split(":", 1)[0].trim();
  if (base === "gpt-5.1-codex-max") return base;
  for (const sep of ["-", "_"]) {
    const lowered = base.toLowerCase();
    for (const effort of EFFORT_ORDER) {
      if (lowered.endsWith(`${sep}${effort}`)) { base = base.slice(0, -(sep.length + effort.length)); break; }
    }
  }
  return NAME_ALIASES[base] ?? base;
}

export function resolveUpstreamModel(model: string): { model: string; overrides: JsonObject } {
  if (FAST_MODEL_ALIASES[model]) return { model: FAST_MODEL_ALIASES[model], overrides: { service_tier: FAST_SERVICE_TIER } };
  if (UPSTREAM_MODEL_ALIASES[model]) return { model: UPSTREAM_MODEL_ALIASES[model], overrides: {} };
  return { model, overrides: {} };
}

export interface Prompts { base: string; codex: string }

/** Load the base instructions once. `dir` holds prompt.md and prompt_gpt5_codex.md. */
export function loadPrompts(dir: URL | string): Prompts {
  const read = (name: string) => readFileSync(typeof dir === "string" ? `${dir.replace(/[\\/]$/, "")}/${name}` : new URL(name, dir), "utf8");
  const base = read("prompt.md");
  if (!base.trim()) throw new Error("chatgpt: prompt.md is empty");
  let codex = "";
  try { codex = read("prompt_gpt5_codex.md"); } catch { /* falls back to base */ }
  return { base, codex: codex.trim() ? codex : base };
}

export function instructionsForModel(model: string, prompts: Prompts): string {
  return ["gpt-5-codex", "gpt-5.1-codex", "gpt-5.2-codex", "gpt-5.3-codex"].some(p => model.startsWith(p)) ? prompts.codex : prompts.base;
}

function mergeInstructions(base: string, requested: unknown): string | undefined {
  const b = base.trim();
  const r = typeof requested === "string" ? requested.trim() : "";
  if (b && r) return `${b}\n\n${r}`;
  return r || b || undefined;
}

// ---------------------------------------------------------------------------------------------
// upstream.py: system message adaptation
// ---------------------------------------------------------------------------------------------

const SYSTEM_TO_INSTRUCTIONS_MODELS = new Set([
  "gpt-5.3-codex-spark", "gpt-5.5", "gpt-5.6-luna", "gpt-5.6-terra", "gpt-5.6-sol", "gpt-6-astra",
  "gpt-6-sol", "gpt-6-luna", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol",
]);

/** Carry system-role input messages into `instructions` for models that reject them in input. */
export function adaptSystemMessages(payload: JsonObject): JsonObject {
  if (!SYSTEM_TO_INSTRUCTIONS_MODELS.has(payload.model)) return payload;
  const input = payload.input;
  if (!Array.isArray(input)) return payload;
  const instructions = payload.instructions;
  if (instructions !== undefined && instructions !== null && typeof instructions !== "string") return payload;
  const systemTexts: string[] = [];
  const remaining: unknown[] = [];
  for (const item of input) {
    if (!item || typeof item !== "object" || item.role !== "system" || (item.type ?? "message") !== "message") {
      remaining.push(item);
      continue;
    }
    const content = item.content;
    if (typeof content === "string") systemTexts.push(content);
    else if (Array.isArray(content) && content.every(p => p && typeof p === "object" && (p.type === "input_text" || p.type === "text") && typeof p.text === "string")) {
      systemTexts.push(...content.map(p => p.text as string));
    } else {
      return payload; // unsupported content: leave for the provider to validate, never drop
    }
  }
  if (!systemTexts.length) return payload;
  return { ...payload, instructions: [instructions || "", ...systemTexts].filter(Boolean).join("\n\n"), input: remaining };
}

// ---------------------------------------------------------------------------------------------
// session.py
// ---------------------------------------------------------------------------------------------

const MAX_SESSIONS = 10_000;
const sessions = new Map<string, string>();

function firstUserMessage(input: unknown[]): JsonObject | undefined {
  for (const item of input as JsonObject[]) {
    if (!item || typeof item !== "object" || item.type !== "message" || item.role !== "user" || !Array.isArray(item.content)) continue;
    const content: JsonObject[] = [];
    for (const part of item.content) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "input_text" && typeof part.text === "string" && part.text) content.push({ type: "input_text", text: part.text });
      else if (part.type === "input_image" && typeof part.image_url === "string" && part.image_url) content.push({ type: "input_image", image_url: part.image_url });
    }
    if (content.length) return { type: "message", role: "user", content };
  }
  return undefined;
}

const sortedJson = (v: unknown): string => JSON.stringify(v, (_k, val) =>
  val && typeof val === "object" && !Array.isArray(val) ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : val);

/**
 * Stable session id per conversation prefix (instructions + first user message), so the Codex
 * backend can reuse its prompt cache. Scoped by the calling principal so keys never share one.
 */
export function ensureSessionId(principal: string, instructions: string | undefined, input: unknown[], clientSupplied?: string): string {
  if (clientSupplied?.trim()) return clientSupplied.trim();
  const prefix: JsonObject = {};
  if (instructions?.trim()) prefix.instructions = instructions.trim();
  const first = firstUserMessage(input);
  if (first) prefix.first_user_message = first;
  const fp = createHash("sha256").update(principal).update("\0").update(sortedJson(prefix)).digest("hex");
  const known = sessions.get(fp);
  if (known) return known;
  const sid = randomUUID();
  sessions.set(fp, sid);
  if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string);
  return sid;
}

// ---------------------------------------------------------------------------------------------
// responses.py: payload building
// ---------------------------------------------------------------------------------------------

export interface RequestSettings {
  reasoningEffort: string;
  reasoningSummary: string;
  outputTokenPolicy: "omit" | "reject";
  prompts: Prompts;
}

const PASSTHROUGH_KEYS = [
  "background", "conversation", "max_tool_calls", "metadata", "previous_response_id", "prompt_cache_retention",
  "safety_identifier", "service_tier", "temperature", "top_logprobs", "top_p", "truncation", "user",
];

function safeToolChoice(value: unknown): unknown {
  if (value === "auto" || value === "none" || value === "required") return value;
  if (value && typeof value === "object") return value;
  return "auto";
}

export interface BuiltRequest {
  payload: JsonObject;
  sessionId: string;
  /** Output-token parameters dropped under the `omit` policy (names only, for logging). */
  omitted: string[];
}

/** Build the upstream Codex payload from a client Responses body. Throws 400 ProxyError on bad input. */
export function buildUpstreamRequest(body: JsonObject, principal: string, settings: RequestSettings): BuiltRequest {
  const omitted: string[] = [];
  if (body.max_output_tokens !== undefined && body.max_output_tokens !== null) {
    if (settings.outputTokenPolicy === "reject") throw invalid("Unsupported parameter: max_output_tokens", "max_output_tokens", "unsupported_parameter");
    omitted.push("max_output_tokens");
  }
  const requestedModel = body.model;
  const model = normalizeModelName(requestedModel);
  const instructions = mergeInstructions(instructionsForModel(model, settings.prompts), body.instructions);

  let input: unknown[];
  if (typeof body.input === "string") input = [{ type: "message", role: "user", content: [{ type: "input_text", text: body.input }] }];
  else if (Array.isArray(body.input)) input = structuredClone(body.input);
  else if (body.input === undefined || body.input === null) input = [];
  else throw invalid("Responses input must be a string or an array of input items", "input");

  const overrides = {
    ...(extractReasoningFromModelName(requestedModel) ?? {}),
    ...(body.reasoning && typeof body.reasoning === "object" && !Array.isArray(body.reasoning) ? body.reasoning : {}),
  };
  const reasoning = buildReasoningParam(settings.reasoningEffort, settings.reasoningSummary, overrides, allowedEffortsForModel(model));

  const tools = Array.isArray(body.tools) ? body.tools : [];
  const text = body.text && typeof body.text === "object" && !Array.isArray(body.text) ? body.text : undefined;

  const meta = body.client_metadata;
  const clientSession = meta && typeof meta === "object" && typeof meta.session_id === "string" ? meta.session_id : undefined;
  const sessionId = ensureSessionId(principal, instructions, input, clientSession);
  if (body.prompt_cache_key !== undefined && body.prompt_cache_key !== null && typeof body.prompt_cache_key !== "string") {
    throw invalid("prompt_cache_key must be a string", "prompt_cache_key");
  }
  const promptCacheKey = typeof body.prompt_cache_key === "string" && body.prompt_cache_key.trim() ? body.prompt_cache_key : sessionId;

  const include = Array.isArray(body.include) ? body.include.filter((i: unknown) => typeof i === "string") : [];
  if (!include.includes("reasoning.encrypted_content")) include.push("reasoning.encrypted_content");

  const upstream = resolveUpstreamModel(model);
  const payload: JsonObject = {
    model: upstream.model,
    instructions,
    input,
    tools,
    tool_choice: safeToolChoice(body.tool_choice ?? "auto"),
    parallel_tool_calls: Boolean(body.parallel_tool_calls ?? false),
    reasoning,
    store: false,
    stream: true,
    prompt_cache_key: promptCacheKey,
  };
  for (const key of PASSTHROUGH_KEYS) if (body[key] !== undefined && body[key] !== null) payload[key] = body[key];
  for (const [key, value] of Object.entries(upstream.overrides)) {
    const current = payload[key];
    payload[key] = current && typeof current === "object" && value && typeof value === "object" ? { ...current, ...value } : value;
  }
  if (text) payload.text = text;
  payload.include = include;
  return { payload: adaptSystemMessages(payload), sessionId, omitted };
}

/** Headers exactly as GPTMock's `send_upstream_request` sends them. */
export function upstreamHeaders(accessToken: string, accountId: string, sessionId: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "chatgpt-account-id": accountId,
    "OpenAI-Beta": "responses=experimental",
    session_id: sessionId,
  };
}

// ---------------------------------------------------------------------------------------------
// replay.py
// ---------------------------------------------------------------------------------------------

/** Keeps completed output items so an elided terminal `output` can be filled in. */
export class OutputReplay {
  private done: Array<[number | undefined, JsonObject]> = [];
  private terminal?: JsonObject[];

  observe(event: JsonObject): void {
    if (event.type === "response.completed" || event.type === "response.incomplete") {
      const output = event.response?.output;
      if (Array.isArray(output) && output.length) this.terminal = output.filter(i => i && typeof i === "object").map(i => structuredClone(i));
      return;
    }
    if (event.type !== "response.output_item.done") return;
    const item = event.item;
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const index = Number.isInteger(event.output_index) ? event.output_index as number : undefined;
    for (let pos = 0; pos < this.done.length; pos++) {
      const [prevIndex, prev] = this.done[pos];
      const sameIndex = index !== undefined && index === prevIndex;
      const sameId = typeof item.id === "string" && item.id && item.id === prev.id;
      const sameCall = typeof item.call_id === "string" && item.call_id && item.call_id === prev.call_id && item.type === prev.type;
      const sameAnon = index === undefined && prevIndex === undefined && sortedJson(item) === sortedJson(prev);
      if (sameIndex || sameId || sameCall || sameAnon) {
        this.done[pos] = [index ?? prevIndex, structuredClone(item)];
        return;
      }
    }
    this.done.push([index, structuredClone(item)]);
  }

  items(): JsonObject[] {
    if (this.terminal) return structuredClone(this.terminal);
    return this.done
      .map((entry, pos) => ({ entry, pos }))
      .sort((a, b) => {
        const ai = a.entry[0], bi = b.entry[0];
        if ((ai === undefined) !== (bi === undefined)) return ai === undefined ? 1 : -1;
        return (ai ?? a.pos) - (bi ?? b.pos);
      })
      .map(({ entry }) => structuredClone(entry[1]));
  }
}

/** Pass events through, filling an empty terminal `output` from the completed items in order. */
export async function* replayEvents(events: AsyncIterable<JsonObject>): AsyncGenerator<JsonObject> {
  const replay = new OutputReplay();
  for await (const event of events) {
    replay.observe(event);
    if (event.type === "response.completed" || event.type === "response.incomplete") {
      const response = event.response;
      if (response && typeof response === "object" && (response.output === undefined || (Array.isArray(response.output) && !response.output.length))) {
        const items = replay.items();
        if (items.length) response.output = items;
      }
    }
    yield event;
  }
}
