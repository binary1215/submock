import { readFileSync } from "node:fs";
import { parse } from "smol-toml";
import type { Protocol } from "./types.js";

export interface ModelRoute {
  /** Name the client sends. */
  alias: string;
  /** Provider id (claude | chatgpt | grok | gemini). */
  provider: string;
  /** Model id the provider receives. */
  model: string;
  /** Present when the legacy alias pins one client protocol (e.g. "-claude" = messages). */
  protocol?: Protocol;
}

export interface Registry {
  routes: Map<string, ModelRoute>;
  enabledProviders: Set<string>;
  list(): ModelRoute[];
}

interface RawProvider { enabled?: boolean; kind?: string }
interface RawModel { id: string; provider: string; enabled?: boolean; fast?: boolean }

/**
 * Load registry/models.toml. Every model is reachable on both client protocols under its plain id.
 * Legacy aliases stay routable: "<id>-claude" / "<id>-codex" for Claude, "<id>-fast" for ChatGPT.
 */
export function loadRegistry(path: string, overrides: Record<string, boolean> = {}): Registry {
  const raw = parse(readFileSync(path, "utf8")) as { providers?: Record<string, RawProvider>; models?: RawModel[] };
  const providers = raw.providers ?? {};
  const enabledProviders = new Set(
    Object.entries(providers)
      .filter(([id, p]) => overrides[id] ?? (p.enabled ?? true))
      .map(([id]) => id),
  );
  const routes = new Map<string, ModelRoute>();
  const add = (route: ModelRoute) => {
    if (routes.has(route.alias)) throw new Error(`duplicate model alias ${route.alias}`);
    routes.set(route.alias, route);
  };
  for (const m of raw.models ?? []) {
    if (!providers[m.provider]) throw new Error(`${m.id}: unknown provider ${m.provider}`);
    if (!enabledProviders.has(m.provider) || m.enabled === false) continue;
    add({ alias: m.id, provider: m.provider, model: m.id });
    if (m.provider === "claude") {
      add({ alias: `${m.id}-claude`, provider: m.provider, model: m.id, protocol: "messages" });
      add({ alias: `${m.id}-codex`, provider: m.provider, model: m.id, protocol: "responses" });
    }
    if (m.fast) add({ alias: `${m.id}-fast`, provider: m.provider, model: `${m.id}-fast` });
  }
  return { routes, enabledProviders, list: () => [...routes.values()] };
}
