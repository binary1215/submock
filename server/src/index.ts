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
const lifecycle = { inflight: 0, draining: false };
const app = createApp({
  registry,
  providers,
  keys: new KeyRing(config.apiKeys),
  breaker: new Breaker(config.breakerFile),
  state: new StateCodec(config.stateKey, config.stateTtlSeconds),
  timeoutMs: config.timeoutMs,
}, lifecycle);

app.keepAliveTimeout = 75_000;
app.requestTimeout = 0; // long streams; the per-turn upstream timeout applies instead
app.listen(config.port, config.host, () => {
  console.error(JSON.stringify({ level: "info", event: "listening", host: config.host, port: config.port,
    providers: [...providers.keys()], models: registry.list().length }));
});

let stopping = false;
/**
 * Graceful drain: stop accepting connections, refuse new turns (503 shutting_down), let running
 * turns finish for up to SHUTDOWN_DRAIN_SECONDS (default 120), then stop providers and exit.
 */
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  lifecycle.draining = true;
  app.close();
  const deadline = Date.now() + config.drainSeconds * 1000;
  console.error(JSON.stringify({ level: "info", event: "draining", inflight: lifecycle.inflight, seconds: config.drainSeconds }));
  while (lifecycle.inflight > 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 200));
  if (lifecycle.inflight > 0) console.error(JSON.stringify({ level: "warn", event: "drain_timeout", inflight: lifecycle.inflight }));
  app.closeAllConnections();
  await Promise.allSettled([...providers.values()].map(p => p.shutdown?.()));
  process.exit(0);
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
