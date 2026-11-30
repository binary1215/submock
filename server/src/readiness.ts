import type { AuthStatus, Provider } from "./types.js";

/** States that mean "this subscription is not connected": refuse locally, never touch the upstream. */
const NOT_CONNECTED = new Set<AuthStatus["state"]>(["login_required", "disabled"]);

/**
 * Every provider is enabled; a provider is usable only once its subscription is logged in.
 * `status()` is local-only (credential files, binary checks), cached briefly so the gate costs
 * almost nothing per request. "expired" is NOT refused: providers refresh their own tokens.
 */
export class Readiness {
  private readonly cache = new Map<string, { at: number; status: AuthStatus }>();

  constructor(private readonly ttlMs = 2_000, private readonly now = () => Date.now()) {}

  async status(provider: Provider): Promise<AuthStatus> {
    const hit = this.cache.get(provider.id);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.status;
    const status = await provider.status().catch((): AuthStatus => ({ state: "error" }));
    this.cache.set(provider.id, { at: this.now(), status });
    return status;
  }

  async connected(provider: Provider): Promise<boolean> {
    return !NOT_CONNECTED.has((await this.status(provider)).state);
  }
}
