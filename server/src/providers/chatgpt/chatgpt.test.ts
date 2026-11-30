import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import { readSse, startTestServer } from "../../testing/fake.js";
import { ProxyError, type CallContext, type JsonObject } from "../../types.js";
import { ChatGptAuth } from "./auth.js";
import { accessToken, codexEvents, idToken, json, sse, startFakeBackend, tempHome, tinyPng } from "./fakeBackend.js";
import { ChatGptProvider, classifyUpstreamError, create } from "./index.js";
import { authorizeUrl, generatePkce, parseRedirect, runLogin, stateMatches } from "./login.js";
import { buildUpstreamRequest, loadPrompts, normalizeModelName } from "./upstream.js";

const PROMPTS = loadPrompts(new URL("../../../assets/chatgpt/", import.meta.url));

type Backend = Awaited<ReturnType<typeof startFakeBackend>>;
let backend: Backend;
let home: ReturnType<typeof tempHome>;

const ctx = (model: string, principal = "p1"): CallContext => ({ requestId: "req_t", principal, model, signal: new AbortController().signal });

function writeAuth(tokens: JsonObject, extra: JsonObject = {}) {
  writeFileSync(join(home.dir, "auth.json"), JSON.stringify({ tokens, last_refresh: new Date().toISOString(), ...extra }));
}
const goodTokens = (tag = "a1") => ({ access_token: accessToken(tag), refresh_token: "rt_1", id_token: idToken(), account_id: "acct_123" });
const provider = (opts: JsonObject = {}) => new ChatGptProvider({ home: home.dir, baseUrl: backend.base, issuer: backend.base, ...opts });

async function drain(events: AsyncIterable<JsonObject>): Promise<JsonObject[]> {
  const out: JsonObject[] = [];
  for await (const e of events) out.push(e);
  return out;
}
async function rejects(p: Promise<unknown>, status: number, code?: string): Promise<ProxyError> {
  try { await p; } catch (e) {
    assert.ok(e instanceof ProxyError, `expected ProxyError, got ${e}`);
    assert.equal(e.status, status);
    if (code) assert.equal(e.code, code);
    return e;
  }
  assert.fail("expected rejection");
}

beforeEach(async () => {
  backend = await startFakeBackend();
  home = tempHome();
  backend.handlers["/responses"] = (_req, res) => sse(res, codexEvents());
});
afterEach(async () => {
  await backend.close();
  home.cleanup();
});

describe("chatgpt request building", () => {
  it("sends GPTMock headers and the base instructions, store:false, forced stream, encrypted reasoning", async () => {
    writeAuth(goodTokens());
    const call = await provider().open({ model: "gpt-6-sol", input: "hi", instructions: "Be terse.", stream: false, store: true }, ctx("gpt-6-sol"));
    await drain(call.events);
    call.close();
    const [req] = backend.of("/responses");
    assert.equal(req.headers.authorization, `Bearer ${goodTokens().access_token}`);
    assert.equal(req.headers["chatgpt-account-id"], "acct_123");
    assert.equal(req.headers["openai-beta"], "responses=experimental");
    assert.equal(req.headers.accept, "text/event-stream");
    assert.match(String(req.headers.session_id), /^[0-9a-f-]{36}$/);
    const body = req.json!;
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
    assert.ok(body.instructions.startsWith(PROMPTS.base.trim().slice(0, 40)));
    assert.ok(body.instructions.endsWith("\n\nBe terse."));
    assert.deepEqual(body.input, [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }]);
    assert.deepEqual(body.reasoning, { effort: "medium", summary: "auto" });
    assert.equal(body.prompt_cache_key, req.headers.session_id, "prompt_cache_key defaults to the session id");
  });

  it("keeps a caller prompt_cache_key and uses client_metadata.session_id as the session header", () => {
    const a = buildUpstreamRequest({ model: "gpt-6-sol", input: "x", prompt_cache_key: "pck" }, "p", { reasoningEffort: "medium", reasoningSummary: "auto", outputTokenPolicy: "omit", prompts: PROMPTS });
    assert.equal(a.payload.prompt_cache_key, "pck");
    assert.notEqual(a.sessionId, "pck");
    const b = buildUpstreamRequest({ model: "gpt-6-sol", input: "x", client_metadata: { session_id: "sess-9" } }, "p", { reasoningEffort: "medium", reasoningSummary: "auto", outputTokenPolicy: "omit", prompts: PROMPTS });
    assert.equal(b.sessionId, "sess-9");
    assert.equal(b.payload.prompt_cache_key, "sess-9");
    const c = buildUpstreamRequest({ model: "gpt-6-sol", input: "x" }, "p", { reasoningEffort: "medium", reasoningSummary: "auto", outputTokenPolicy: "omit", prompts: PROMPTS });
    const d = buildUpstreamRequest({ model: "gpt-6-sol", input: "x" }, "p", { reasoningEffort: "medium", reasoningSummary: "auto", outputTokenPolicy: "omit", prompts: PROMPTS });
    const e = buildUpstreamRequest({ model: "gpt-6-sol", input: "x" }, "other", { reasoningEffort: "medium", reasoningSummary: "auto", outputTokenPolicy: "omit", prompts: PROMPTS });
    assert.equal(c.sessionId, d.sessionId, "same prefix, same session");
    assert.notEqual(c.sessionId, e.sessionId, "sessions are scoped by principal");
    assert.throws(() => buildUpstreamRequest({ model: "gpt-6-sol", prompt_cache_key: 5 }, "p", { reasoningEffort: "medium", reasoningSummary: "auto", outputTokenPolicy: "omit", prompts: PROMPTS }), /prompt_cache_key/);
  });

  it("moves system input messages into instructions only for the adapted models", () => {
    const s = { reasoningEffort: "medium", reasoningSummary: "auto", outputTokenPolicy: "omit" as const, prompts: PROMPTS };
    const input = [{ type: "message", role: "system", content: [{ type: "input_text", text: "SYS" }] }, { type: "message", role: "user", content: "u" }];
    const adapted = buildUpstreamRequest({ model: "gpt-6-sol", input }, "p", s).payload;
    assert.ok(adapted.instructions.endsWith("\n\nSYS"));
    assert.deepEqual(adapted.input, [input[1]]);
    const codex = buildUpstreamRequest({ model: "gpt-5.1-codex", input }, "p", s).payload;
    assert.equal(codex.input.length, 2, "not adapted for other models");
    assert.equal(codex.instructions, PROMPTS.codex.trim(), "codex models get the codex prompt");
    const unsupported = buildUpstreamRequest({ model: "gpt-6-sol", input: [{ role: "system", content: [{ type: "input_image", image_url: "x" }] }] }, "p", s).payload;
    assert.equal(unsupported.input.length, 1, "unsupported system content is never dropped");
  });

  it("validates reasoning effort per model and handles effort suffixes", async () => {
    writeAuth(goodTokens());
    const p = provider();
    await rejects(p.open({ model: "gpt-6-astra", input: "x", reasoning: { effort: "none" } }, ctx("gpt-6-astra")), 400, "invalid_reasoning");
    await rejects(p.open({ model: "gpt-5.5", input: "x", reasoning: { effort: "max" } }, ctx("gpt-5.5")), 400, "invalid_reasoning");
    await rejects(p.open({ model: "gpt-6-sol", input: "x", reasoning: { summary: "loud" } }, ctx("gpt-6-sol")), 400, "invalid_reasoning");
    await rejects(p.open({ model: "gptmock-image", input: "x" }, ctx("gptmock-image")), 400, "invalid_model");
    assert.equal(backend.of("/responses").length, 0, "invalid requests never reach upstream");
    const call = await p.open({ model: "gpt-6-sol-high", input: "x" }, ctx("gpt-6-sol-high"));
    await drain(call.events);
    const body = backend.of("/responses")[0].json!;
    assert.equal(body.model, "gpt-6-sol");
    assert.equal(body.reasoning.effort, "high");
    assert.equal(normalizeModelName("gpt-6.2-sol-latest"), "gpt-6.2-sol");
    assert.equal(normalizeModelName("gpt6.2-sol"), "gpt-6.2-sol");
    assert.equal(normalizeModelName("gpt-5.1-codex-max"), "gpt-5.1-codex-max");
  });

  it("maps -fast variants to the base model with priority service tier", async () => {
    writeAuth(goodTokens());
    const call = await provider().open({ model: "gpt-6-sol-fast", input: "x", service_tier: "flex", reasoning: { effort: "none" } }, ctx("gpt-6-sol-fast"));
    await drain(call.events);
    const body = backend.of("/responses")[0].json!;
    assert.equal(body.model, "gpt-6-sol");
    assert.equal(body.service_tier, "priority");
    assert.equal(body.reasoning.effort, "none");
    const plain = buildUpstreamRequest({ model: "gpt-5.6", input: "x" }, "p", { reasoningEffort: "medium", reasoningSummary: "auto", outputTokenPolicy: "omit", prompts: PROMPTS }).payload;
    assert.equal(plain.model, "gpt-5.6-sol");
    assert.equal(plain.service_tier, undefined);
  });

  it("applies the output-token policy", async () => {
    writeAuth(goodTokens());
    const call = await provider().open({ model: "gpt-6-sol", input: "x", max_output_tokens: 50 }, ctx("gpt-6-sol"));
    await drain(call.events);
    assert.equal(backend.of("/responses")[0].json!.max_output_tokens, undefined);
    await rejects(provider({ outputTokenPolicy: "reject" }).open({ model: "gpt-6-sol", input: "x", max_output_tokens: 50 }, ctx("gpt-6-sol")), 400, "unsupported_parameter");
  });
});

describe("chatgpt events", () => {
  it("fills an elided terminal output from output_item.done items in order", async () => {
    writeAuth(goodTokens());
    const events = await drain((await provider().open({ model: "gpt-6-sol", input: "x" }, ctx("gpt-6-sol"))).events);
    const done = events.at(-1)!;
    assert.equal(done.type, "response.completed");
    assert.deepEqual(done.response.output.map((i: JsonObject) => i.id), ["rs_1", "msg_1"]);
  });

  it("leaves a non-empty terminal output alone", async () => {
    writeAuth(goodTokens());
    backend.handlers["/responses"] = (_r, res) => {
      const evs = codexEvents("x", false);
      evs.at(-1)!.response.output = [{ id: "only", type: "message", role: "assistant", content: [] }];
      sse(res, evs);
    };
    const events = await drain((await provider().open({ model: "gpt-6-sol", input: "x" }, ctx("gpt-6-sol"))).events);
    assert.deepEqual(events.at(-1)!.response.output.map((i: JsonObject) => i.id), ["only"]);
  });
});

describe("chatgpt auth", () => {
  it("reports status without network", async () => {
    const p = provider();
    assert.equal((await p.status()).state, "login_required");
    writeAuth(goodTokens());
    const ready = await p.status();
    assert.equal(ready.state, "ready");
    assert.ok(ready.expiresAt);
    writeAuth({ access_token: accessToken("old", 1000), account_id: "acct_123" });
    assert.equal((await p.status()).state, "expired");
    assert.equal(backend.seen.length, 0);
  });

  it("refreshes before expiry once for concurrent callers and tolerates a missing id_token", async () => {
    writeAuth({ ...goodTokens(), access_token: accessToken("old", Math.floor(Date.now() / 1000) + 60) }, { OPENAI_API_KEY: null, extra: "kept" });
    let refreshes = 0;
    backend.handlers["/oauth/token"] = async (req, res) => {
      refreshes++;
      assert.equal(req.json!.grant_type, "refresh_token");
      assert.equal(req.json!.refresh_token, "rt_1");
      assert.equal(req.json!.client_id, "app_EMoamEEZ73f0CkXaXp7hrann");
      await new Promise(r => setTimeout(r, 50));
      json(res, 200, { access_token: accessToken("new"), refresh_token: "rt_2" });
    };
    const auth = new ChatGptAuth({ home: home.dir, issuer: backend.base });
    const results = await Promise.all([auth.credentials(), auth.credentials(), auth.credentials()]);
    assert.equal(refreshes, 1);
    for (const r of results) assert.equal(r.accessToken, accessToken("new"));
    const file = JSON.parse(readFileSync(auth.path, "utf8"));
    assert.equal(file.tokens.refresh_token, "rt_2");
    assert.equal(file.tokens.id_token, idToken(), "old id_token kept");
    assert.equal(file.tokens.account_id, "acct_123");
    assert.equal(file.extra, "kept");
    if (process.platform !== "win32") assert.equal(statSync(auth.path).mode & 0o777, 0o600);
  });

  it("backs off after a failed refresh and never returns an expired token", async () => {
    writeAuth({ ...goodTokens(), access_token: accessToken("old", Math.floor(Date.now() / 1000) - 10) });
    let refreshes = 0;
    backend.handlers["/oauth/token"] = (_r, res) => { refreshes++; json(res, 500, { error: "boom" }); };
    let now = Date.now();
    const auth = new ChatGptAuth({ home: home.dir, issuer: backend.base, now: () => now });
    await rejects(auth.credentials(), 503, "chatgpt_auth_unavailable");
    await rejects(auth.credentials(), 503, "chatgpt_auth_unavailable");
    assert.equal(refreshes, 1, "second call is inside the backoff window");
    now += 1_500;
    await rejects(auth.credentials(), 503);
    assert.equal(refreshes, 2);
    now += 1_500; // backoff is now 2s
    await rejects(auth.credentials(), 503);
    assert.equal(refreshes, 2);
    assert.equal(auth.status().state, "expired");
    // A still-valid (inside skew) token is served while the refresh backs off.
    writeAuth({ ...goodTokens(), access_token: accessToken("soon", Math.floor(now / 1000) + 60) });
    assert.equal((await auth.credentials()).accessToken, accessToken("soon", Math.floor(now / 1000) + 60));
    // Rejected refresh grant means the login is gone.
    backend.handlers["/oauth/token"] = (_r, res) => json(res, 400, { error: "invalid_grant" });
    now += 10 * 60_000;
    await rejects(auth.credentials(), 503, "chatgpt_login_required");
  });

  it("writes auth.json atomically with mode 0600 and GPTMock layout", () => {
    const auth = new ChatGptAuth({ home: join(home.dir, "nested") });
    auth.saveLogin({ id_token: idToken("acct_9"), access_token: "at", refresh_token: "rt" });
    const file = JSON.parse(readFileSync(auth.path, "utf8"));
    assert.deepEqual(Object.keys(file.tokens).sort(), ["access_token", "account_id", "id_token", "refresh_token"]);
    assert.equal(file.tokens.account_id, "acct_9");
    assert.match(file.last_refresh, /Z$/);
    if (process.platform !== "win32") assert.equal(statSync(auth.path).mode & 0o777, 0o600);
  });

  it("forces one refresh and retries once on upstream 401", async () => {
    writeAuth(goodTokens("stale"));
    let calls = 0;
    backend.handlers["/responses"] = (req, res) => {
      calls++;
      if (req.headers.authorization === `Bearer ${accessToken("stale")}`) json(res, 401, { error: { message: "token expired" } });
      else sse(res, codexEvents());
    };
    backend.handlers["/oauth/token"] = (_r, res) => json(res, 200, { access_token: accessToken("fresh"), id_token: idToken() });
    const events = await drain((await provider().open({ model: "gpt-6-sol", input: "x" }, ctx("gpt-6-sol"))).events);
    assert.equal(events.at(-1)!.type, "response.completed");
    assert.equal(calls, 2);
    assert.equal(backend.of("/oauth/token").length, 1);
  });

  it("maps a 401 that survives the retry to chatgpt_login_required", async () => {
    writeAuth(goodTokens("stale"));
    backend.handlers["/responses"] = (_r, res) => json(res, 401, { error: { message: "nope" } });
    backend.handlers["/oauth/token"] = (_r, res) => json(res, 200, { access_token: accessToken("fresh") });
    await rejects(provider().open({ model: "gpt-6-sol", input: "x" }, ctx("gpt-6-sol")), 503, "chatgpt_login_required");
    assert.equal(backend.of("/responses").length, 2);
    assert.equal(backend.of("/oauth/token").length, 1);
  });

  it("requires credentials", async () => {
    await rejects(provider().open({ model: "gpt-6-sol", input: "x" }, ctx("gpt-6-sol")), 503, "chatgpt_login_required");
  });
});

describe("chatgpt error mapping", () => {
  it("keeps 429 usage limits as 429 with a sanitized message", async () => {
    writeAuth(goodTokens());
    backend.handlers["/responses"] = (_r, res) => json(res, 429, { error: { type: "usage_limit_reached", message: "secret-ish detail for plus plan", resets_in_seconds: 600 } });
    const e = await rejects(provider().open({ model: "gpt-6-sol", input: "x" }, ctx("gpt-6-sol")), 429, "usage_limit_reached");
    assert.doesNotMatch(e.message, /secret/);
    assert.match(e.message, /10 minute/);
    assert.equal(e.accountBlocked, false);
  });

  it("flags block signals and keeps upstream status", () => {
    const e = classifyUpstreamError(403, JSON.stringify({ error: { message: "Your account has been deactivated" } }));
    assert.equal(e.status, 403);
    assert.equal(e.accountBlocked, true);
    const bad = classifyUpstreamError(400, JSON.stringify({ error: { code: "unsupported_parameter", message: "contains prompt text" } }));
    assert.equal(bad.status, 400);
    assert.equal(bad.code, "unsupported_parameter");
    assert.doesNotMatch(bad.message, /prompt text/);
    assert.equal(classifyUpstreamError(503, "<html>").status, 503);
  });

  it("maps an unreachable backend to 502", async () => {
    writeAuth(goodTokens());
    await rejects(provider({ baseUrl: "http://127.0.0.1:1" }).open({ model: "gpt-6-sol", input: "x" }, ctx("gpt-6-sol")), 502, "upstream_unreachable");
  });
});

describe("chatgpt images", () => {
  it("generates a PNG with the subscription default model and reports the real size", async () => {
    writeAuth(goodTokens());
    backend.handlers["/images/generations"] = (_r, res) =>
      json(res, 200, { created: 1700000000, data: [{ b64_json: tinyPng(1024, 768).toString("base64") }], usage: { total_tokens: 5 } });
    const out = await provider().images({ model: "gptmock-image", prompt: "a cat", size: "1024x1024", quality: "low" }, ctx("gptmock-image"));
    assert.equal(out.size, "1024x768");
    assert.equal(out.created, 1700000000);
    assert.deepEqual(out.usage, { total_tokens: 5 });
    const [req] = backend.of("/images/generations");
    assert.deepEqual(req.json, { model: "gpt-image-2", prompt: "a cat", n: 1, quality: "low", size: "1024x1024" });
    assert.equal(req.headers["chatgpt-account-id"], "acct_123");
    assert.match(String(req.headers["x-codex-image-turn-id"]), /^[0-9a-f-]{36}$/);
  });

  it("validates image requests and responses", async () => {
    writeAuth(goodTokens());
    const p = provider();
    await rejects(p.images({ model: "dall-e-3", prompt: "x" }, ctx("dall-e-3")), 400);
    await rejects(p.images({ prompt: "x", n: 2 }, ctx("")), 400);
    await rejects(p.images({ prompt: "x", style: "vivid" }, ctx("")), 400);
    await rejects(p.images({ prompt: "x", output_format: "jpeg" }, ctx("")), 400);
    assert.equal(backend.of("/images/generations").length, 0);
    backend.handlers["/images/generations"] = (_r, res) => json(res, 200, { created: 1, data: [{ b64_json: Buffer.from("not a png").toString("base64") }] });
    await rejects(p.images({ prompt: "x" }, ctx("")), 502, "invalid_image_response");
    backend.handlers["/images/generations"] = (_r, res) => json(res, 429, { error: { type: "usage_limit_reached" } });
    await rejects(p.images({ prompt: "x" }, ctx("")), 429, "usage_limit_reached");
  });
});

describe("chatgpt login", () => {
  it("builds the PKCE authorize URL and checks state", () => {
    const auth = new ChatGptAuth({ home: home.dir });
    const pkce = generatePkce();
    const url = new URL(authorizeUrl(auth, pkce, "st"));
    assert.equal(url.origin + url.pathname, "https://auth.openai.com/oauth/authorize");
    assert.equal(url.searchParams.get("client_id"), "app_EMoamEEZ73f0CkXaXp7hrann");
    assert.equal(url.searchParams.get("redirect_uri"), "http://localhost:1455/auth/callback");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("codex_cli_simplified_flow"), "true");
    assert.equal(pkce.verifier.length, 128);
    assert.ok(stateMatches("abc", "abc"));
    assert.ok(!stateMatches("abd", "abc"));
    assert.ok(!stateMatches(undefined, "abc"));
    assert.deepEqual(parseRedirect("http://localhost:1455/auth/callback?code=c1&state=s1"), { code: "c1", state: "s1" });
  });

  it("completes a pasted-redirect login and writes auth.json", async () => {
    backend.handlers["/oauth/token"] = (req, res) => {
      const form = new URLSearchParams(req.body);
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.equal(form.get("code"), "the-code");
      assert.ok(form.get("code_verifier"));
      json(res, 200, { access_token: accessToken("login"), refresh_token: "rt_login", id_token: idToken("acct_login") });
    };
    const auth = new ChatGptAuth({ home: home.dir, issuer: backend.base });
    const stdin = new PassThrough();
    const lines: string[] = [];
    const done = runLogin({ auth, port: 0, stdin, log: l => {
      lines.push(l);
      const m = /[?&]state=([0-9a-f]+)/.exec(l);
      if (m) {
        stdin.write("http://localhost/auth/callback?code=the-code&state=wrong\n");
        setTimeout(() => stdin.write(`http://localhost/auth/callback?code=the-code&state=${m[1]}\n`), 20);
      }
    } });
    assert.equal(await done, 0);
    assert.ok(lines.some(l => /mismatched OAuth state/.test(l)));
    const file = JSON.parse(readFileSync(auth.path, "utf8"));
    assert.equal(file.tokens.account_id, "acct_login");
    assert.equal(file.tokens.refresh_token, "rt_login");
  });
});

describe("chatgpt end to end", () => {
  const routes = [
    { alias: "gpt-6-sol", provider: "chatgpt", model: "gpt-6-sol" },
    { alias: "gpt-6-sol-fast", provider: "chatgpt", model: "gpt-6-sol-fast" },
  ];

  it("serves /v1/responses streaming and non-streaming through the real provider", async () => {
    writeAuth(goodTokens());
    const server = await startTestServer([provider()], routes);
    try {
      const streamed = await server.post("/v1/responses", { model: "gpt-6-sol", input: "hi", stream: true });
      assert.equal(streamed.status, 200);
      const events = await readSse(streamed);
      assert.equal(events.at(-1)!.type, "response.completed");
      assert.deepEqual(events.at(-1)!.response.output.map((i: JsonObject) => i.id), ["rs_1", "msg_1"]);

      const plain = await server.post("/v1/responses", { model: "gpt-6-sol-fast", input: "hi" });
      assert.equal(plain.status, 200);
      const body = await plain.json();
      assert.equal(body.status, "completed");
      assert.deepEqual(body.output.map((i: JsonObject) => i.id), ["rs_1", "msg_1"]);
      assert.equal(body.output[1].content[0].text, "Hello");
      assert.equal(streamed.headers.get("content-type"), "text/event-stream");
      assert.equal(backend.of("/responses")[1].json!.service_tier, "priority");

      const bad = await server.post("/v1/responses", { model: "gpt-6-sol", input: "x", reasoning: { effort: "bogus" } });
      assert.equal(bad.status, 400);
      assert.equal((await bad.json()).error.code, "invalid_reasoning");

      const img = await server.post("/v1/images/generations", { prompt: "x", n: 3 });
      assert.equal(img.status, 400);
    } finally {
      await server.close();
    }
  });

  it("trips the breaker on a block signal", async () => {
    writeAuth(goodTokens());
    backend.handlers["/responses"] = (_r, res) => json(res, 403, { error: { message: "This organization has been disabled." } });
    const server = await startTestServer([provider()], routes);
    try {
      const res = await server.post("/v1/responses", { model: "gpt-6-sol", input: "x" });
      assert.equal(res.status, 403);
      assert.ok(server.breaker.isOpen("chatgpt"));
      const again = await server.post("/v1/responses", { model: "gpt-6-sol", input: "x" });
      assert.equal(again.status, 503);
      assert.equal(backend.of("/responses").length, 1);
    } finally {
      await server.close();
    }
  });

  it("create() reads CHATGPT_* env vars", async () => {
    writeAuth(goodTokens());
    const saved = { ...process.env };
    try {
      process.env.CHATGPT_HOME = home.dir;
      process.env.CHATGPT_BASE_URL = backend.base;
      process.env.CHATGPT_OUTPUT_TOKEN_POLICY = "reject";
      const p = create({ dataDir: "/nonexistent" } as never);
      assert.equal(p.id, "chatgpt");
      assert.equal(p.protocol, "responses");
      await rejects(p.open({ model: "gpt-6-sol", input: "x", max_output_tokens: 1 }, ctx("gpt-6-sol")), 400, "unsupported_parameter");
      process.env.CHATGPT_OUTPUT_TOKEN_POLICY = "bogus";
      assert.throws(() => create({ dataDir: "/x" } as never), /CHATGPT_OUTPUT_TOKEN_POLICY/);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});

