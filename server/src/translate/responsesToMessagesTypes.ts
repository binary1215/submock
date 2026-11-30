/** The adapter's deliberately bounded Responses/Anthropic interchange contract. */
export type JsonObject = Record<string, any>;

/** Emitted native IDs must remain valid when replayed with their tool results. */
export const MAX_TOOL_CALL_ID_LENGTH = 256;

export class ResponsesError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) {
    super(message);
  }
}

export interface ToolBinding {
  nativeName: string;
  name: string;
  namespace?: string;
  kind: "function" | "custom";
  grammar?: import("./responsesToMessagesPatchGrammar.js").PatchGrammar;
}

export interface StateContext {
  model: string;
  principal: string;
  upstream: string;
  /** Opt-in hoist policy and effective system binding, not full transcript validation. */
  instructionScope?: string;
}

export interface ReasoningCodec {
  seal(block: JsonObject, context: StateContext, itemId: string): string;
  /** Identity is authenticated state, even when the client omits its public ID. */
  open(value: string, context: StateContext, itemId?: string): { itemId: string; block: JsonObject };
  /** Classify without throwing: ok | other_scope (model/provider switch) | expired | invalid | foreign. */
  status?(value: unknown, context: StateContext): "ok" | "other_scope" | "expired" | "invalid" | "foreign";
}

/** Native compacted context, not a public reasoning summary or an instruction. */
export interface CompactionState {
  messages: JsonObject[];
  /** Replay identities only. These never authorize new provider tool calls. */
  historyTools?: ToolBinding[];
}

export interface CompactionCodec {
  seal(state: CompactionState, context: StateContext, itemId: string): string;
  open(value: string, context: StateContext, itemId?: string): { itemId: string; state: CompactionState };
}

export interface PreparedResponsesRequest {
  nativeBody: JsonObject;
  tools: Map<string, ToolBinding>;
  stream: boolean;
  model: string;
  stateContext: StateContext;
  historyTools: ToolBinding[];
}

export interface PreparedResponsesCompactionRequest extends PreparedResponsesRequest {
  /** Keep input instructions visible in the canonical returned window. */
  instructionItems: JsonObject[];
}

export interface RequestTranslationOptions {
  codec: ReasoningCodec;
  compactionCodec?: CompactionCodec;
  context: StateContext;
  defaultMaxTokens: number;
  defaultThinkingBudget: number;
  applyPatchMode?: import("./responsesToMessagesPatchGrammar.js").ApplyPatchMode;
  developerMessageMode?: "reject" | "hoist";
  /** Reasoning deliberately left out (switch or expiry) in turns that no longer need it. */
  report?(reason: "other_scope" | "expired"): void;
}

export interface ResponseTranslationOptions {
  model: string;
  tools: Map<string, ToolBinding>;
  seal: (block: JsonObject, itemId: string) => string;
}
