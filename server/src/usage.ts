import type { JsonObject, Protocol, Usage } from "./types.js";

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/** Usage from a final client-protocol object (Messages message or Responses response). */
export function usageOf(protocol: Protocol, final: JsonObject | undefined): Usage {
  const u = final?.usage;
  if (!u || typeof u !== "object") return {};
  if (protocol === "messages") {
    return {
      inputTokens: num(u.input_tokens),
      outputTokens: num(u.output_tokens),
      cacheReadTokens: num(u.cache_read_input_tokens),
      cacheWriteTokens: num(u.cache_creation_input_tokens),
    };
  }
  return {
    inputTokens: num(u.input_tokens),
    outputTokens: num(u.output_tokens),
    cacheReadTokens: num(u.input_tokens_details?.cached_tokens),
    reasoningTokens: num(u.output_tokens_details?.reasoning_tokens),
  };
}

export interface RequestLog {
  id: string;
  principal: string;
  front: Protocol;
  provider: string;
  model: string;
  stream: boolean;
  status: number;
  outcome: "success" | "error" | "cancelled";
  ms: number;
  usage: Usage;
  code?: string;
  /** Reasoning items not carried over (model/provider switch, expiry). Counts only. */
  reasoningDropped?: { other_scope: number; expired: number };
}

/** One JSON line per request. Never contains prompts, outputs, tokens or error bodies. */
export const logRequest = (entry: RequestLog): void => {
  process.stdout.write(JSON.stringify({ level: "info", event: "request", ...entry }) + "\n");
};
