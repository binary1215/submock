import { tmpdir, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Claude provider settings. All are read here, from CLAUDE_* variables, never from shared config. */
export interface ClaudeEnv {
  /** "configured": CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY. "claude_cli": official CLI login volume. */
  authSource: "configured" | "claude_cli";
  configDir: string;
  autoRefresh: boolean;
  /** Bounded async wait for an in-flight CLI token refresh before forwarding a model call. */
  refreshWaitMs: number;
  /** Command (argv) the refresh scheduler runs every minute in CLI-login mode. */
  refreshCommand: string[];
  baseUrl: string;
  workerPath: string;
  runtimeDir: string;
  sessionTtlSeconds: number;
  maxSessions: number;
  capacityWaitMs?: number;
  autoCompactWindow?: number;
  cliExecutable?: string;
}

const int = (name: string, fallback: number, min: number, max: number): number => {
  const raw = process.env[name];
  const value = raw === undefined || raw === "" ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer in [${min}, ${max}]`);
  return value;
};

const here = dirname(fileURLToPath(import.meta.url));

export function loadClaudeEnv(): ClaudeEnv {
  const authSource = process.env.CLAUDE_AUTH_SOURCE || "configured";
  if (authSource !== "configured" && authSource !== "claude_cli") throw new Error("CLAUDE_AUTH_SOURCE must be configured or claude_cli");
  const autoRefresh = process.env.CLAUDE_AUTH_AUTO_REFRESH === "true";
  if (autoRefresh && authSource !== "claude_cli") throw new Error("CLAUDE_AUTH_AUTO_REFRESH requires CLAUDE_AUTH_SOURCE=claude_cli");
  const baseUrl = process.env.CLAUDE_UPSTREAM_BASE_URL || "https://api.anthropic.com";
  const url = new URL(baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("CLAUDE_UPSTREAM_BASE_URL must be a plain http(s) URL");
  }
  const window = process.env.CLAUDE_CLI_AUTO_COMPACT_WINDOW ? int("CLAUDE_CLI_AUTO_COMPACT_WINDOW", 0, 100_000, 1_000_000) : undefined;
  // dist/providers/claude -> server/worker/claude
  const defaultWorker = resolve(here, "../../../worker/claude/worker.mjs");
  const refreshCommand = process.env.CLAUDE_AUTH_REFRESH_COMMAND
    ? process.env.CLAUDE_AUTH_REFRESH_COMMAND.split(" ").filter(Boolean)
    : [process.execPath, join(here, "authCommand.js"), "refresh"];
  return {
    authSource,
    configDir: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
    autoRefresh,
    refreshWaitMs: int("CLAUDE_AUTH_REFRESH_WAIT_MS", 15_000, 0, 75_000),
    refreshCommand,
    baseUrl,
    workerPath: resolve(process.env.CLAUDE_CLI_WORKER_PATH || defaultWorker),
    runtimeDir: resolve(process.env.CLAUDE_CLI_RUNTIME_DIR || join(tmpdir(), "claude-proxy-cli")),
    sessionTtlSeconds: int("CLAUDE_CLI_SESSION_TTL_SECONDS", 3600, 60, 7 * 24 * 3600),
    maxSessions: int("CLAUDE_CLI_MAX_SESSIONS", 8, 1, 256),
    capacityWaitMs: int("CLAUDE_CLI_CAPACITY_WAIT_MS", 30_000, 0, 600_000),
    ...(window ? { autoCompactWindow: window } : {}),
    ...(process.env.CLAUDE_CLI_EXECUTABLE ? { cliExecutable: resolve(process.env.CLAUDE_CLI_EXECUTABLE) } : {}),
  };
}
