import { createApp } from "./app.js";
import { KeyRing } from "./auth.js";
import { Breaker } from "./breaker.js";
import { loadConfig } from "./config.js";
import { createProviders } from "./providers/index.js";
import { loadRegistry } from "./registry.js";
import { StateCodec } from "./state.js";

const config = loadConfig();
const registry = loadRegistry(config.registryPath, Object.fromEntries(config.disableProviders.map(id => [id, false])));
const providers = await createProviders(registry.enabledProviders, config);
const app = createApp({
  registry,
  providers,
  keys: new KeyRing(config.apiKeys),
  breaker: new Breaker(config.breakerFile),
  state: new StateCodec(config.stateKey, config.stateTtlSeconds),
  timeoutMs: config.timeoutMs,
});

app.keepAliveTimeout = 75_000;
app.requestTimeout = 0; // long streams; the per-turn upstream timeout applies instead
app.listen(config.port, config.host, () => {
  console.error(JSON.stringify({ level: "info", event: "listening", host: config.host, port: config.port,
    providers: [...providers.keys()], models: registry.list().length }));
});

const shutdown = async () => {
  app.close();
  await Promise.allSettled([...providers.values()].map(p => p.shutdown?.()));
  process.exit(0);
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
