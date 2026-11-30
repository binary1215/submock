import { ProxyError, type EventMapper, type JsonObject, type StateSealer, type TranslateContext, type Translator } from "../types.js";
import { MAX_STATE_PLAINTEXT_BYTES } from "../state.js";
import { failureEvents, registerTranslator } from "./index.js";
import type { ApplyPatchMode } from "./responsesToMessagesPatchGrammar.js";
import { prepareResponsesRequest } from "./responsesToMessagesRequest.js";
import { ResponsesStream } from "./responsesToMessagesStream.js";
import { ResponsesError, type CompactionCodec, type CompactionState, type PreparedResponsesRequest, type ReasoningCodec,
  type RequestTranslationOptions, type StateContext } from "./responsesToMessagesTypes.js";

/**
 * OpenAI Responses client -> Anthropic Messages provider (claudemock's Responses adapter).
 *
 * Signed thinking and compacted native context round-trip through the client as opaque
 * `encrypted_content` capsules sealed by the proxy's StateSealer. The AAD binds each capsule to
 * provider, model and principal (plus the hoisted developer prefix in hoist mode), so foreign or
 * stale capsules are rejected with 409 before anything reaches the provider.
 */

export const THINKING_KIND = "anthropic-thinking";
export const COMPACTION_KIND = "anthropic-compaction";
const MAX_BLOCK_BYTES = 1024 * 1024;
// Must stay below the capsule codec ceiling so every issued state can be opened again.
const MAX_STATE_BYTES = 7 * 1024 * 1024;
if (MAX_STATE_BYTES >= MAX_STATE_PLAINTEXT_BYTES) throw new Error("compaction state limit exceeds the capsule ceiling");

const record = (value: unknown): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value);

function aadOf(context: StateContext): JsonObject {
  if (!context.model || !context.principal || !context.upstream) throw new ResponsesError("invalid_reasoning_state", "Reasoning state context is incomplete.", 409);
  const aad: JsonObject = { provider: context.upstream, model: context.model, principal: context.principal };
  if (context.instructionScope !== undefined) {
    if (typeof context.instructionScope !== "string" || !/^[0-9a-f]{64}$/.test(context.instructionScope)) {
      throw new ResponsesError("invalid_reasoning_state", "Reasoning state context is invalid.", 409);
    }
    aad.instructionScope = context.instructionScope;
  }
  return aad;
}

function validItemId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function validBlock(block: unknown): block is JsonObject {
  if (!record(block)) return false;
  if (block.type === "thinking") return typeof block.thinking === "string" && typeof block.signature === "string" && block.signature.length > 0;
  if (block.type === "redacted_thinking") return typeof block.data === "string" && block.data.length > 0;
  return false;
}

/** ReasoningCodec over the proxy StateSealer (capsule kind "anthropic-thinking"). */
export function reasoningCodec(state: StateSealer): ReasoningCodec {
  const invalid = (): never => {
    throw new ResponsesError("invalid_reasoning_state", "Reasoning state is missing, foreign, changed, or no longer valid for this model and principal.", 409);
  };
  return {
    seal(block, context, itemId) {
      if (!validItemId(itemId) || !validBlock(block)) invalid();
      if (Buffer.byteLength(JSON.stringify(block)) > MAX_BLOCK_BYTES) {
        throw new ResponsesError("reasoning_state_too_large", "Reasoning block exceeds the supported size.", 502);
      }
      return state.seal(THINKING_KIND, { itemId, block }, aadOf(context));
    },
    open(value, context, itemId) {
      if (typeof value !== "string" || !state.isCapsule(value) || (itemId !== undefined && !validItemId(itemId))) invalid();
      const opened = state.open(THINKING_KIND, value, aadOf(context));
      if (!opened || !validItemId(opened.itemId) || !validBlock(opened.block)) invalid();
      if (itemId !== undefined && itemId !== opened!.itemId) invalid();
      return { itemId: opened!.itemId, block: opened!.block };
    },
    status(value, context) {
      return state.inspect(THINKING_KIND, value, aadOf(context)).status;
    },
  };
}

function validState(state: unknown): state is CompactionState {
  if (!record(state) || !Array.isArray(state.messages) || !state.messages.length) return false;
  for (const message of state.messages) {
    if (!record(message) || !["user", "assistant"].includes(message.role) || !Array.isArray(message.content) ||
        !message.content.length || message.content.some((block: unknown) => !record(block) || typeof block.type !== "string")) return false;
  }
  return state.historyTools === undefined || Array.isArray(state.historyTools) && state.historyTools.every((binding: unknown) =>
    record(binding) && typeof binding.nativeName === "string" && !!binding.nativeName && typeof binding.name === "string" && !!binding.name &&
    ["function", "custom"].includes(binding.kind) && (binding.namespace === undefined || typeof binding.namespace === "string"));
}

/** CompactionCodec over the proxy StateSealer (capsule kind "anthropic-compaction"). */
export function compactionCodec(state: StateSealer): CompactionCodec {
  const invalid = (): never => {
    throw new ResponsesError("invalid_compaction_state", "Compaction state is missing, foreign, changed, or no longer valid for this model and principal.", 409);
  };
  return {
    seal(value, context, itemId) {
      if (!validItemId(itemId) || !validState(value)) invalid();
      if (Buffer.byteLength(JSON.stringify(value)) > MAX_STATE_BYTES) {
        throw new ResponsesError("compaction_state_too_large", "Compacted native context exceeds the supported size.", 502);
      }
      return state.seal(COMPACTION_KIND, { itemId, state: value }, aadOf(context));
    },
    open(value, context, itemId) {
      if (typeof value !== "string" || !state.isCapsule(value) || (itemId !== undefined && !validItemId(itemId))) invalid();
      const opened = state.open(COMPACTION_KIND, value, aadOf(context));
      if (!opened || !validItemId(opened.itemId) || !validState(opened.state)) invalid();
      if (itemId !== undefined && itemId !== opened!.itemId) invalid();
      return { itemId: opened!.itemId, state: opened!.state };
    },
  };
}

export interface ResponsesToMessagesOptions {
  applyPatchMode: ApplyPatchMode;
  developerMessageMode: "reject" | "hoist";
  defaultMaxTokens: number;
  defaultThinkingBudget: number;
}

const envInt = (name: string, fallback: number, min: number, max: number): number => {
  const raw = process.env[name];
  const value = raw === undefined || raw === "" ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer in [${min}, ${max}]`);
  return value;
};

/** Environment: RESPONSES_APPLY_PATCH_MODE, RESPONSES_DEVELOPER_MESSAGE_MODE, RESPONSES_MAX_OUTPUT_TOKENS, RESPONSES_THINKING_BUDGET_TOKENS. */
export function optionsFromEnv(): ResponsesToMessagesOptions {
  const applyPatchMode = process.env.RESPONSES_APPLY_PATCH_MODE ?? "reject";
  if (applyPatchMode !== "reject" && applyPatchMode !== "validated") throw new Error("RESPONSES_APPLY_PATCH_MODE must be reject or validated");
  const developerMessageMode = process.env.RESPONSES_DEVELOPER_MESSAGE_MODE ?? "reject";
  if (developerMessageMode !== "reject" && developerMessageMode !== "hoist") throw new Error("RESPONSES_DEVELOPER_MESSAGE_MODE must be reject or hoist");
  const defaultMaxTokens = envInt("RESPONSES_MAX_OUTPUT_TOKENS", 8192, 1, 128_000);
  const defaultThinkingBudget = envInt("RESPONSES_THINKING_BUDGET_TOKENS", 1024, 0, 65_535);
  if (defaultThinkingBudget > 0 && defaultThinkingBudget < 1024 || defaultThinkingBudget >= defaultMaxTokens) {
    throw new Error("RESPONSES_THINKING_BUDGET_TOKENS must be 0 or in [1024, RESPONSES_MAX_OUTPUT_TOKENS)");
  }
  return { applyPatchMode, developerMessageMode, defaultMaxTokens, defaultThinkingBudget };
}

/** The state binding context shared by request translation, stream sealing and compaction. */
export function stateContextOf(ctx: TranslateContext): StateContext {
  return { model: ctx.model, principal: ctx.principal, upstream: ctx.provider };
}

export function translationOptions(ctx: TranslateContext, options: ResponsesToMessagesOptions): RequestTranslationOptions {
  return { codec: reasoningCodec(ctx.state), compactionCodec: compactionCodec(ctx.state), context: stateContextOf(ctx),
    defaultMaxTokens: options.defaultMaxTokens, defaultThinkingBudget: options.defaultThinkingBudget,
    applyPatchMode: options.applyPatchMode, developerMessageMode: options.developerMessageMode,
    report: reason => ctx.report?.("reasoning_dropped", reason) };
}

/** Adapter errors carry safe fixed messages; map them to ProxyError keeping status and code. */
export function asProxyError(error: unknown): ProxyError {
  if (error instanceof ProxyError) return error;
  if (error instanceof ResponsesError) return new ProxyError(error.status, error.code, error.message);
  return new ProxyError(400, "invalid_request", "The Responses request is outside the supported adapter contract.");
}

const FRONT_CODES: Record<string, string> = { timeout: "upstream_timeout", request_cancelled: "cancelled" };

export function createResponsesToMessages(options: ResponsesToMessagesOptions): Translator {
  // request() and events() receive the same client body object; reuse the prepared tool map.
  const prepared = new WeakMap<object, PreparedResponsesRequest>();
  const prepare = (body: JsonObject, ctx: TranslateContext): PreparedResponsesRequest => {
    try {
      return prepareResponsesRequest({ ...body, model: ctx.model }, translationOptions(ctx, options));
    } catch (error) { throw asProxyError(error); }
  };
  return {
    from: "responses",
    to: "messages",
    request(body, ctx) {
      const result = prepare(body, ctx);
      prepared.set(body, result);
      return result.nativeBody;
    },
    events(body, ctx): EventMapper {
      const request = prepared.get(body) ?? prepare(body, ctx);
      prepared.delete(body);
      const codec = reasoningCodec(ctx.state);
      const converter = new ResponsesStream({ model: request.model, tools: request.tools,
        seal: (block, itemId) => codec.seal(block, request.stateContext, itemId) });
      return {
        push: event => converter.push(event),
        end: () => {
          if (converter.terminal) return [];
          try { converter.finish(); return []; }
          catch (error) { return converter.fail(error instanceof ResponsesError ? error.code : "incomplete_upstream_stream", ""); }
        },
        fail: (code, message) => {
          const events = converter.fail(FRONT_CODES[code] ?? code, message);
          return events.length ? events : failureEvents("responses", code, message);
        },
      };
    },
  };
}

export const responsesToMessages: Translator = createResponsesToMessages(optionsFromEnv());
registerTranslator(responsesToMessages);
