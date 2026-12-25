import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "../../config.js";
import { readSse, startTestServer } from "../../testing/fake.js";
import type { JsonObject } from "../../types.js";
import { create, GeminiProvider } from "./index.js";
import { FAKE_AGY, tempDir, withEnv } from "./testkit.js";

function envProvider(): { provider: GeminiProvider; restore: () => void } {
  const dir = tempDir();
  const restore = withEnv({
    GEMINI_AGY_BIN: FAKE_AGY,
    GEMINI_HOME: undefined,
    GEMINI_MANAGE_SETTINGS: "true",
    GEMINI_SETTINGS_PATH: join(dir, "agy", "settings.json"),
    GEMINI_MIN_INTERVAL_MS: "0",
    GEMINI_MAX_SESSIONS: undefined,
    GEMINI_MAX_CONCURRENT: undefined,
  });
  const provider = create({ dataDir: dir } as Config) as GeminiProvider;
  assert.equal(provider.options.home, join(dir, "gemini"));
  return { provider, restore };
}

const routes = [{ alias: "gemini-test", provider: "gemini", model: "gemini-test-flash" }];

test("e2e /v1/responses stream through the real provider and fake agy", async () => {
  const { provider, restore } = envProvider();
  const server = await startTestServer([provider], routes);
  try {
    const res = await server.post("/v1/responses", { model: "gemini-test", input: "hello", stream: true });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const events = await readSse(res);
    assert.equal(events[0].type, "response.created");
    assert.equal(events.at(-1)!.type, "response.completed");
    const text = events.filter(e => e.type === "response.output_text.delta").map(e => e.delta).join("");
    assert.ok(text.startsWith("ECHO "));
    assert.equal(JSON.parse(text.slice(5)).text, "hello");

    const plain = await server.post("/v1/responses", { model: "gemini-test", input: [{ role: "user", content: [{ type: "input_image", image_url: "data:x" }] }] });
    assert.equal(plain.status, 400);
    assert.equal((await plain.json()).error.code, "unsupported_content");
  } finally {
    await server.close();
    await provider.shutdown();
    restore();
  }
});

test("e2e: agy failures reach both APIs as errors, not as empty successes", async () => {
  // One provider per case: after a login failure or a 429 further requests are refused without running agy.
  for (const [scenario, status, code] of [["login", 503, "gemini_login_required"], ["429", 429, "gemini_rate_limited"]] as const) {
    for (const stream of [false, true]) {
      for (const path of ["/v1/responses", "/v1/messages"]) {
        const { provider, restore } = envProvider();
        const server = await startTestServer([provider], routes);
        try {
          const text = `[[fake:${scenario}]] hi`;
          const res = await server.post(path, path === "/v1/responses" ? { model: "gemini-test", input: text, stream }
            : { model: "gemini-test", max_tokens: 100, stream, messages: [{ role: "user", content: text }] });
          const label = `${path} ${scenario} stream=${stream}`;
          assert.equal(res.status, status, label);
          const body = await res.json();
          if (path === "/v1/responses") assert.equal(body.error.code, code, label);
          else assert.equal(body.type, "error", label);
        } finally {
          await server.close();
          await provider.shutdown();
          restore();
        }
      }
    }
  }
});

test("e2e /v1/messages: tool_use relayed through the translator and resumed on the live process", async () => {
  const { provider, restore } = envProvider();
  const server = await startTestServer([provider], routes);
  try {
    const tools = [{ name: "lookup", description: "Look up", input_schema: { type: "object", properties: { q: { type: "string" } } } }];
    const messages: JsonObject[] = [{ role: "user", content: "[[fake:tool]] find x" }];
    const r1 = await server.post("/v1/messages", { model: "gemini-test", max_tokens: 100, system: "Be brief.", tools, messages });
    assert.equal(r1.status, 200);
    const m1 = await r1.json();
    assert.equal(m1.stop_reason, "tool_use");
    assert.deepEqual(m1.content.map((b: JsonObject) => b.type), ["text", "tool_use"]);
    const toolUse = m1.content[1];
    assert.equal(toolUse.name, "lookup");
    assert.deepEqual(toolUse.input, { q: "x", n: 1 });
    const pid = [...provider.sessions.sessions.values()][0].child!.pid;

    messages.push({ role: "assistant", content: m1.content });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: toolUse.id, content: "found it" }] });
    const r2 = await server.post("/v1/messages", { model: "gemini-test", max_tokens: 100, system: "Be brief.", tools, messages, stream: true });
    assert.equal(r2.status, 200);
    const events = await readSse(r2);
    assert.equal(events.at(-1)!.type, "message_stop");
    const text = events.filter(e => e.type === "content_block_delta" && e.delta.type === "text_delta").map(e => e.delta.text).join("");
    const result = JSON.parse(text.replace(/^TOOL_RESULT /, ""));
    assert.deepEqual(result.texts, ["found it"]);
    assert.equal(result.pid, pid, "same agy process resumed");
    assert.equal(provider.sessions.sessions.size, 1);
  } finally {
    await server.close();
    await provider.shutdown();
    restore();
  }
});
