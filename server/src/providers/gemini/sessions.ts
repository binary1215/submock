/**
 * Live agy processes, one per conversation, keyed by principal + model + effort + tools and
 * indexed by the hash of the conversation history the client will send next.
 *
 * Paths for a request (DESIGN.md 5.3):
 *   1   live session idle               -> write the new user turn to the same process
 *   1   live session waiting on tools   -> resolve the pending broker calls with the client's outputs
 *   1.5 stored conversation id          -> spawn `--conversation <id>`, send only the new turn
 *   2   otherwise                       -> spawn fresh; one turn with the serialized history (degraded)
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { ProxyError, type CallContext, type JsonObject, type ProviderCall } from "../../types.js";
import { Broker, type BrokerCall, type BrokerHandle } from "./broker.js";
import { BROKER_SERVER_NAME, classifyFailure, failureError, parseAgyLine, TurnMapper, userTurnLine, type AgyEvent, type FailureKind } from "./events.js";
import { LineSplitter } from "./lines.js";
import { canonicalItem, continuationText, freshText, sha256, splitHistory, type Item, type ParsedRequest, type ToolDef } from "./request.js";

/** How to start agy: `command [...prefixArgs, ...agyArgs]`. `shell` only for Windows .cmd/.bat shims. */
export interface AgyCommand { command: string; prefixArgs: string[]; shell: boolean }

export interface SessionOptions {
  home: string;
  /** Resolved lazily (the binary may be installed after the proxy starts). */
  agy(): AgyCommand;
  brokerServerPath: string;
  maxSessions: number;
  maxConcurrent: number;
  minIntervalMs: number;
  sessionTtlMs: number;
  /** Window to collect parallel broker calls into one client turn. */
  toolBatchMs: number;
  killGraceMs: number;
  sweepIntervalMs: number;
  /** Failure classification hook (cooldown, login state). */
  onFailure(kind: FailureKind): ProxyError;
  onSuccess(): void;
  /** Checked again after waiting for a turn slot. */
  beforeTurn(): void;
}

export type TurnPath = "fresh" | "replayed" | "live" | "tool_resume" | "resumed";

const MAX_LINE = 16 * 1024 * 1024;
const DIAG_LIMIT = 16 * 1024;
const BACKLOG_LIMIT = 10_000;
const CONVERSATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const ENV_ALLOW = new Set(["PATH", "PATHEXT", "HOME", "USERPROFILE", "USER", "USERNAME", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE",
  "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
  "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]);

const cancelled = () => new ProxyError(499, "request_cancelled", "Request cancelled.");

/** Single-consumer async queue of Responses events for one turn. */
class EventQueue {
  private items: JsonObject[] = [];
  private wake?: () => void;
  private error?: Error;
  private done = false;
  push(events: JsonObject[]): void { if (this.done || this.error) return; this.items.push(...events); this.wake?.(); }
  end(): void { this.done = true; this.wake?.(); }
  fail(error: Error): void { if (this.done || this.error) return; this.error = error; this.wake?.(); }
  async *iterate(): AsyncGenerator<JsonObject> {
    for (;;) {
      if (this.items.length) { yield this.items.shift()!; continue; }
      if (this.error) throw this.error;
      if (this.done) return;
      await new Promise<void>(resolve => { this.wake = resolve; });
      this.wake = undefined;
    }
  }
}

/** Concurrency limit plus a minimum interval between turn starts. FIFO; abortable while waiting. */
export class Gate {
  private active = 0;
  private last = -Infinity;
  private readonly waiters: Array<{ resolve: (release: () => void) => void }> = [];
  private timer?: NodeJS.Timeout;
  constructor(private readonly max: number, private readonly intervalMs: number) {}

  acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(cancelled());
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (release: () => void) => { signal.removeEventListener("abort", abort); resolve(release); },
      };
      const abort = () => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(cancelled());
        this.pump();
      };
      signal.addEventListener("abort", abort, { once: true });
      this.waiters.push(waiter);
      this.pump();
    });
  }

  private pump(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    while (this.waiters.length && this.active < this.max) {
      const wait = this.last + this.intervalMs - Date.now();
      if (wait > 0) { this.timer = setTimeout(() => this.pump(), wait); this.timer.unref(); return; }
      const waiter = this.waiters.shift()!;
      this.active++;
      this.last = Date.now();
      let released = false;
      waiter.resolve(() => { if (released) return; released = true; this.active--; this.pump(); });
    }
  }
}

/** history hash -> agy conversation id, persisted (0600) so path 1.5 survives restarts. */
export class ConversationStore {
  private map?: Record<string, { id: string; at: number }>;
  constructor(private readonly file: string, private readonly maxEntries = 2000, private readonly ttlMs = 30 * 24 * 3600 * 1000) {}

  private load(): Record<string, { id: string; at: number }> {
    if (this.map) return this.map;
    this.map = {};
    if (existsSync(this.file)) {
      try {
        const raw = JSON.parse(readFileSync(this.file, "utf8"));
        for (const [k, v] of Object.entries(raw ?? {})) {
          const e = v as JsonObject;
          if (/^[0-9a-f]{64}$/.test(k) && typeof e?.id === "string" && CONVERSATION_ID.test(e.id) && typeof e.at === "number") this.map[k] = { id: e.id, at: e.at };
        }
      } catch { /* corrupt map: start empty */ }
    }
    return this.map;
  }

  get(hash: string): string | undefined {
    const e = this.load()[hash];
    return e && Date.now() - e.at < this.ttlMs ? e.id : undefined;
  }

  save(hash: string, id: string): void {
    if (!CONVERSATION_ID.test(id)) return;
    const map = this.load();
    map[hash] = { id, at: Date.now() };
    const entries = Object.entries(map).filter(([, e]) => Date.now() - e.at < this.ttlMs).sort((a, b) => b[1].at - a[1].at).slice(0, this.maxEntries);
    this.map = Object.fromEntries(entries);
    this.persist();
  }

  delete(hash: string): void {
    const map = this.load();
    if (!(hash in map)) return;
    delete map[hash];
    this.persist();
  }

  private persist(): void {
    try {
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.map), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch { /* best effort: path 1.5 is an optimization */ }
  }
}

interface Turn {
  requestId: string;
  path: TurnPath;
  req: ParsedRequest;
  mapper: TurnMapper;
  queue: EventQueue;
  release: () => void;
  ended?: "result" | "tools";
  failed?: boolean;
  /** Broker calls arrived: later text belongs to the next turn. */
  toolPhase: boolean;
  stats: { builtinToolSteps: number; brokerToolSteps: number; deniedActions: number; subagentSteps: number; brokerCalls: number };
}

type SessionState = "starting" | "reserved" | "running" | "idle" | "awaiting" | "closed";

export class Session {
  readonly id = randomUUID();
  state: SessionState = "starting";
  lastUsed = Date.now();
  historyHash?: string;
  conversationId?: string;
  child?: ChildProcessWithoutNullStreams;
  readonly pending = new Map<string, BrokerCall>();
  private unreported: BrokerCall[] = [];
  private backlog: AgyEvent[] = [];
  private turn?: Turn;
  private broker?: BrokerHandle;
  private dir?: string;
  private diag = "";
  private flushTimer?: NodeJS.Timeout;
  private exitResolve!: () => void;
  readonly exited = new Promise<void>(r => { this.exitResolve = r; });

  constructor(private readonly owner: GeminiSessions, readonly key: string, private readonly tools: ToolDef[]) {}

  get closed(): boolean { return this.state === "closed"; }

  async start(model: string, effort: string | undefined, conversationId: string | undefined): Promise<void> {
    const o = this.owner.options;
    const root = join(resolve(o.home), "sessions");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.dir = join(root, this.id);
    const workspace = join(this.dir, "workspace");
    const tmp = join(this.dir, "tmp");
    mkdirSync(join(workspace, ".agents"), { recursive: true, mode: 0o700 });
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    this.broker = await this.owner.broker.register(this.id, this.tools, call => this.onCall(call));
    if (this.closed) { this.broker.close(); throw cancelled(); }
    const mcpConfig = { mcpServers: { [BROKER_SERVER_NAME]: {
      command: process.execPath,
      args: [o.brokerServerPath],
      env: { BROKER_PORT: String(this.broker.port), BROKER_NONCE: this.broker.nonce, BROKER_SESSION: this.id },
      timeoutSeconds: 86_400,
    } } };
    writeFileSync(join(workspace, ".agents", "mcp_config.json"), JSON.stringify(mcpConfig, null, 2), { mode: 0o600 });

    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && ENV_ALLOW.has(k.toUpperCase())) env[k] = v;
    env.TEMP = tmp; env.TMP = tmp; env.TMPDIR = tmp;
    const agy = o.agy();
    const args = [...agy.prefixArgs, "--input-format", "stream-json", "--output-format", "stream-json", "--sandbox", "--model", model,
      ...(effort ? ["--effort", effort] : []), ...(conversationId ? ["--conversation", conversationId] : [])];
    const child = spawn(agy.shell ? `"${agy.command}"` : agy.command, args, {
      cwd: workspace, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: agy.shell, detached: process.platform !== "win32",
    });
    this.child = child;
    const lines = new LineSplitter(MAX_LINE, line => this.handle(parseAgyLine(line)), () => this.processFailed("failed"));
    child.stdout.on("data", chunk => lines.push(chunk));
    // stderr is kept in memory (bounded) only to classify failures; never logged or returned.
    child.stderr.on("data", chunk => this.addDiag(String(chunk)));
    child.stdin.on("error", () => { /* exit handling reports the failure */ });
    child.on("error", () => {
      this.exitResolve();
      if (!this.closed) { this.failTurn(new ProxyError(503, "gemini_cli_unavailable", "The agy CLI could not be started.")); this.close(); }
    });
    child.on("close", code => {
      lines.stop();
      this.exitResolve();
      this.removeDirectory();
      if (this.closed) return;
      if (this.turn && !this.turn.ended) {
        const kind = classifyFailure(this.diag);
        this.processFailed(kind === "failed" && code === 0 ? "failed" : kind);
      } else this.close();
    });
  }

  private addDiag(text: string): void {
    if (this.diag.length < DIAG_LIMIT) this.diag = (this.diag + text).slice(0, DIAG_LIMIT);
  }

  private processFailed(kind: FailureKind): void {
    if (this.closed) return;
    const error = this.owner.options.onFailure(kind);
    this.failTurn(error);
    this.close();
  }

  /** Start a turn: send a user line, or resolve pending broker calls with the client's outputs. */
  begin(turn: Turn, input: { text: string } | { outputs: Map<string, string> }): void {
    if (this.closed) {
      turn.release();
      turn.queue.fail(new ProxyError(502, "gemini_session_closed", "The gemini session closed before the turn started."));
      return;
    }
    this.turn = turn;
    this.state = "running";
    this.lastUsed = Date.now();
    if ("text" in input) {
      this.child!.stdin.write(userTurnLine(input.text));
    } else {
      for (const [callId, output] of input.outputs) this.pending.get(callId)?.resolve(output);
      this.pending.clear();
    }
    const backlog = this.backlog.splice(0);
    for (const ev of backlog) this.handle(ev);
    if (this.unreported.length && this.turn && !this.turn.ended) { turn.toolPhase = true; this.scheduleFlush(); }
  }

  private handle(ev: AgyEvent): void {
    if (this.closed) return;
    this.lastUsed = Date.now();
    const turn = this.turn && !this.turn.ended ? this.turn : undefined;
    if (ev.kind === "init") { if (ev.conversationId) this.conversationId = ev.conversationId; return; }
    if (ev.kind === "noise") { this.addDiag(ev.text + "\n"); return; }
    if (!turn) {
      if (ev.kind === "result") {
        // The agy run ended while no client turn was active (e.g. it gave up on a pending tool):
        // the live state no longer matches what the client holds.
        if (this.state === "awaiting") this.close();
        return;
      }
      if ((ev.kind === "text" || ev.kind === "message_done") && this.backlog.length < BACKLOG_LIMIT) this.backlog.push(ev);
      return;
    }
    switch (ev.kind) {
      case "text":
        if (turn.toolPhase) { if (this.backlog.length < BACKLOG_LIMIT) this.backlog.push(ev); return; }
        turn.queue.push(turn.mapper.text(ev.delta));
        return;
      case "message_done":
        if (!turn.toolPhase) turn.queue.push(turn.mapper.endMessage());
        return;
      case "tool_step":
        if (!ev.done) { if (ev.builtin) turn.stats.builtinToolSteps++; else turn.stats.brokerToolSteps++; }
        return;
      case "subagent":
        turn.stats.subagentSteps++;
        return;
      case "result": {
        turn.stats.deniedActions += ev.denied;
        if (ev.conversationId) this.conversationId = ev.conversationId;
        let events: JsonObject[];
        try { events = turn.mapper.result(ev); } catch (error) {
          let kind = (error as { failureKind?: FailureKind }).failureKind ?? "failed";
          // agy may put the reason (e.g. a 429) only on stderr and a generic message in the result.
          if (kind === "failed") kind = classifyFailure(this.diag);
          this.failTurn(this.owner.options.onFailure(kind));
          this.close();
          return;
        }
        this.owner.options.onSuccess();
        turn.queue.push(events);
        this.endTurn(turn, "result");
        return;
      }
      default:
        return;
    }
  }

  private onCall(call: BrokerCall): void {
    if (this.closed) { call.reject("The session closed."); return; }
    this.unreported.push(call);
    const turn = this.turn;
    if (this.state === "running" && turn && !turn.ended) { turn.toolPhase = true; this.scheduleFlush(); }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = undefined; this.flushCalls(); }, this.owner.options.toolBatchMs);
  }

  private flushCalls(): void {
    const turn = this.turn;
    if (this.closed || !turn || turn.ended || !this.unreported.length) return;
    const calls = this.unreported.splice(0);
    for (const c of calls) this.pending.set(c.callId, c);
    turn.stats.brokerCalls += calls.length;
    turn.queue.push(turn.mapper.functionCalls(calls.map(c => ({ callId: c.callId, name: c.name, arguments: c.arguments }))));
    this.endTurn(turn, "tools");
  }

  private endTurn(turn: Turn, how: "result" | "tools"): void {
    turn.ended = how;
    this.state = how === "tools" ? "awaiting" : "idle";
    this.lastUsed = Date.now();
    turn.release();
    turn.queue.end();
    this.logTurn(turn, "success");
    this.turn = undefined;
    // Diagnostics of a finished run must not classify a later turn's failure.
    if (how === "result") this.diag = "";
  }

  private failTurn(error: Error): void {
    const turn = this.turn;
    if (!turn || turn.ended) return;
    turn.ended = "result";
    turn.failed = true;
    turn.release();
    turn.queue.fail(error);
    this.logTurn(turn, error instanceof ProxyError ? error.code : "error");
    this.turn = undefined;
  }

  private logTurn(turn: Turn, outcome: string): void {
    // Metadata only: never prompts, outputs, tokens or raw agy output.
    const history = turn.path === "tool_resume" ? "live" : turn.path;
    console.error(JSON.stringify({ level: "info", event: "gemini_turn", id: turn.requestId, session: this.id.slice(0, 8), path: turn.path, history,
      outcome, ended: turn.ended, ...turn.stats }));
  }

  /** The client accepted the turn: index the session under the history the client will send next. */
  commit(turn: Turn): void {
    if (this.closed || turn.failed || !turn.ended) return;
    const outputs = turn.mapper.output.map(canonicalItem).filter((i): i is Item => i !== undefined);
    const hash = sha256([this.key, turn.req.instructions, [...turn.req.items, ...outputs]]);
    if (this.historyHash) this.owner.index.delete(this.historyHash);
    this.historyHash = hash;
    this.owner.index.set(hash, this);
    // Never store a conversation that ended waiting on a tool: its stored state has a dangling call.
    if (turn.ended === "result" && this.conversationId) this.owner.conversations.save(hash, this.conversationId);
  }

  close(reason = "The gemini session closed."): void {
    if (this.closed) return;
    this.state = "closed";
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.failTurn(new ProxyError(502, "gemini_session_closed", reason));
    this.broker?.close();
    for (const c of this.unreported.splice(0)) c.reject("The session closed.");
    this.pending.clear();
    this.owner.forget(this);
    const child = this.child;
    if (!child) { this.removeDirectory(); this.exitResolve(); return; }
    if (child.exitCode !== null || child.signalCode !== null) return;
    // Kill the tree first: ending stdin first could let agy exit and orphan its children (MCP
    // servers) before taskkill /T can walk the tree on Windows. agy persists a conversation when a
    // turn completes, so an idle session loses nothing.
    killTree(child, this.owner.options.killGraceMs);
  }

  private removeDirectory(): void {
    if (!this.dir) return;
    const root = resolve(this.owner.options.home, "sessions");
    const target = resolve(this.dir);
    if (target.startsWith(root + sep) && target !== root) {
      try { rmSync(target, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

/** Kill a process and its descendants (process group on POSIX, taskkill /T on Windows). */
export function killTree(child: ChildProcessWithoutNullStreams, graceMs: number): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    try { spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {}); } catch { /* gone */ }
    return;
  }
  try { process.kill(-pid, "SIGTERM"); } catch { /* group gone */ }
  const force = setTimeout(() => { try { process.kill(-pid, "SIGKILL"); } catch { /* group gone */ } }, graceMs);
  force.unref();
}

export class GeminiSessions {
  readonly broker = new Broker();
  readonly sessions = new Map<string, Session>();
  readonly index = new Map<string, Session>();
  readonly conversations: ConversationStore;
  private readonly gate: Gate;
  private timer?: NodeJS.Timeout;

  constructor(readonly options: SessionOptions) {
    mkdirSync(resolve(options.home), { recursive: true, mode: 0o700 });
    this.conversations = new ConversationStore(join(resolve(options.home), "conversations.json"));
    this.gate = new Gate(options.maxConcurrent, options.minIntervalMs);
  }

  forget(session: Session): void {
    this.sessions.delete(session.id);
    if (session.historyHash && this.index.get(session.historyHash) === session) this.index.delete(session.historyHash);
  }

  private sweep(): void {
    const now = Date.now();
    for (const s of [...this.sessions.values()]) {
      if ((s.state === "idle" || s.state === "awaiting") && now - s.lastUsed > this.options.sessionTtlMs) s.close("The idle gemini session expired.");
    }
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.sweep(), this.options.sweepIntervalMs);
    this.timer.unref();
  }

  private makeRoom(): void {
    const live = [...this.sessions.values()].filter(s => !s.closed);
    if (live.length < this.options.maxSessions) return;
    const victim = live.filter(s => s.state === "idle").sort((a, b) => a.lastUsed - b.lastUsed)[0]
      ?? live.filter(s => s.state === "awaiting").sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (!victim) throw new ProxyError(503, "gemini_capacity", "All gemini sessions are busy.");
    victim.close("Evicted to make room for another conversation.");
  }

  async open(req: ParsedRequest, ctx: CallContext): Promise<ProviderCall> {
    const key = sha256(["gemini", ctx.principal, req.model, req.effort ?? null, req.tools]);
    const { history, next } = splitHistory(req.items);
    if (!next.length) throw new ProxyError(400, "invalid_input", "input must end with new user input or tool outputs.");
    const outputs = next.filter((i): i is Extract<Item, { kind: "output" }> => i.kind === "output");
    const historyHash = history.length ? sha256([key, req.instructions, history]) : undefined;

    let session: Session | undefined;
    let path: TurnPath | undefined;
    let input: { text: string } | { outputs: Map<string, string> } | undefined;
    let conversationId: string | undefined;
    let restore: SessionState | undefined;

    if (historyHash) {
      const live = this.index.get(historyHash);
      if (live && !live.closed) {
        if (live.state === "running" || live.state === "reserved" || live.state === "starting") {
          throw new ProxyError(409, "gemini_session_busy", "This conversation already has an active request.");
        }
        const pendingIds = [...live.pending.keys()];
        if (live.state === "awaiting" && outputs.length === next.length && outputs.length === pendingIds.length
          && new Set(outputs.map(o => o.callId)).size === pendingIds.length && outputs.every(o => live.pending.has(o.callId))) {
          path = "tool_resume";
          input = { outputs: new Map(outputs.map(o => [o.callId, o.output])) };
        } else if (live.state === "idle" && !outputs.length) {
          path = "live";
          input = { text: continuationText(next) };
        }
        if (path) {
          session = live;
          restore = live.state;
          live.state = "reserved";
          this.index.delete(historyHash);
        }
      }
      if (!path && !outputs.length) {
        conversationId = this.conversations.get(historyHash);
        if (conversationId) { path = "resumed"; input = { text: continuationText(next) }; }
      }
    }
    if (!path) {
      const fresh = freshText(req.instructions, req.items);
      path = fresh.replayed ? "replayed" : "fresh";
      input = { text: fresh.text };
    }

    let release: (() => void) | undefined;
    try {
      release = await this.gate.acquire(ctx.signal);
      this.options.beforeTurn();
      if (!session) {
        this.makeRoom();
        session = new Session(this, key, req.tools);
        this.sessions.set(session.id, session);
        session.state = "reserved";
        this.ensureTimer();
        await session.start(req.model, req.effort, conversationId);
      } else if (session.closed) {
        throw new ProxyError(409, "gemini_session_closed", "The conversation's session closed; retry the request.");
      }
    } catch (error) {
      release?.();
      if (session && restore && !session.closed) {
        session.state = restore;
        if (historyHash) this.index.set(historyHash, session);
      } else if (session && !restore) session.close();
      throw error;
    }

    const turn: Turn = {
      requestId: ctx.requestId, path, req, mapper: new TurnMapper(req.model), queue: new EventQueue(), release: release!,
      toolPhase: false, stats: { builtinToolSteps: 0, brokerToolSteps: 0, deniedActions: 0, subagentSteps: 0, brokerCalls: 0 },
    };
    const owned = session;
    const abort = () => owned.close("Request cancelled.");
    ctx.signal.addEventListener("abort", abort, { once: true });
    owned.begin(turn, input!);
    const store = this.conversations;
    let done = false;
    return {
      events: (async function* () {
        try { yield* turn.queue.iterate(); } catch (error) {
          // A failed resume is not retried with the same id (no automatic retries); the next request replays.
          if (path === "resumed" && historyHash) store.delete(historyHash);
          throw error;
        }
      })(),
      finish: (ok: boolean) => {
        if (done) return;
        done = true;
        ctx.signal.removeEventListener("abort", abort);
        if (ok) owned.commit(turn); else owned.close("The client turn did not complete.");
      },
      close: () => {
        ctx.signal.removeEventListener("abort", abort);
        if (!turn.ended) owned.close("Request ended before the turn completed.");
      },
    };
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const all = [...this.sessions.values()];
    for (const s of all) s.close("The gemini provider is shutting down.");
    await Promise.all(all.map(s => s.exited));
    await this.broker.close();
  }
}
