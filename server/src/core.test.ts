import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isBlockSignal } from "./breaker.js";
import { loadRegistry } from "./registry.js";
import { SseDecoder } from "./sse.js";
import { StateCodec } from "./state.js";
import { TEST_STATE_KEY } from "./testing/fake.js";

test("SSE decoder handles CRLF, split UTF-8, multi-line data, comments and [DONE]", () => {
  const d = new SseDecoder();
  const bytes = Buffer.from(': ping\r\nevent: x\r\ndata: {"a":"한"\r\ndata: ,"b":1}\r\n\r\ndata: [DONE]\n\n');
  const out = [...d.write(bytes.subarray(0, 30)), ...d.write(bytes.subarray(30)), ...d.end()];
  assert.deepEqual(out, [{ a: "한", b: 1, type: "x" }]);
});

test("SSE decoder waits for the LF of a CRLF split across chunks", () => {
  const d = new SseDecoder();
  assert.deepEqual(d.write(Buffer.from('data: {"type":"t"}\r')), []);
  assert.deepEqual(d.write(Buffer.from("\n\r\n")), [{ type: "t" }]);
});

test("state capsules round-trip and reject other bindings, tampering and other kinds", () => {
  const codec = new StateCodec(TEST_STATE_KEY, 3600);
  const aad = { provider: "chatgpt", model: "gpt-x", principal: "key:1" };
  const capsule = codec.seal("reasoning", { id: "rs_1", encrypted_content: "abc" }, aad);
  assert.ok(codec.isCapsule(capsule));
  assert.deepEqual(codec.open("reasoning", capsule, aad), { id: "rs_1", encrypted_content: "abc" });
  assert.equal(codec.open("reasoning", capsule, { ...aad, model: "gpt-y" }), undefined);
  assert.equal(codec.open("thinking", capsule, aad), undefined);
  assert.equal(codec.open("reasoning", capsule.slice(0, -2) + "AA", aad), undefined);
  assert.throws(() => new StateCodec("short", 3600));
});

test("capsule inspection separates a model switch, expiry, corruption and another key", () => {
  const codec = new StateCodec(TEST_STATE_KEY, 3600);
  const aad = { provider: "chatgpt", model: "gpt-x", principal: "key:1" };
  const capsule = codec.seal("reasoning", { id: "rs" }, aad);
  assert.equal(codec.inspect("reasoning", capsule, aad).status, "ok");
  assert.equal(codec.inspect("reasoning", capsule, { ...aad, model: "gpt-y" }).status, "other_scope");
  assert.equal(codec.inspect("reasoning", capsule, { ...aad, provider: "grok" }).status, "other_scope");
  assert.equal(codec.inspect("reasoning", capsule, { ...aad, principal: "key:2" }).status, "invalid");
  assert.equal(codec.inspect("reasoning", capsule.slice(0, -3) + "AAA", aad).status, "invalid");
  assert.equal(codec.inspect("reasoning", "EqQBCkYIBxgCKkB", aad).status, "foreign");
  // The readable scope is authenticated: moving a capsule under another scope fails authentication.
  const other = codec.seal("reasoning", { id: "rs" }, { ...aad, model: "gpt-y" });
  const swapped = capsule.slice(0, 5) + other.slice(5, 17) + capsule.slice(17);
  assert.equal(codec.inspect("reasoning", swapped, { ...aad, model: "gpt-y" }).status, "invalid");
  const realNow = Date.now;
  Date.now = () => realNow() + 7200_000;
  try { assert.equal(codec.inspect("reasoning", capsule, aad).status, "expired"); } finally { Date.now = realNow; }
});

test("large state capsules that can be issued can also be opened (no issue/restore size mismatch)", async () => {
  const { MAX_STATE_PLAINTEXT_BYTES, MAX_CAPSULE_CHARS } = await import("./state.js");
  const codec = new StateCodec(TEST_STATE_KEY, 3600);
  const aad = { provider: "claude", model: "m", principal: "p" };
  for (const bytes of [1.6 * 1024 * 1024, 7 * 1024 * 1024, MAX_STATE_PLAINTEXT_BYTES - 32]) {
    const value = { blob: "x".repeat(Math.floor(bytes)) };
    const capsule = codec.seal("anthropic-compaction", value, aad);
    assert.ok(capsule.length <= MAX_CAPSULE_CHARS, `capsule for ${bytes} bytes fits the open() ceiling`);
    assert.equal(codec.open("anthropic-compaction", capsule, aad)?.blob.length, value.blob.length);
  }
  assert.throws(() => codec.seal("anthropic-compaction", { blob: "x".repeat(MAX_STATE_PLAINTEXT_BYTES + 1024) }, aad));
});

test("registry routes plain ids plus legacy aliases and skips disabled entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "reg-"));
  const file = join(dir, "m.toml");
  writeFileSync(file, `
[providers.claude]
kind = "claudemock"
[providers.chatgpt]
kind = "gptmock"
[providers.gemini]
enabled = false
kind = "agy_bridge"
[[models]]
id = "claude-a"
provider = "claude"
[[models]]
id = "gpt-a"
provider = "chatgpt"
fast = true
[[models]]
id = "gpt-old"
provider = "chatgpt"
enabled = false
[[models]]
id = "gem"
provider = "gemini"
`);
  const r = loadRegistry(file);
  assert.deepEqual([...r.routes.keys()].sort(), [
    "claude-a", "claude-a-claude", "claude-a-codex", "claude-a-openai",
    "gpt-a", "gpt-a-claude", "gpt-a-fast", "gpt-a-fast-claude", "gpt-a-fast-openai", "gpt-a-openai",
  ]);
  assert.equal(r.routes.get("gpt-a-fast-openai")!.model, "gpt-a-fast");
  assert.equal(r.routes.get("gpt-a-claude")!.protocol, "messages");
  assert.equal(r.routes.get("claude-a-codex")!.protocol, "responses");
  assert.ok(!r.enabledProviders.has("gemini"));
  assert.ok(loadRegistry(file, { gemini: true }).routes.has("gem"));
});

test("the committed registry loads", () => {
  const r = loadRegistry(join(process.cwd(), "..", "registry", "models.toml"));
  assert.ok(r.routes.has("claude-opus-5-5"));
  assert.ok(r.routes.has("gpt-6.2-sol"));
  assert.ok(r.routes.has("grok-4.7"));
  assert.ok(r.routes.has("grok-4.7-claude") && r.routes.has("gpt-6.2-sol-fast-openai"));
});

test("block signals cover known suspension texts and ignore ordinary errors", () => {
  assert.ok(isBlockSignal("403 PERMISSION_DENIED reason: TOS_VIOLATION"));
  assert.ok(isBlockSignal("This organization has been disabled."));
  assert.ok(!isBlockSignal("rate limit exceeded"));
});
