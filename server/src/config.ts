import { join, resolve } from "node:path";

const int = (name: string, fallback: number, min: number, max: number): number => {
  const raw = process.env[name];
  const value = raw === undefined || raw === "" ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer in [${min}, ${max}]`);
  return value;
};

/** Process configuration. Secrets come only from the environment and are never logged. */
export function loadConfig() {
  const dataDir = resolve(process.env.DATA_DIR ?? "./data");
  return {
    host: process.env.HOST ?? "127.0.0.1",
    port: int("PORT", 8080, 1, 65535),
    apiKeys: (process.env.PROXY_API_KEYS ?? "").split(","),
    stateKey: process.env.STATE_KEY ?? "",
    stateTtlSeconds: int("STATE_TTL_SECONDS", 7 * 24 * 3600, 60, 30 * 24 * 3600),
    timeoutMs: int("UPSTREAM_TIMEOUT_MS", 600_000, 1_000, 3_600_000),
    registryPath: resolve(process.env.REGISTRY_PATH ?? "../registry/models.toml"),
    /** Opt-in providers that are disabled in the registry (e.g. ENABLE_PROVIDERS=gemini). */
    enableProviders: (process.env.ENABLE_PROVIDERS ?? "").split(",").map(s => s.trim()).filter(Boolean),
    dataDir,
    breakerFile: join(dataDir, "blocked-providers.json"),
  };
}

export type Config = ReturnType<typeof loadConfig>;
