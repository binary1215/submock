import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { JsonObject, StateSealer } from "./types.js";

const PREFIX = "srs1.";
/** Largest sealed value (JSON bytes). Every caller's own limit must stay below this. */
export const MAX_STATE_PLAINTEXT_BYTES = 8 * 1024 * 1024;
/** Envelope {"exp":<10 digits>,"v":...} plus slack. */
const ENVELOPE_BYTES = 64;
const IV_TAG_BYTES = 12 + 16;
/** Capsule length for the largest value: prefix + base64url(iv + tag + ciphertext). */
export const MAX_CAPSULE_CHARS = PREFIX.length + Math.ceil(((IV_TAG_BYTES + MAX_STATE_PLAINTEXT_BYTES + ENVELOPE_BYTES) * 4) / 3);

/**
 * AES-256-GCM capsules for opaque state that must round-trip through a client (reasoning items,
 * signed thinking). The AAD binds a capsule to kind + caller-supplied context (provider, model,
 * principal, account), so a capsule from another provider/account/model is rejected, not replayed.
 */
export class StateCodec implements StateSealer {
  private readonly key: Buffer;

  constructor(base64Key: string, private readonly ttlSeconds: number) {
    const key = Buffer.from(base64Key, "base64");
    if (key.length !== 32 || key.toString("base64") !== base64Key) {
      throw new Error("STATE_KEY must be canonical base64 of exactly 32 bytes");
    }
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60) throw new Error("state TTL must be >= 60 seconds");
    this.key = key;
  }

  isCapsule(value: unknown): boolean {
    return typeof value === "string" && value.startsWith(PREFIX);
  }

  seal(kind: string, value: JsonObject, aad: JsonObject): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(this.aad(kind, aad));
    const plain = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + this.ttlSeconds, v: value }));
    // Refuse at issue time what open() could not accept later.
    if (plain.length > MAX_STATE_PLAINTEXT_BYTES + ENVELOPE_BYTES) throw new Error("state value exceeds the capsule size limit");
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
  }

  open(kind: string, capsule: string, aad: JsonObject): JsonObject | undefined {
    if (!this.isCapsule(capsule) || capsule.length > MAX_CAPSULE_CHARS) return undefined;
    try {
      const raw = Buffer.from(capsule.slice(PREFIX.length), "base64url");
      const decipher = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
      decipher.setAAD(this.aad(kind, aad));
      decipher.setAuthTag(raw.subarray(12, 28));
      const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
      const parsed = JSON.parse(plain.toString("utf8"));
      if (typeof parsed?.exp !== "number" || parsed.exp < Date.now() / 1000) return undefined;
      return parsed.v;
    } catch {
      return undefined;
    }
  }

  private aad(kind: string, aad: JsonObject): Buffer {
    const keys = Object.keys(aad).sort();
    return createHash("sha256").update(JSON.stringify([kind, keys.map(k => [k, aad[k]])])).digest();
  }
}
