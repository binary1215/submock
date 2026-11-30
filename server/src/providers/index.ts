import type { Config } from "../config.js";
import type { Provider } from "../types.js";

/**
 * Provider factories. Each driver module exports `create(config): Provider` and is loaded only
 * when its provider is enabled in the registry, so a disabled provider costs nothing at runtime.
 */
const factories: Record<string, () => Promise<{ create(config: Config): Provider | Promise<Provider> }>> = {
  claude: () => import("./claude/index.js"),
  chatgpt: () => import("./chatgpt/index.js"),
  grok: () => import("./grok/index.js"),
  gemini: () => import("./gemini/index.js"),
};

export async function createProviders(enabled: Set<string>, config: Config): Promise<Map<string, Provider>> {
  const out = new Map<string, Provider>();
  for (const id of enabled) {
    const factory = factories[id];
    if (!factory) {
      console.error(JSON.stringify({ level: "warn", event: "provider_not_implemented", provider: id }));
      continue;
    }
    out.set(id, await (await factory()).create(config));
  }
  return out;
}
