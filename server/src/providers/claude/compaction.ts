import { randomUUID } from "node:crypto";
import { asProxyError, compactionCodec, translationOptions, type ResponsesToMessagesOptions } from "../../translate/responsesToMessages.js";
import { prepareResponsesCompactionRequest } from "../../translate/responsesToMessagesRequest.js";
import { ProxyError, type CallContext, type JsonObject, type StateSealer } from "../../types.js";
import type { CliSessions } from "./cliSessions.js";
import { CliCompactionError } from "./cliSessions.js";
import type { Credential } from "./credentials.js";
import { toProxyError } from "./errors.js";
import type { ObservedUsage } from "./usageObserver.js";

/** Compaction usage accounts the actual summarization calls, including cached input. Unknown stays null. */
export function compactionUsage(usage?: ObservedUsage) {
  if (!usage?.usageComplete || [usage.inputTokens, usage.outputTokens, usage.cacheCreationInputTokens, usage.cacheReadInputTokens]
    .some(value => value === null || !Number.isSafeInteger(value) || value < 0)) return null;
  const input = usage.inputTokens! + usage.cacheCreationInputTokens! + usage.cacheReadInputTokens!;
  const total = input + usage.outputTokens!;
  if (!Number.isSafeInteger(total)) return null;
  return { input_tokens: input, output_tokens: usage.outputTokens!, total_tokens: total,
    input_tokens_details: { cached_tokens: usage.cacheReadInputTokens!, cache_write_tokens: usage.cacheCreationInputTokens! } };
}

export interface CompactDeps {
  providerId: string;
  sessions: Pick<CliSessions, "compact">;
  state: StateSealer | undefined;
  options: ResponsesToMessagesOptions;
  resolveCredential: (signal: AbortSignal) => Promise<Credential | null>;
}

/**
 * Stateless /v1/responses/compact: a fresh CLI worker runs the CLI's native compaction over the
 * caller history (no ordinary inference prompt) and the compacted native messages are returned as
 * one sealed "anthropic-compaction" capsule that the translator restores on the next turn.
 */
export async function compactResponses(body: JsonObject, ctx: CallContext, deps: CompactDeps): Promise<JsonObject> {
  if (!deps.state) throw new ProxyError(503, "state_unavailable", "The proxy state key is not configured.");
  const tctx = { principal: ctx.principal, provider: deps.providerId, model: ctx.model, state: deps.state };
  let prepared;
  try {
    prepared = prepareResponsesCompactionRequest({ ...body, model: ctx.model }, translationOptions(tctx, deps.options));
  } catch (error) { throw asProxyError(error); }
  const credential = await deps.resolveCredential(ctx.signal);
  if (ctx.signal.aborted) throw new ProxyError(499, "request_cancelled", "Request cancelled.");
  if (!credential) throw new ProxyError(503, "upstream_not_configured", "Claude credential is missing or expired.");
  let result;
  try {
    result = await deps.sessions.compact(prepared.nativeBody, ctx.principal, credential, ctx.signal);
  } catch (error) {
    throw error instanceof CliCompactionError ? toProxyError(error, error.failure) : toProxyError(error);
  }
  if (!result.compacted) throw new ProxyError(502, "compaction_incomplete", "The CLI did not produce a compacted context.");
  const id = `resp_compact_${randomUUID().replaceAll("-", "")}`;
  const itemId = `cmp_${randomUUID().replaceAll("-", "")}`;
  let encrypted: string;
  try {
    encrypted = compactionCodec(deps.state).seal({ messages: result.messages, historyTools: prepared.historyTools }, prepared.stateContext, itemId);
  } catch (error) { throw asProxyError(error); }
  return { id, object: "response.compaction", created_at: Math.floor(Date.now() / 1000),
    output: [...prepared.instructionItems, { type: "compaction", id: itemId, encrypted_content: encrypted }],
    usage: compactionUsage(result.usage) };
}
