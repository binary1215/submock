/** Test helpers for the gemini provider (used only by *.test.ts). */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallContext, JsonObject, ProviderCall } from "../../types.js";
import { GeminiProvider, type GeminiOptions } from "./index.js";

export const FAKE_AGY = fileURLToPath(new URL("./fakeAgy.js", import.meta.url));
export const BROKER_SERVER = fileURLToPath(new URL("./brokerServer.js", import.meta.url));

export const tempDir = (prefix = "gemini-test-"): string => mkdtempSync(join(tmpdir(), prefix));

export function makeProvider(overrides: Partial<GeminiOptions> = {}): GeminiProvider {
  const dir = tempDir();
  return new GeminiProvider({
    agyBin: FAKE_AGY,
    home: join(dir, "home"),
    maxSessions: 2,
    maxConcurrent: 1,
    minIntervalMs: 0,
    sessionTtlSeconds: 1800,
    cooldownSeconds: 1800,
    manageSettings: true,
    settingsPath: join(dir, "agy-settings", "settings.json"),
    toolBatchMs: 50,
    killGraceMs: 500,
    ...overrides,
  });
}

let n = 0;
export const ctx = (model = "gemini-test-flash", principal = "p1"): CallContext =>
  ({ requestId: `req_${++n}`, principal, model, signal: new AbortController().signal });

export async function collect(call: ProviderCall): Promise<JsonObject[]> {
  const out: JsonObject[] = [];
  for await (const e of call.events) out.push(e);
  return out;
}

/** Run one turn like front.ts does: iterate, finish(ok) on the terminal event, close. */
export async function turn(p: GeminiProvider, body: JsonObject, c = ctx()): Promise<{ events: JsonObject[]; response: JsonObject }> {
  const call = await p.open(body, c);
  try {
    const events = await collect(call);
    const terminal = events.at(-1)!;
    call.finish(terminal.type !== "response.failed");
    return { events, response: terminal.response };
  } catch (error) {
    call.finish(false, error as Error);
    throw error;
  } finally {
    call.close();
  }
}

export const textOf = (response: JsonObject): string =>
  response.output.filter((i: JsonObject) => i.type === "message").flatMap((i: JsonObject) => i.content.map((c: JsonObject) => c.text)).join("");

/** Parse the fake's "ECHO {...}" reply. */
export const echoOf = (response: JsonObject): JsonObject => JSON.parse(textOf(response).replace(/^ECHO /, ""));

export const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};

export async function waitFor(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise(r => setTimeout(r, 50));
  }
}

export const user = (text: string): JsonObject => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });

export function withEnv(vars: Record<string, string | undefined>): () => void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  return () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
}
