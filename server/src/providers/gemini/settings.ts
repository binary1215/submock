/**
 * Locked-down agy permission policy. agy's own tools must be unable to act: everything except the
 * proxy's broker MCP server is denied (Deny > Ask > Allow), `toolPermission: "strict"` makes any
 * other action need approval, which headless mode soft-denies.
 *
 * Reads are denied everywhere (a superset of "outside the workspace"): the session workspace is
 * empty apart from its MCP config, so agy never needs read_file.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { JsonObject } from "../../types.js";
import { BROKER_SERVER_NAME } from "./events.js";

export const REQUIRED_DENY = [
  "write_file(*)",
  "read_file(*)",
  "read_url(*)",
  "execute_url(*)",
  "command(regex:.*)",
  "unsandboxed",
] as const;
export const REQUIRED_ALLOW = [`mcp(${BROKER_SERVER_NAME}/*)`] as const;

export const defaultSettingsPath = (): string => join(homedir(), ".gemini", "antigravity-cli", "settings.json");

export interface PolicyCheck { ok: boolean; problems: string[] }

const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Does a parsed settings.json carry the required policy (and allow nothing beyond the broker)? */
export function checkPolicy(settings: unknown): PolicyCheck {
  const problems: string[] = [];
  const s = (settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {}) as JsonObject;
  if (s.toolPermission !== "strict") problems.push("toolPermission is not \"strict\"");
  const perms = (s.permissions && typeof s.permissions === "object" ? s.permissions : {}) as JsonObject;
  const deny = new Set(list(perms.deny));
  for (const rule of REQUIRED_DENY) if (!deny.has(rule)) problems.push(`missing deny rule ${rule}`);
  const allow = list(perms.allow);
  for (const rule of REQUIRED_ALLOW) if (!allow.includes(rule)) problems.push(`missing allow rule ${rule}`);
  const extra = allow.filter(rule => !(REQUIRED_ALLOW as readonly string[]).includes(rule));
  if (extra.length) problems.push(`unexpected allow rules (${extra.length})`);
  return { ok: problems.length === 0, problems };
}

/**
 * Merge the policy into existing settings, preserving unrelated keys. The allow list is replaced
 * (any other allow rule would let agy act); deny and ask lists keep their existing entries.
 */
export function mergePolicy(existing: JsonObject): JsonObject {
  const perms = (existing.permissions && typeof existing.permissions === "object" && !Array.isArray(existing.permissions)
    ? existing.permissions : {}) as JsonObject;
  const deny = [...list(perms.deny)];
  for (const rule of REQUIRED_DENY) if (!deny.includes(rule)) deny.push(rule);
  return { ...existing, toolPermission: "strict", permissions: { ...perms, allow: [...REQUIRED_ALLOW], deny } };
}

export function readSettings(path: string): { exists: boolean; value?: JsonObject; invalid?: boolean } {
  if (!existsSync(path)) return { exists: false };
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return { exists: true, invalid: true };
    return { exists: true, value };
  } catch { return { exists: true, invalid: true }; }
}

/** Check the policy at `path` without changing anything. */
export function policyStatus(path: string): PolicyCheck {
  const read = readSettings(path);
  if (!read.exists) return { ok: false, problems: ["agy settings.json not found"] };
  if (read.invalid) return { ok: false, problems: ["agy settings.json is not a JSON object"] };
  return checkPolicy(read.value);
}

/** Write the merged policy (atomic rename, 0600). Refuses to overwrite an unparsable file. */
export function writeManagedSettings(path: string): PolicyCheck {
  const read = readSettings(path);
  if (read.invalid) return { ok: false, problems: ["agy settings.json is not valid JSON; refusing to overwrite it"] };
  const merged = mergePolicy(read.value ?? {});
  if (read.value && JSON.stringify(merged) === JSON.stringify(read.value)) return checkPolicy(merged);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
  return checkPolicy(merged);
}
