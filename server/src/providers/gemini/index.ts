/**
 * Gemini provider: Google Antigravity subscription through the official `agy` CLI in headless
 * stream-json mode (DESIGN.md 5.3, option 2). OPT-IN and HIGH RISK: Antigravity terms (section 6)
 * forbid third-party software accessing the service; use a dedicated account.
 *
 * The proxy never executes tools. agy's own tools are denied by a locked-down settings.json
 * policy (settings.ts); client tools are relayed through a broker MCP server (broker.ts,
 * brokerServer.ts) whose calls end the client turn with a `function_call` item and resume the same
 * live agy process when the client's `function_call_output` arrives (sessions.ts).
 *
 * Environment (read when the provider is created):
 *   GEMINI_AGY_BIN              agy binary (default `agy` on PATH; a .js/.mjs file runs with this Node)
 *   GEMINI_HOME                 workspaces, tmp dirs, conversations.json (default `${DATA_DIR}/gemini`)
 *   GEMINI_MAX_SESSIONS         live agy processes (default 6; idle sessions send no requests)
 *   GEMINI_MAX_CONCURRENT       active turns (default 1)
 *   GEMINI_MIN_INTERVAL_MS      minimum gap between turn starts (default 3000)
 *   GEMINI_SESSION_TTL_SECONDS  idle session lifetime (default 1800)
 *   GEMINI_COOLDOWN_SECONDS     pause after any 429/RESOURCE_EXHAUSTED (default 1800; no automatic retry)
 *   GEMINI_MANAGE_SETTINGS      true: write the locked-down policy into agy's settings.json (default false)
 *   GEMINI_SETTINGS_PATH        agy settings.json (default ~/.gemini/antigravity-cli/settings.json)
 *
 * Never logs prompts, outputs, tokens or raw agy stdout/stderr.
 */
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../../config.js";
import { ProxyError, type AuthStatus, type CallContext, type JsonObject, type Provider, type ProviderCall } from "../../types.js";
import { failureError, type FailureKind } from "./events.js";
import { parseRequest } from "./request.js";
import { GeminiSessions, type AgyCommand } from "./sessions.js";
import { defaultSettingsPath, policyStatus, writeManagedSettings, type PolicyCheck } from "./settings.js";


const LOGIN_RECHECK_MS = 5 * 60_000;
export interface GeminiOptions {
  agyBin: string;
  home: string;
  maxSessions: number;
  maxConcurrent: number;
  minIntervalMs: number;
  sessionTtlSeconds: number;
  cooldownSeconds: number;
  manageSettings: boolean;
  settingsPath: string;
  toolBatchMs?: number;
  killGraceMs?: number;
  sweepIntervalMs?: number;
  brokerServerPath?: string;
  now?: () => number;
}

const isFile = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } };

/** Locate agy without executing it. Windows honors PATHEXT; .cmd/.bat shims need a shell. */
export function resolveAgy(bin: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): AgyCommand | undefined {
  const win = platform === "win32";
  const pathVar = Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
  const bases = isAbsolute(bin) || /[\\/]/.test(bin) ? [resolve(bin)] : pathVar.split(delimiter).filter(Boolean).map(dir => join(dir, bin));
  const exts = win ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)] : [""];
  for (const base of bases) {
    for (const ext of exts) {
      const file = base + ext;
      if (!isFile(file)) continue;
      if (/\.(c|m)?js$/i.test(file)) return { command: process.execPath, prefixArgs: [file], shell: false };
      if (win) {
        if (!/\.(exe|com|cmd|bat)$/i.test(file)) continue;
        return { command: file, prefixArgs: [], shell: /\.(cmd|bat)$/i.test(file) };
      }
      try { accessSync(file, constants.X_OK); } catch { continue; }
      return { command: file, prefixArgs: [], shell: false };
    }
  }
  return undefined;
}

export class GeminiProvider implements Provider {
  readonly id = "gemini";
  readonly protocol = "responses" as const;
  readonly sessions: GeminiSessions;
  private cooldownUntil = 0;
  /** When agy last reported it is not logged in; requests are refused locally for a while, then re-tried once. */
  private loginRequiredAt = 0;
  private version?: Promise<string | undefined>;
  private readonly now: () => number;
  private readonly cooldownFile: string;

  constructor(readonly options: GeminiOptions) {
    this.now = options.now ?? Date.now;
    mkdirSync(resolve(options.home), { recursive: true, mode: 0o700 });
    this.cooldownFile = join(resolve(options.home), "cooldown.json");
    if (existsSync(this.cooldownFile)) {
      try { const until = Number(JSON.parse(readFileSync(this.cooldownFile, "utf8")).until); if (Number.isFinite(until)) this.cooldownUntil = until; } catch { /* ignore */ }
    }
    this.sessions = new GeminiSessions({
      home: options.home,
      agy: () => {
        const agy = resolveAgy(options.agyBin);
        if (!agy) throw new ProxyError(503, "gemini_cli_unavailable", "The agy CLI was not found (GEMINI_AGY_BIN).");
        return agy;
      },
      brokerServerPath: options.brokerServerPath ?? fileURLToPath(new URL("./brokerServer.js", import.meta.url)),
      maxSessions: options.maxSessions,
      maxConcurrent: options.maxConcurrent,
      minIntervalMs: options.minIntervalMs,
      sessionTtlMs: options.sessionTtlSeconds * 1000,
      toolBatchMs: options.toolBatchMs ?? 250,
      killGraceMs: options.killGraceMs ?? 3000,
      sweepIntervalMs: options.sweepIntervalMs ?? Math.min(30_000, Math.max(1000, options.sessionTtlSeconds * 500)),
      onFailure: kind => this.onFailure(kind),
      onSuccess: () => { this.loginRequiredAt = 0; },
      beforeTurn: () => this.checkCooldown(),
    });
  }

  private onFailure(kind: FailureKind): ProxyError {
    if (kind === "rate_limited") {
      this.cooldownUntil = this.now() + this.options.cooldownSeconds * 1000;
      try { writeFileSync(this.cooldownFile, JSON.stringify({ until: this.cooldownUntil }), { mode: 0o600 }); } catch { /* in-memory still applies */ }
      console.error(JSON.stringify({ level: "warn", event: "gemini_cooldown", until: new Date(this.cooldownUntil).toISOString() }));
    } else if (kind === "login") this.loginRequiredAt = this.now();
    return failureError(kind, kind === "rate_limited" ? this.options.cooldownSeconds : undefined);
  }

  private checkCooldown(): void {
    const left = this.cooldownUntil - this.now();
    if (left > 0) {
      throw new ProxyError(503, "gemini_cooling_down", `The gemini provider is paused after a rate limit; retry in about ${Math.ceil(left / 60_000)} minute(s).`);
    }
  }

  private policy(): PolicyCheck {
    return this.options.manageSettings ? writeManagedSettings(this.options.settingsPath) : policyStatus(this.options.settingsPath);
  }

  private agyVersion(agy: AgyCommand): Promise<string | undefined> {
    this.version ??= new Promise(done => {
      try {
        execFile(agy.shell ? `"${agy.command}"` : agy.command, [...agy.prefixArgs, "--version"],
          { timeout: 5000, windowsHide: true, shell: agy.shell, maxBuffer: 64 * 1024 },
          (error, stdout) => done(error ? undefined : String(stdout).split(/\r?\n/)[0].replace(/[^\w .+-]/g, "").slice(0, 64) || undefined));
      } catch { done(undefined); }
    });
    return this.version;
  }

  /** Local readiness only: binary present (`--version`, cached), policy present, cooldown. No model call. */
  async status(): Promise<AuthStatus> {
    const agy = resolveAgy(this.options.agyBin);
    if (!agy) return { state: "error", detail: "agy binary not found (set GEMINI_AGY_BIN or install agy on PATH)." };
    const version = await this.agyVersion(agy);
    let policy: PolicyCheck;
    try { policy = this.policy(); } catch { policy = { ok: false, problems: ["agy settings.json could not be written"] }; }
    if (!policy.ok) return { state: "error", detail: `agy permission policy not in place: ${policy.problems.join("; ")}` };
    const left = this.cooldownUntil - this.now();
    if (left > 0) return { state: "error", detail: `Cooling down after a rate limit until ${new Date(this.cooldownUntil).toISOString()}.` };
    // Re-check after LOGIN_RECHECK_MS so a later `agy` login is picked up without a restart.
    if (this.loginRequiredAt && this.now() - this.loginRequiredAt < LOGIN_RECHECK_MS) {
      return { state: "login_required", detail: "agy reported that it is not logged in." };
    }
    return { state: "ready", detail: version ? `agy ${version}` : "agy found" };
  }

  async open(body: JsonObject, ctx: CallContext): Promise<ProviderCall> {
    this.checkCooldown();
    const req = parseRequest(body, ctx.model);
    let policy: PolicyCheck;
    try { policy = this.policy(); } catch { policy = { ok: false, problems: [] }; }
    if (!policy.ok) {
      // Fail closed: without the deny policy agy's own tools could act on this host.
      throw new ProxyError(503, "gemini_policy_missing", "The agy permission policy is not in place (see GEMINI_MANAGE_SETTINGS).");
    }
    if (req.omitted.length || req.toolsDropped) {
      console.error(JSON.stringify({ level: "info", event: "gemini_params_omitted", id: ctx.requestId, params: req.omitted, tools_dropped: req.toolsDropped }));
    }
    return this.sessions.open(req, ctx);
  }

  async shutdown(): Promise<void> {
    await this.sessions.close();
  }
}

const env = (name: string): string | undefined => {
  const v = process.env[name];
  return v === undefined || v.trim() === "" ? undefined : v.trim();
};

const int = (name: string, fallback: number, min: number, max: number): number => {
  const raw = env(name);
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer in [${min}, ${max}]`);
  return value;
};

export function optionsFromEnv(config: Pick<Config, "dataDir">): GeminiOptions {
  const manage = (env("GEMINI_MANAGE_SETTINGS") ?? "false").toLowerCase();
  if (!["true", "false", "1", "0"].includes(manage)) throw new Error("GEMINI_MANAGE_SETTINGS must be true or false");
  return {
    agyBin: env("GEMINI_AGY_BIN") ?? "agy",
    home: resolve(env("GEMINI_HOME") ?? join(config.dataDir, "gemini")),
    maxSessions: int("GEMINI_MAX_SESSIONS", 6, 1, 64),
    maxConcurrent: int("GEMINI_MAX_CONCURRENT", 1, 1, 16),
    minIntervalMs: int("GEMINI_MIN_INTERVAL_MS", 3000, 0, 3_600_000),
    sessionTtlSeconds: int("GEMINI_SESSION_TTL_SECONDS", 1800, 1, 7 * 24 * 3600),
    cooldownSeconds: int("GEMINI_COOLDOWN_SECONDS", 1800, 0, 7 * 24 * 3600),
    manageSettings: manage === "true" || manage === "1",
    settingsPath: env("GEMINI_SETTINGS_PATH") ?? defaultSettingsPath(),
  };
}

export function create(config: Config): Provider {
  return new GeminiProvider(optionsFromEnv(config));
}
