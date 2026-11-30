/**
 * Core contracts of the single proxy.
 *
 * Two client protocols exist: Anthropic Messages and OpenAI Responses. Every provider speaks one of
 * them natively. When the client protocol equals the provider protocol the request and its SSE
 * events pass through unchanged (fast path); otherwise a Translator maps request and events.
 *
 * Providers never execute tools. Tool calls are returned to the client, which executes them and
 * sends results in the next request.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type JsonObject = Record<string, any>;
export type Protocol = "messages" | "responses";

export class ProxyError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Provider-side ban/suspension signal; trips the provider breaker. */
    readonly accountBlocked = false,
  ) {
    super(message);
  }
}

/** Token usage as reported by the provider. Unknown counters stay undefined, never 0. */
export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export interface CallContext {
  requestId: string;
  /** Stable, non-secret identity of the calling client key (state binding, session scope). */
  principal: string;
  /** Upstream model id after alias resolution. */
  model: string;
  signal: AbortSignal;
}

/** One in-flight provider turn. */
export interface ProviderCall {
  /** Native SSE events of the provider protocol, each with a string `type`. Always streamed. */
  events: AsyncIterable<JsonObject>;
  /**
   * Called exactly once after the terminal event was received and before it is delivered to the
   * client: ok=true commits continuation state (e.g. a live CLI session), ok=false discards it.
   */
  finish(ok: boolean, error?: Error): void;
  /** Release request-scoped resources. Idempotent; called after finish or on cancellation. */
  close(): void;
}

export interface AuthStatus {
  state: "ready" | "login_required" | "expired" | "blocked" | "disabled" | "error";
  expiresAt?: string;
  detail?: string;
  /** Operational counters (e.g. live sessions, history imports, capacity waits). No content. */
  stats?: Record<string, number>;
}

export interface Provider {
  readonly id: string;
  readonly protocol: Protocol;
  /** Local readiness only (credential present, not expired). Never makes a model call. */
  status(): Promise<AuthStatus>;
  /** Start one turn. `body` is in the provider's native protocol; the proxy forces `stream: true`. */
  open(body: JsonObject, ctx: CallContext): Promise<ProviderCall>;
  /** Optional extra endpoints (e.g. /v1/images/generations). Returns a complete JSON body. */
  images?(body: JsonObject, ctx: CallContext): Promise<JsonObject>;
  /** Optional standalone compaction (/v1/responses/compact), Responses-shaped in and out. */
  compact?(body: JsonObject, ctx: CallContext): Promise<JsonObject>;
  shutdown?(): Promise<void>;
}

/** Shared material translators need (state capsules are bound to these values). */
export interface TranslateContext {
  principal: string;
  provider: string;
  model: string;
  /** Seal/open opaque reasoning state carried through the client. */
  state: StateSealer;
  /**
   * Report state that was deliberately not carried over (e.g. reasoning from another model after a
   * model switch). The front exposes it as the `x-submock-reasoning-dropped` header and in the log.
   */
  report?(event: "reasoning_dropped", reason: "other_scope" | "expired"): void;
}

export type CapsuleInspection =
  | { status: "ok"; value: JsonObject }
  | { status: "other_scope" | "expired" | "invalid" | "foreign" };

export interface StateSealer {
  seal(kind: string, value: JsonObject, aad: JsonObject): string;
  /** Classify a capsule: ok, other_scope (model/provider switch), expired, invalid (corrupt/foreign key), foreign. */
  inspect(kind: string, capsule: unknown, aad: JsonObject): CapsuleInspection;
  /** Value of an `ok` capsule, otherwise undefined. */
  open(kind: string, capsule: string, aad: JsonObject): JsonObject | undefined;
  isCapsule(value: unknown): boolean;
}

/** Maps native provider events to client-protocol events. */
export interface EventMapper {
  push(event: JsonObject): JsonObject[];
  /** Upstream ended cleanly; flush and return remaining events (must include the terminal one). */
  end(): JsonObject[];
  /** Produce protocol-correct failure events after headers were already sent. */
  fail(code: string, message: string): JsonObject[];
}

export interface Translator {
  readonly from: Protocol;
  readonly to: Protocol;
  request(body: JsonObject, ctx: TranslateContext): JsonObject;
  events(body: JsonObject, ctx: TranslateContext): EventMapper;
}
