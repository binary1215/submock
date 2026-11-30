import type { Config } from "../../config.js";
import { StateCodec } from "../../state.js";
import { optionsFromEnv, type ResponsesToMessagesOptions } from "../../translate/responsesToMessages.js";
import { ProxyError, type CallContext, type JsonObject, type Provider, type ProviderCall, type StateSealer } from "../../types.js";
import { startAuthRefreshScheduler } from "./authRefreshScheduler.js";
import type { CliUpstreamTurn } from "./cliUpstream.js";
import { CliSessions, type CliCompactionResult } from "./cliSessions.js";
import { compactResponses } from "./compaction.js";
import { credentialStatus, resolveCredential, type Credential } from "./credentials.js";
import { loadClaudeEnv, type ClaudeEnv } from "./env.js";
import { settled, toProxyError } from "./errors.js";

/** The parts of a live CLI session the provider drives (a stub in tests). */
export interface SessionLike {
  readonly upstream: CliUpstreamTurn;
  events(): AsyncIterable<JsonObject>;
  commit(messages: JsonObject[]): void;
  fail(error: Error): void;
  close(): void;
}

export interface SessionBackend {
  acquire(body: JsonObject, principal: string, credential: Credential, signal?: AbortSignal):
    Promise<{ session: SessionLike; messages: JsonObject[]; detach: () => void }>;
  compact(body: JsonObject, principal: string, credential: Credential, signal?: AbortSignal): Promise<CliCompactionResult>;
  close(): Promise<void>;
}

export interface ClaudeDeps {
  env: ClaudeEnv;
  sessions: SessionBackend;
  /** Sealer for /v1/responses/compact capsules (same key as the translator's ctx.state). */
  state?: StateSealer;
  responses?: ResponsesToMessagesOptions;
  stopRefresh?: () => void;
}

/**
 * Claude subscription provider, Anthropic Messages native. Every turn runs in the official Claude
 * CLI through a pinned Agent SDK worker (server/worker/claude); caller tools are relayed back, never
 * executed. A live worker is reused when the next request continues its exact history.
 */
export function claudeProvider(deps: ClaudeDeps): Provider {
  const { env, sessions } = deps;
  const resolve = (signal?: AbortSignal) => resolveCredential(env, signal);
  return {
    id: "claude",
    protocol: "messages",
    async status() {
      const status = await credentialStatus(env);
      const stats = (sessions as { stats?: Record<string, number>; size?: () => number }).stats;
      return stats ? { ...status, stats: { ...stats } } : status;
    },

    async open(body: JsonObject, ctx: CallContext): Promise<ProviderCall> {
      const credential = await resolve(ctx.signal);
      if (ctx.signal.aborted) throw new ProxyError(499, "request_cancelled", "Request cancelled.");
      if (!credential) throw new ProxyError(503, "upstream_not_configured", "Claude credential is missing or expired.");
      let lease: Awaited<ReturnType<SessionBackend["acquire"]>>;
      try {
        lease = await sessions.acquire({ ...body, model: ctx.model }, ctx.principal, credential, ctx.signal);
      } catch (error) { throw toProxyError(error); }
      const { session } = lease;
      let done = false;
      return {
        events: (async function* () {
          try {
            for await (const event of session.events()) yield event;
          } catch (error) {
            await settled(session.upstream);
            throw toProxyError(error, session.upstream.failure);
          }
        })(),
        finish(ok: boolean, error?: Error) {
          if (done) return;
          done = true;
          if (!ok) { session.fail(error ?? new ProxyError(502, "turn_failed", "The turn did not complete.")); return; }
          // Publish the continuation before the terminal event reaches a fast client.
          try { session.commit(lease.messages); } catch { session.close(); }
        },
        close() {
          lease.detach();
          if (!done) { done = true; session.fail(new ProxyError(499, "request_cancelled", "Request cancelled.")); }
        },
      };
    },

    async compact(body: JsonObject, ctx: CallContext): Promise<JsonObject> {
      return compactResponses(body, ctx, { providerId: "claude", sessions, state: deps.state,
        options: deps.responses ?? optionsFromEnv(), resolveCredential: resolve });
    },

    async shutdown() {
      deps.stopRefresh?.();
      await sessions.close();
    },
  };
}

export function create(config: Config): Provider {
  const env = loadClaudeEnv();
  const sessions = new CliSessions({
    baseUrl: env.baseUrl, workerPath: env.workerPath, runtimeDir: env.runtimeDir,
    sessionTtlSeconds: env.sessionTtlSeconds, maxSessions: env.maxSessions, capacityWaitMs: env.capacityWaitMs, timeoutMs: config.timeoutMs,
    ...(env.autoCompactWindow ? { autoCompactWindow: env.autoCompactWindow } : {}),
    ...(env.cliExecutable ? { cliExecutable: env.cliExecutable } : {}),
    resolveCredential: signal => resolveCredential(env, signal),
  });
  let state: StateSealer | undefined;
  try { state = new StateCodec(config.stateKey, config.stateTtlSeconds); } catch { state = undefined; }
  return claudeProvider({ env, sessions, state, responses: optionsFromEnv(), stopRefresh: startAuthRefreshScheduler(env) });
}
