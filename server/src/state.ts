import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { CapsuleInspection, JsonObject, StateSealer } from "./types.js";

/**
 * Capsule format: `srs2.<scope>.<base64url(iv | tag | ciphertext)>`.
 * `scope` is a short readable hash of (kind, provider, model). It lets the proxy tell a deliberate
 * model/provider switch (scope differs: the old reasoning is simply not transferable) from a
 * corrupted or foreign-key capsule (scope matches but authentication fails). The scope is also part
 * of the authenticated data, so it cannot be altered without failing authentication.
 */
const PREFIX = "srs2.";
const SCOPE_CHARS = 12;
/** Largest sealed value (JSON bytes). Every caller's own limit must stay below this. */
export const MAX_STATE_PLAINTEXT_BYTES = 8 * 1024 * 1024;
/** Envelope {"exp":<10 digits>,"v":...} plus slack. */
const ENVELOPE_BYTES = 64;
const IV_TAG_BYTES = 12 + 16;
/** Capsule length for the largest value: prefix + scope + "." + base64url(iv + tag + ciphertext). */
export const MAX_CAPSULE_CHARS = PREFIX.length + SCOPE_CHARS + 1 + Math.ceil(((IV_TAG_BYTES + MAX_STATE_PLAINTEXT_BYTES + ENVELOPE_BYTES) * 4) / 3);

/**
 * AES-256-GCM capsules for opaque state that must round-trip through a client (reasoning items,
 * signed thinking, compaction state). The AAD binds a capsule to kind + caller context (provider,
 * model, principal, ...), so a capsule from another provider/model/key is never replayed.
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
    const scope = this.scope(kind, aad);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(this.aad(kind, aad, scope));
    const plain = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + this.ttlSeconds, v: value }));
    // Refuse at issue time what open() could not accept later.
    if (plain.length > MAX_STATE_PLAINTEXT_BYTES + ENVELOPE_BYTES) throw new Error("state value exceeds the capsule size limit");
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return `${PREFIX}${scope}.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
  }

  /**
   * Classify a capsule against the current context:
   *   ok          authentic, unexpired, same scope → value
   *   other_scope made for another kind/provider/model (a deliberate switch; the state is not transferable)
   *   expired     authentic but past its lifetime
   *   invalid     same scope but fails authentication (corrupted, tampered, other client key or STATE_KEY)
   *   foreign     not one of our capsules at all
   */
  inspect(kind: string, capsule: unknown, aad: JsonObject): CapsuleInspection {
    if (!this.isCapsule(capsule)) return { status: "foreign" };
    const text = capsule as string;
    if (text.length > MAX_CAPSULE_CHARS) return { status: "invalid" };
    const dot = text.indexOf(".", PREFIX.length);
    if (dot !== PREFIX.length + SCOPE_CHARS) return { status: "invalid" };
    const scope = text.slice(PREFIX.length, dot);
    if (scope !== this.scope(kind, aad)) return { status: "other_scope" };
    try {
      const raw = Buffer.from(text.slice(dot + 1), "base64url");
      const decipher = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
      decipher.setAAD(this.aad(kind, aad, scope));
      decipher.setAuthTag(raw.subarray(12, 28));
      const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
      const parsed = JSON.parse(plain.toString("utf8"));
      if (typeof parsed?.exp !== "number") return { status: "invalid" };
      if (parsed.exp < Date.now() / 1000) return { status: "expired" };
      return { status: "ok", value: parsed.v };
    } catch {
      return { status: "invalid" };
    }
  }

  open(kind: string, capsule: string, aad: JsonObject): JsonObject | undefined {
    const result = this.inspect(kind, capsule, aad);
    return result.status === "ok" ? result.value : undefined;
  }

  private scope(kind: string, aad: JsonObject): string {
    return createHash("sha256").update(JSON.stringify([kind, aad.provider ?? null, aad.model ?? null])).digest("base64url").slice(0, SCOPE_CHARS);
  }

  private aad(kind: string, aad: JsonObject, scope: string): Buffer {
    const keys = Object.keys(aad).sort();
    return createHash("sha256").update(JSON.stringify([kind, scope, keys.map(k => [k, aad[k]])])).digest();
  }
}
