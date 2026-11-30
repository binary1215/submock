import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { resolve, sep, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { JsonObject } from "../../types.js";
import { upstreamStateScope, type Credential } from "./credentials.js";
import { CliUpstream, cliTurnUsage, type CliUpstreamTurn } from "./cliUpstream.js";
import type { ObservedUsage } from "./usageObserver.js";
import { CliBackendError, CliMessageAccumulator, cliHash, cliMessages, cliSystem, cliTools, cliInferenceRequest } from "./cliProtocol.js";

export interface CliSessionOptions {
  baseUrl: string;
  workerPath: string;
  runtimeDir: string;
  sessionTtlSeconds: number;
  maxSessions: number;
  /** How long a new conversation waits for a free worker before 503 (default 30 s). */
  capacityWaitMs?: number;
  timeoutMs: number;
  autoCompactWindow?: number;
  cliExecutable?: string;
  /** Credential lookup used by the loopback relay for every forwarded model call. */
  resolveCredential: (signal: AbortSignal) => Promise<Credential | null>;
}
export type CliCompactionResult = { compacted: boolean; messages: JsonObject[]; summary: string;
  metadata?: JsonObject; usage?: ObservedUsage; providerCalls: number };
export class CliCompactionError extends CliBackendError {
  constructor(error: unknown, public readonly usage: ObservedUsage | undefined, public readonly providerCalls: number,
    public readonly failure?: CliUpstreamTurn["failure"]) {
    super(error instanceof CliBackendError ? error.code : "cli_compaction_failed",
      error instanceof CliBackendError ? error.message : "CLI compaction failed.", error instanceof CliBackendError ? error.status : 502);
  }
}
function validateCliControls(body: JsonObject): void {
  if (body.tool_choice && !["auto", "none"].includes(body.tool_choice.type)) {
    throw new CliBackendError("unsupported_cli_control", "CLI tool choice supports auto or none.");
  }
  if (body.tool_choice?.disable_parallel_tool_use === true) {
    throw new CliBackendError("unsupported_cli_control", "The CLI SDK does not expose serial-only model tool choice. Use the HTTP backend for this control.");
  }
  if (body.temperature !== undefined || body.top_p !== undefined || body.top_k !== undefined || body.stop_sequences?.length) {
    throw new CliBackendError("unsupported_cli_control", "Sampling and stop-sequence overrides require the HTTP backend.");
  }
  if (body.output_config !== undefined && (!body.output_config || typeof body.output_config !== "object" ||
      Object.keys(body.output_config).some(key => key !== "effort") ||
      body.output_config.effort !== undefined && !["low", "medium", "high", "xhigh", "max"].includes(body.output_config.effort))) {
    throw new CliBackendError("unsupported_cli_control", "CLI output configuration supports the documented effort labels.");
  }
}
function validateNextInput(messages: JsonObject[], pending: Set<string>): void {
  const content = messages.flatMap(message => message.content);
  const results = content.filter(block => block.type === "tool_result");
  if (results.length !== pending.size || new Set(results.map(result => result.tool_use_id)).size !== pending.size ||
      results.some(result => !pending.has(result.tool_use_id))) {
    throw new CliBackendError("invalid_cli_tool_history", "Supply one result for every pending caller tool, without foreign or duplicate IDs.");
  }
  for (const result of results) {
    if (result.is_error !== undefined && typeof result.is_error !== "boolean") {
      throw new CliBackendError("invalid_cli_tool_history", "Tool result is_error must be boolean.");
    }
    if (result.content === undefined || typeof result.content === "string") continue;
    if (!Array.isArray(result.content) || result.content.some((block: JsonObject) => {
      if (!block || typeof block !== "object" || Array.isArray(block)) return true;
      if (block.type === "text") return typeof block.text !== "string" || Object.keys(block).some(key => !["type", "text"].includes(key));
      if (block.type === "image" && block.source && typeof block.source === "object" && !Array.isArray(block.source)) {
        return block.source.type !== "base64" || typeof block.source.data !== "string" || typeof block.source.media_type !== "string" ||
          Object.keys(block).some(key => !["type", "source"].includes(key)) ||
          Object.keys(block.source).some(key => !["type", "data", "media_type"].includes(key));
      }
      return true;
    })) {
      throw new CliBackendError("unsupported_cli_tool_result", "CLI tool results support text and base64 image blocks.");
    }
  }
}
class Events {
  values: JsonObject[] = [];
  waiters: { resolve: (value: JsonObject) => void; reject: (error: Error) => void }[] = [];
  error?: Error;
  push(value: JsonObject): void { const waiter = this.waiters.shift(); if (waiter) waiter.resolve(value); else this.values.push(value); }
  fail(error: Error): void { this.error = error; for (const waiter of this.waiters.splice(0)) waiter.reject(error); this.values = []; }
  next(): Promise<JsonObject> {
    if (this.error) return Promise.reject(this.error);
    if (this.values.length) return Promise.resolve(this.values.shift()!);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }
}

export class Session {
  readonly id = randomUUID();
  readonly queue = new Events();
  readonly upstream: CliUpstreamTurn;
  child?: ChildProcessWithoutNullStreams;
  directory?: string;
  lastUsed = Date.now();
  busy = false;
  closed = false;
  pending = new Set<string>();
  index?: string;
  historyHash?: string;
  historyLength = 0;
  message?: JsonObject;
  turnUsage?: ObservedUsage;
  compactions = 0;
  lastCompaction?: JsonObject;
  private readyResolve!: () => void;
  private readyReject!: (error: Error) => void;
  private readonly ready = new Promise<void>((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject; });
  private completedResolve?: () => void;
  private completedReject?: (error: Error) => void;
  private completed: Promise<void> = Promise.resolve();
  private options = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  private compactWaiter?: { resolve: (result: JsonObject) => void; reject: (error: Error) => void };
  private forwarding?: { close: () => void };
  private effort: unknown;
  private exitResolve!: () => void;
  readonly exited = new Promise<void>(resolve => { this.exitResolve = resolve; });

  constructor(readonly scope: string, readonly model: string, readonly body: JsonObject, readonly owner: CliSessions,
    readonly importedHistory?: JsonObject[], readonly origin = "",
    readonly retired: { session: Session; historyHash: string; pending: string[] }[] = [], readonly compactOnly = false) {
    this.effort = body.output_config?.effort;
    this.upstream = { active: false, calls: 0, scope: "", model };
    if (importedHistory) this.upstream.importContinuation = `[claude-proxy-resume:${randomUUID()}]`;
    this.upstream.nativeSystems = importedHistory?.flatMap((message, index) => message.role === "system" ? [{
      index, marker: `[claude-proxy-system:${cliHash([this.id, index, message])}]`, message,
    }] : []);
    if (body.thinking?.display === "updates") this.upstream.thinkingDisplay = "updates";
    // Rejections can precede the consumer attaching its awaited startup/turn handler.
    void this.ready.catch(() => {});
  }
  async start(credential: Credential): Promise<void> {
    if (this.closed) throw new CliBackendError("cli_session_closed", "The CLI session closed before startup.", 499);
    const options = this.owner.options;
    const root = resolve(options.runtimeDir);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.directory = mkdtempSync(join(root, "session-"));
    const cwd = join(this.directory, "workspace"), configDir = join(this.directory, "config");
    mkdirSync(cwd, { mode: 0o700 }); mkdirSync(configDir, { mode: 0o700 });
    this.upstream.scope = upstreamStateScope(options.baseUrl, credential);
    const forwarding = await this.owner.upstream.register(this.upstream);
    this.forwarding = forwarding;
    if (this.closed) { forwarding.close(); throw new CliBackendError("cli_session_closed", "The CLI session closed during startup.", 499); }
    // Provider/admin/state secrets remain in the HTTP process. The worker gets
    // only a scoped loopback nonce; real OAuth refresh stays in the HTTP layer.
    const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      ["PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL"].includes(name.toUpperCase())));
    this.child = spawn(process.execPath, [resolve(options.workerPath)], {
      stdio: ["pipe", "pipe", "pipe"], env: environment, windowsHide: true, detached: process.platform !== "win32",
    });
    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    lines.on("line", line => {
      try {
        if (Buffer.byteLength(line) > 8 * 1024 * 1024) throw new Error();
        const message = JSON.parse(line);
        this.lastUsed = Date.now();
        if (message.type === "ready") this.readyResolve();
        else if (message.type === "native_event") this.queue.push(message.event);
        else if (message.type === "compact_phase") {
          if (this.upstream.compacting && message.active !== true) this.upstream.nativeSystemReplay = true;
          this.upstream.compacting = message.active === true;
          void this.send({ type: "compact_phase_ack", request_id: message.request_id }).catch(error => this.fail(error));
        } else if (message.type === "compact_boundary") {
          this.compactions++; this.lastCompaction = message.compact_metadata;
        } else if (message.type === "compact_result") {
          if (message.success) this.compactWaiter?.resolve(message);
          else this.compactWaiter?.reject(new CliBackendError("cli_compaction_failed", "CLI compaction failed.", 502));
        }
        else if (message.type === "turn_result") {
          if (!message.success) this.fail(new CliBackendError("cli_inference_failed", "The CLI inference turn failed.", 502));
          else this.completedResolve?.();
        } else if (message.type === "options_applied") {
          this.options.get(message.request_id)?.resolve(); this.options.delete(message.request_id);
        } else if (message.type === "error") {
          const clientError = ["unsupported_options", "unsupported_tool_result", "invalid_tool_result", "unsupported_tool_schema", "invalid_history"].includes(message.code);
          const snapshotError = message.code === "compact_snapshot_failed";
          this.fail(new CliBackendError(clientError || snapshotError ? message.code : "cli_inference_failed",
            snapshotError ? "The CLI compacted context could not be reconstructed." :
              clientError ? "The requested option, native history or tool result is outside the CLI backend contract." : "The CLI inference worker failed.", clientError ? 400 : 502));
        }
      } catch { this.fail(new CliBackendError("cli_worker_protocol_error", "The CLI worker returned an invalid frame.", 502)); }
    });
    // Drain, never persist or echo raw SDK/CLI stderr.
    this.child.stderr.on("data", () => {});
    this.child.stdin.on("error", () => this.fail(new CliBackendError("cli_worker_closed", "The CLI worker closed.", 502)));
    this.child.on("error", () => this.fail(new CliBackendError("cli_backend_unavailable", "The optional CLI backend is not installed or executable.", 503)));
    this.child.on("close", () => { lines.close(); this.exitResolve(); if (!this.closed) this.fail(new CliBackendError("cli_worker_closed", "The CLI worker closed.", 502)); });
    await this.send({ type: "start", model: this.model, system: cliSystem(this.body.system).text,
      tools: cliTools(this.body.tools), maxTokens: this.body.max_tokens, thinking: this.body.thinking,
      effort: this.effort, cwd, configDir, authMode: "proxy", upstream: forwarding.base,
      ...(options.autoCompactWindow ? { autoCompactWindow: options.autoCompactWindow } : {}),
      ...(this.importedHistory ? { history: this.importedHistory } : {}),
      ...(this.compactOnly ? { compactOnly: true } : {}),
      ...(this.upstream.nativeSystems?.length ? { systemCarriers: this.upstream.nativeSystems.map(({ index, marker }) => ({ index, marker })) } : {}),
      credential: { kind: "api_key", token: forwarding.token },
      ...(options.cliExecutable ? { cliPath: resolve(options.cliExecutable) } : {}) });
    await this.ready;
  }
  async send(message: JsonObject): Promise<void> {
    if (this.closed || !this.child) throw new CliBackendError("cli_session_closed", "The CLI session is no longer available.", 409);
    await new Promise<void>((resolve, reject) => this.child!.stdin.write(JSON.stringify(message) + "\n", error => error ? reject(error) : resolve()));
  }
  async begin(messages: JsonObject[], effort: unknown): Promise<void> {
    validateNextInput(messages, this.pending);
    this.busy = true; this.lastUsed = Date.now(); this.message = undefined; this.turnUsage = undefined;
    this.upstream.active = true; this.upstream.calls = 0; this.upstream.inferenceCalls = 0; this.upstream.compacting = false;
    this.upstream.requests = [];
    this.upstream.failure = undefined;
    if (effort !== this.effort) {
      const requestId = randomUUID();
      const applied = new Promise<void>((resolve, reject) => this.options.set(requestId, { resolve, reject }));
      await this.send({ type: "options", effort: effort ?? null, request_id: requestId });
      await applied; this.effort = effort;
    }
    const content = messages.flatMap(message => message.content);
    const results = content.filter(block => block.type === "tool_result");
    const prompt = !messages.length && this.upstream.importContinuation ?
      [{ type: "text", text: this.upstream.importContinuation }] : content.filter(block => block.type !== "tool_result");
    if (this.pending.size) {
      if (results.length !== this.pending.size || new Set(results.map(r => r.tool_use_id)).size !== this.pending.size ||
          results.some(result => !this.pending.has(result.tool_use_id))) {
        throw new CliBackendError("invalid_cli_tool_history", "Supply one result for every pending caller tool.");
      }
      if (prompt.length) await this.send({ type: "prompt", content: prompt, appendToToolTurn: true });
      for (const result of results) await this.send({ type: "tool_result", tool_use_id: result.tool_use_id,
        content: result.content ?? "", is_error: result.is_error === true });
    } else {
      if (results.length) throw new CliBackendError("invalid_cli_tool_history", "There is no matching pending CLI tool call.");
      this.completed = new Promise<void>((resolve, reject) => { this.completedResolve = resolve; this.completedReject = reject; });
      void this.completed.catch(() => {});
      await this.send({ type: "prompt", content: prompt });
    }
  }
  async *events(): AsyncGenerator<JsonObject> {
    const accumulator = new CliMessageAccumulator(this.model);
    while (true) {
      const event = await this.queue.next();
      accumulator.push(event);
      if (event.type === "message_stop") {
        this.message = accumulator.result();
        if (this.message.stop_reason !== "tool_use") await this.completed;
        this.turnUsage = await cliTurnUsage(this.upstream);
        // Wire usage describes this inference's context, as native clients
        // expect. Separate turnUsage includes internal compaction accounting;
        // adding it to wire input_tokens would spuriously trigger compaction.
        yield event; return;
      }
      yield event;
    }
  }
  /** Trusted operator/test control, not a user-message slash-command parser. */
  async compact(instructions?: string): Promise<{ compacted: boolean; metadata?: JsonObject;
    messages?: JsonObject[]; summary?: string; usage?: ObservedUsage; providerCalls: number }> {
    if (this.closed || this.busy || this.pending.size) {
      throw new CliBackendError("cli_session_busy", "Finish the active caller/tool turn before compaction.", 409);
    }
    this.busy = true; this.upstream.active = true; this.upstream.calls = 0;
    this.upstream.inferenceCalls = 0; this.upstream.compacting = false; this.upstream.requests = [];
    this.upstream.failure = undefined;
    const before = this.compactions;
    const done = new Promise<JsonObject>((resolve, reject) => { this.compactWaiter = { resolve, reject }; });
    void done.catch(() => {});
    try {
      await this.send({ type: "compact", ...(instructions ? { instructions } : {}) });
      const snapshot = await done;
      const usage = await cliTurnUsage(this.upstream);
      return { compacted: this.compactions > before, metadata: this.lastCompaction, usage, providerCalls: this.upstream.calls,
        ...(snapshot.messages ? { messages: snapshot.messages, summary: snapshot.summary } : {}) };
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error()); throw error;
    } finally {
      this.compactWaiter = undefined; this.upstream.active = false;
      this.busy = false; this.lastUsed = Date.now();
    }
  }
  commit(messages: JsonObject[]): void {
    if (!this.message) throw new CliBackendError("incomplete_cli_stream", "The CLI message is incomplete.", 502);
    this.pending = new Set(this.message.content.filter((block: JsonObject) => block.type === "tool_use").map((block: JsonObject) => block.id));
    this.upstream.active = false; this.busy = false; this.lastUsed = Date.now();
    const history = cliMessages([...messages, { role: "assistant", content: this.message.content }]);
    this.historyHash = cliHash(history); this.historyLength = history.length;
    this.index = cliHash([this.scope, history]);
    const matches = this.owner.index.get(this.index) ?? new Set<Session>();
    matches.add(this); this.owner.index.set(this.index, matches);
    for (const old of this.retired.splice(0)) {
      if (!old.session.closed && !old.session.busy && old.session.historyHash === old.historyHash &&
          old.session.pending.size === old.pending.length && old.pending.every(id => old.session.pending.has(id))) old.session.close();
    }
  }
  fail(error: Error): void {
    if (this.closed) return;
    this.readyReject(error); this.completedReject?.(error); this.queue.fail(error);
    this.compactWaiter?.reject(error);
    for (const waiter of this.options.values()) waiter.reject(error);
    this.options.clear(); this.close();
  }
  close(): void {
    if (this.closed) return;
    this.closed = true; this.upstream.active = false; this.forwarding?.close();
    if (this.index) {
      const matches = this.owner.index.get(this.index);
      matches?.delete(this);
      if (!matches?.size) this.owner.index.delete(this.index);
    }
    this.owner.sessions.delete(this.id);
    const child = this.child;
    if (child && child.exitCode === null && !child.signalCode) {
      if (child.stdin.writable) child.stdin.end(JSON.stringify({ type: "close" }) + "\n");
      const stop = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode) return;
        try { process.platform === "win32" ? child.kill("SIGTERM") : process.kill(-child.pid!, "SIGTERM"); } catch { /* Already exited. */ }
      }, 1000);
      stop.unref();
      const force = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode) return;
        try {
          if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
          else process.kill(-child.pid!, "SIGKILL");
        } catch { /* Owned worker already exited. */ }
      }, 2500);
      force.unref();
      child.once("close", () => { clearTimeout(stop); clearTimeout(force); this.removeDirectory(); });
    } else { this.removeDirectory(); this.exitResolve(); }
  }
  private removeDirectory(): void {
    if (!this.directory) return;
    const root = resolve(this.owner.options.runtimeDir), target = resolve(this.directory);
    // Delete only the exact mkdtemp directory owned by this session.
    if (target.startsWith(root + sep) && target !== root) {
      try { rmSync(target, { recursive: true, force: true }); } catch { /* Open handles may delay optional cleanup. */ }
    }
  }
}

/** Live CLI worker sessions keyed by caller history, owned by one Claude provider instance. */
export class CliSessions {
  /** Counters for /v1/status: how often conversations were rebuilt or had to wait. */
  readonly stats = { imports: 0, evictions: 0, capacityWaits: 0, capacityRejections: 0 };

  /**
   * Ensure a free worker slot: evict the least recently used idle worker, or wait (bounded) for one
   * to finish instead of failing at once. An evicted conversation is not lost; its next turn imports
   * the caller's full history.
   */
  private async makeRoom(signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + (this.options.capacityWaitMs ?? 30_000);
    let waited = false;
    for (;;) {
      if (this.sessions.size < this.options.maxSessions) return;
      const idle = [...this.sessions.values()].filter(value => !value.closed && !value.busy && !value.upstream.active)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (idle) { idle.close(); this.stats.evictions++; return; }
      if (signal?.aborted) throw new CliBackendError("request_cancelled", "Request cancelled.", 499);
      if (Date.now() >= deadline) {
        this.stats.capacityRejections++;
        throw new CliBackendError("cli_capacity", "All CLI sessions stayed busy for the capacity wait; retry shortly.", 503);
      }
      if (!waited) { waited = true; this.stats.capacityWaits++; }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }

  readonly upstream: CliUpstream;
  constructor(readonly options: CliSessionOptions) {
    this.upstream = new CliUpstream({ baseUrl: options.baseUrl, timeoutMs: options.timeoutMs, resolveCredential: options.resolveCredential });
  }
  readonly sessions = new Map<string, Session>();
  readonly index = new Map<string, Set<Session>>();
  private timer?: NodeJS.Timeout;
  /** Stateless compaction owns a fresh worker and never submits an inference prompt. */
  async compact(body: JsonObject, principal: string, credential: Credential, signal?: AbortSignal): Promise<CliCompactionResult> {
    if (signal?.aborted) throw new CliCompactionError(new CliBackendError("request_cancelled", "Request cancelled.", 499), undefined, 0);
    body = cliInferenceRequest(body);
    validateCliControls(body);
    const messages = cliMessages(body.messages), system = cliSystem(body.system), tools = cliTools(body.tools);
    // A dangling caller tool must remain outside the resumed CLI transcript:
    // resume otherwise synthesizes an interrupted-tool result. Compact the
    // completed prefix and replay the entire pending suffix byte-for-byte.
    const pending = new Map<string, number>();
    let completedThrough = 0;
    for (let index = 0; index < messages.length; index++) {
      for (const block of messages[index].content) {
        if (block.type === "tool_use") {
          if (messages[index].role !== "assistant" || typeof block.id !== "string" || !block.id || pending.has(block.id)) {
            throw new CliBackendError("invalid_cli_tool_history", "Compaction requires well-formed caller tool history.");
          }
          pending.set(block.id, index);
        } else if (block.type === "tool_result" && (messages[index].role !== "user" || !pending.delete(block.tool_use_id))) {
          throw new CliBackendError("invalid_cli_tool_history", "Compaction requires matching caller tool results.");
        }
      }
      if (messages[index].role === "assistant" && !pending.size) completedThrough = index + 1;
    }
    // Also retain an unanswered user/tool-result suffix. CLI resume otherwise
    // adds "No response requested" after it and compact preserves that helper
    // instead of the caller's latest unfinished task.
    const pivot = completedThrough || (pending.size ? Math.min(...pending.values()) : messages.length);
    const history = messages.slice(0, pivot), tail = messages.slice(pivot);
    if (!history.length) throw new CliBackendError("invalid_cli_tool_history", "Include the conversation before the outstanding tool call.");
    await this.makeRoom(signal);
    const scope = cliHash([principal, upstreamStateScope(this.options.baseUrl, credential), body.model, system.blocks, tools]);
    const session = new Session(scope, body.model, { ...body, system: system.blocks, tools: body.tool_choice?.type === "none" ? [] : tools }, this, history, "", [], true);
    this.sessions.set(session.id, session);
    session.busy = true; // Capacity protects startup as well as the actual compact call.
    const abort = () => session.fail(new CliBackendError("request_cancelled", "Request cancelled.", 499));
    signal?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(() => session.fail(new CliBackendError("cli_compaction_timeout", "CLI compaction timed out.", 504)), this.options.timeoutMs);
    timeout.unref();
    try {
      if (signal?.aborted) { abort(); throw new CliBackendError("request_cancelled", "Request cancelled.", 499); }
      await session.start(credential);
      session.busy = false;
      const result = await session.compact();
      if (!result.compacted || !Array.isArray(result.messages) || !result.messages.length || typeof result.summary !== "string") {
        throw new CliBackendError("cli_compaction_failed", "The CLI did not produce a complete compacted conversation.", 502);
      }
      return { ...result, messages: [...result.messages, ...tail], summary: result.summary };
    } catch (error) {
      session.close();
      const usage = await cliTurnUsage(session.upstream);
      throw new CliCompactionError(error, usage, session.upstream.calls, session.upstream.failure);
    } finally {
      clearTimeout(timeout); signal?.removeEventListener("abort", abort); session.close();
      await session.exited;
    }
  }
  async acquire(body: JsonObject, principal: string, credential: Credential, signal?: AbortSignal): Promise<{
    session: Session; messages: JsonObject[]; detach: () => void;
  }> {
    if (signal?.aborted) throw new CliBackendError("request_cancelled", "Request cancelled.", 499);
    body = cliInferenceRequest(body);
    const messages = cliMessages(body.messages), system = cliSystem(body.system), tools = cliTools(body.tools);
    if ([...messages].reverse().find(message => message.role !== "system")?.role !== "user") {
      throw new CliBackendError("unsupported_cli_prefill", "A CLI caller turn must end in user input, optionally followed by native system context.");
    }
    validateCliControls(body);
    const scope = cliHash([principal, upstreamStateScope(this.options.baseUrl, credential), body.model,
      system.blocks, tools, body.max_tokens, body.thinking ?? null, body.tool_choice ?? null]);
    const origin = cliHash([principal, upstreamStateScope(this.options.baseUrl, credential)]);
    let pivot = messages.length - 1;
    while (pivot >= 0 && messages[pivot].role !== "assistant") pivot--;
    const history = messages.slice(0, pivot + 1), next = messages.slice(pivot + 1);
    const newSystem = next.some(message => message.role === "system");
    let session: Session | undefined;
    let imported = false;
    if (history.length && !newSystem) {
      const key = cliHash([scope, history]);
      const matches = this.index.get(key);
      session = matches && [...matches].find(value => !value.closed && !value.busy);
      if (!session && matches?.size) throw new CliBackendError("cli_session_busy", "Matching CLI conversations already have active requests.", 409);
      if (session) {
        validateNextInput(next, session.pending);
        matches!.delete(session);
        if (!matches!.size) this.index.delete(key);
        session.index = undefined;
      }
    }
    if (!session) {
      imported = history.length > 0 || newSystem;
      if (imported) this.stats.imports++;
      if (!imported) {
      validateNextInput(next, new Set());
      }
      // Pending tools execute in the caller, not in this worker. Once its response is committed, the
      // idle worker is only a history cache; the caller's complete history can import it again.
      await this.makeRoom(signal);
      const retired: { session: Session; historyHash: string; pending: string[] }[] = [];
      if (imported) for (const old of this.sessions.values()) {
        if (old.closed || old.busy || !old.pending.size || old.origin !== origin || !old.historyHash || old.historyLength >= messages.length) continue;
        if (cliHash(messages.slice(0, old.historyLength)) !== old.historyHash) continue;
        const results = messages.slice(old.historyLength).flatMap(message => message.content)
          .filter(block => block.type === "tool_result").map(block => block.tool_use_id);
        if ([...old.pending].every(id => results.includes(id))) retired.push({ session: old, historyHash: old.historyHash, pending: [...old.pending] });
      }
      session = new Session(scope, body.model, { ...body, system: system.blocks, tools: body.tool_choice?.type === "none" ? [] : tools }, this,
        imported ? messages : undefined, origin, retired);
      this.sessions.set(session.id, session);
      session.busy = true;
    }
    const owned = session;
    const abort = () => owned.fail(new CliBackendError("request_cancelled", "Request cancelled.", 499));
    signal?.addEventListener("abort", abort, { once: true });
    const detach = () => signal?.removeEventListener("abort", abort);
    try {
      if (signal?.aborted) { abort(); throw new CliBackendError("request_cancelled", "Request cancelled.", 499); }
      if (!session.child) await session.start(credential);
    } catch (error) { detach(); session.close(); throw error; }
    if (!this.timer) {
      this.timer = setInterval(() => {
        for (const value of this.sessions.values()) {
          if (!value.busy && Date.now() - value.lastUsed > this.options.sessionTtlSeconds * 1000) {
            value.fail(new CliBackendError("cli_session_expired", "The idle CLI session expired.", 409));
          }
        }
      }, 30000);
      this.timer.unref();
    }
    // Native next_user_message refers to CALLER turns. Resume and compaction
    // add SDK helper users: do not let those consume a caller instruction's
    // lifetime. Render active text for this request; omit it only after a real
    // later caller user, while retaining any independent output policy.
    for (const context of session.upstream.nativeSystems ?? []) {
      if (context.message.clear_at !== "next_user_message") { context.wireMessage = context.message; continue; }
      const expired = messages.slice(context.index + 1).some(message => message.role === "user");
      context.wireMessage = !expired ? { ...context.message, clear_at: "never" } :
        context.message.output_config && Object.keys(context.message.output_config as JsonObject).length ?
          { role: "system", content: [], output_config: context.message.output_config } : null;
    }
    try { await session.begin(imported ? [] : next, body.output_config?.effort); }
    catch (error) { detach(); session.fail(error instanceof Error ? error : new Error()); throw error; }
    return { session, messages, detach };
  }
  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const owned = [...this.sessions.values()];
    for (const session of owned) session.fail(new CliBackendError("cli_session_closed", "The CLI backend closed.", 503));
    await Promise.all(owned.map(session => session.exited));
    await this.upstream.close();
  }
}
export type CliLease = Awaited<ReturnType<CliSessions["acquire"]>>;
