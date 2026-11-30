#!/usr/bin/env node
// Container entrypoint. The public image ships only this project's code; third-party CLIs are
// fetched from their official sources on first start into the TOOLS_DIR volume (never baked into
// the image), then reused:
//   - Claude Code CLI          npm @anthropic-ai/claude-code@CLAUDE_CODE_VERSION
//   - Claude Agent SDK worker  npm ci from server/worker/claude/package-lock.json (exact versions)
//   - Antigravity CLI (agy)    manifest -> download -> SHA-512 (fetch-agy.mjs); pin with AGY_URL+AGY_SHA512
// A tool that fails to install is logged and its provider reports itself unavailable; the proxy
// still starts. With arguments (e.g. `claude auth login`, `agy`) the tools are prepared and that
// command runs instead of the server.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const serverDir = resolve(here, "..");
const TOOLS = resolve(process.env.TOOLS_DIR ?? "/tools");
const CLAUDE_CODE_VERSION = process.env.CLAUDE_CODE_VERSION ?? "2.1.322";
const markerFile = join(TOOLS, "installed.json");
const log = (event, extra = {}) => console.error(JSON.stringify({ level: "info", event, ...extra }));
const fail = (event, extra = {}) => console.error(JSON.stringify({ level: "error", event, ...extra }));

const npmEnv = { ...process.env, npm_config_cache: join(process.env.TMPDIR ?? "/tmp", "npm-cache"),
  npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false" };
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { stdio: ["ignore", "ignore", "inherit"], env: npmEnv, ...opts });
const sha256 = file => createHash("sha256").update(readFileSync(file)).digest("hex");

mkdirSync(TOOLS, { recursive: true });
let marker = {};
try { marker = JSON.parse(readFileSync(markerFile, "utf8")); } catch { marker = {}; }
const save = () => writeFileSync(markerFile, JSON.stringify(marker, null, 2));

// 1. Agent SDK worker: copy our worker sources next to their own node_modules.
const workerSrc = join(serverDir, "worker", "claude");
const workerDir = join(TOOLS, "claude-worker");
const lockHash = sha256(join(workerSrc, "package-lock.json"));
mkdirSync(workerDir, { recursive: true });
for (const f of readdirSync(workerSrc).filter(f => f.endsWith(".mjs") && !f.endsWith(".test.mjs") || f.startsWith("package"))) {
  cpSync(join(workerSrc, f), join(workerDir, f));
}
if (marker.worker !== lockHash || !existsSync(join(workerDir, "node_modules"))) {
  log("tools_install", { tool: "claude-worker" });
  const r = run("npm", ["ci", "--omit=dev", "--prefix", workerDir]);
  if (r.status === 0) { marker.worker = lockHash; save(); } else fail("tools_install_failed", { tool: "claude-worker" });
}

// 2. Claude Code CLI.
const claudeDir = join(TOOLS, "claude-code");
const claudeBin = join(claudeDir, "node_modules", ".bin", "claude");
if (marker.claude !== CLAUDE_CODE_VERSION || !existsSync(claudeBin)) {
  log("tools_install", { tool: "claude-code", version: CLAUDE_CODE_VERSION });
  mkdirSync(claudeDir, { recursive: true });
  const r = run("npm", ["install", "--prefix", claudeDir, `@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}`]);
  if (r.status === 0 && existsSync(claudeBin)) { marker.claude = CLAUDE_CODE_VERSION; save(); }
  else fail("tools_install_failed", { tool: "claude-code" });
}

// 3. Antigravity CLI (gemini provider). Skip with SKIP_AGY=true.
const agyDir = join(TOOLS, "agy");
const agyBin = join(agyDir, "agy");
const agyPin = process.env.AGY_SHA512 ? process.env.AGY_SHA512.toLowerCase() : "latest";
if (process.env.SKIP_AGY !== "true" && (!existsSync(agyBin) || (agyPin !== "latest" && marker.agy !== agyPin))) {
  log("tools_install", { tool: "agy", pin: agyPin === "latest" ? "latest" : "sha512" });
  mkdirSync(agyDir, { recursive: true });
  const r = run(process.execPath, [join(here, "fetch-agy.mjs"), agyBin], { stdio: ["ignore", "inherit", "inherit"] });
  if (r.status === 0) { marker.agy = agyPin; save(); } else fail("tools_install_failed", { tool: "agy" });
}

process.env.CLAUDE_CLI_EXECUTABLE ??= claudeBin;
process.env.CLAUDE_CLI_WORKER_PATH ??= join(workerDir, "worker.mjs");
process.env.GEMINI_AGY_BIN ??= agyBin;
process.env.PATH = [join(claudeDir, "node_modules", ".bin"), agyDir, process.env.PATH].join(process.platform === "win32" ? ";" : ":");

const args = process.argv.slice(2);
if (args.length) {
  const r = spawnSync(args[0], args.slice(1), { stdio: "inherit", env: process.env });
  process.exit(r.status ?? 1);
}
process.chdir(serverDir);
await import(pathToFileURL(join(serverDir, "dist", "index.js")).href);
