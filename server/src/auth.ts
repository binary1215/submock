import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * Client API keys. Accepts `Authorization: Bearer <key>` (OpenAI clients, LiteLLM) and
 * `x-api-key: <key>` (Anthropic clients). Comparison is constant-time over SHA-256 digests.
 */
export class KeyRing {
  private readonly digests: Buffer[];

  constructor(keys: string[]) {
    this.digests = keys.map(k => k.trim()).filter(Boolean).map(digest);
    if (!this.digests.length) throw new Error("PROXY_API_KEYS must contain at least one key");
  }

  /** Returns a stable non-secret principal for the presented key, or undefined. */
  authenticate(req: IncomingMessage): string | undefined {
    const header = req.headers.authorization;
    const bearer = typeof header === "string" && /^Bearer\s+/i.test(header) ? header.replace(/^Bearer\s+/i, "") : undefined;
    const xKey = req.headers["x-api-key"];
    const presented = bearer ?? (typeof xKey === "string" ? xKey : undefined);
    if (!presented) return undefined;
    const d = digest(presented);
    let match = false;
    for (const known of this.digests) match = timingSafeEqual(known, d) || match;
    return match ? `key:${d.toString("hex").slice(0, 16)}` : undefined;
  }
}
