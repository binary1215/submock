import { spawn } from "node:child_process";
import type { ClaudeEnv } from "./env.js";

/**
 * CLI-login mode only: run the refresh helper once a minute. The helper invokes only the official
 * `claude auth status`, which refreshes a near-expiry token; no model call is made here.
 * Output is discarded, never logged.
 */
export function startAuthRefreshScheduler(env: ClaudeEnv): () => void {
  if (!env.autoRefresh || !env.refreshCommand.length) return () => {};
  let running = false;
  let stopped = false;
  let activeStop: (() => void) | undefined;
  const tick = () => {
    if (running || stopped) return;
    running = true;
    const [command, ...args] = env.refreshCommand;
    const child = spawn(command, args, { stdio: "ignore", detached: process.platform !== "win32", windowsHide: true,
      env: { ...process.env, CLAUDE_CONFIG_DIR: env.configDir } });
    let forcedKill: NodeJS.Timeout | undefined;
    const kill = (signal: NodeJS.Signals) => {
      try { if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch { /* exited */ }
    };
    activeStop = () => { kill("SIGTERM"); forcedKill = setTimeout(() => kill("SIGKILL"), 1000); };
    const timeout = setTimeout(() => { kill("SIGTERM"); forcedKill = setTimeout(() => kill("SIGKILL"), 1000); }, 75_000);
    let settled = false;
    const finished = () => { if (settled) return; settled = true; running = false; activeStop = undefined;
      clearTimeout(timeout); if (forcedKill) clearTimeout(forcedKill); };
    child.once("error", finished);
    child.once("close", finished);
  };
  tick();
  const timer = setInterval(tick, 60_000);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); activeStop?.(); };
}
