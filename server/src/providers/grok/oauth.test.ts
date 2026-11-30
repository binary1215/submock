import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";
import { ProxyError } from "../../types.js";
import { authorizeUrl, deviceLogin, parseRedirect, pkceLogin } from "./login.js";
import {
  BACKOFF_CAP_MS, CLIENT_ID, GrokAuth, SCOPE, authPath, clearDiscoveryCache, discover, parseDiscovery, readAuthFile, validateEndpoint,
} from "./oauth.js";
import { fakeAuthServer, seedTokens, tempHome } from "./testkit.js";

let auth: Awaited<ReturnType<typeof fakeAuthServer>>;
before(async () => { auth = await fakeAuthServer(); });
after(() => auth.close());
beforeEach(() => {
  clearDiscoveryCache();
  Object.assign(auth.state, { refreshCalls: 0, validRefresh: new Set(["r1"]), counter: 1, failStatus: undefined, failBody: undefined, delayMs: 0, discovery: undefined, devicePolls: 0 });
  auth.state.forms.length = 0;
});

test("discovered endpoints must be https on x.ai or *.x.ai", () => {
  const iss = "https://auth.x.ai";
  assert.equal(validateEndpoint("https://auth.x.ai/oauth2/token", iss, "t"), "https://auth.x.ai/oauth2/token");
  assert.ok(validateEndpoint("https://x.ai/token", iss, "t"));
  for (const bad of ["http://auth.x.ai/token", "https://evil.com/token", "https://auth.x.ai.evil.com/token", "https://evilx.ai/token", "https://u:p@auth.x.ai/t", "nope", 42]) {
    assert.throws(() => validateEndpoint(bad, iss, "t"), /discovery/, String(bad));
  }
  assert.throws(() => parseDiscovery({ issuer: "https://other.x.ai", authorization_endpoint: "https://auth.x.ai/a", token_endpoint: "https://auth.x.ai/t" }, iss), /issuer mismatch/);
  assert.throws(() => new GrokAuth({ home: tempHome(), issuer: "https://auth.evil.com" }), /x\.ai/);
});

test("a loopback test issuer may not hand out endpoints on another host", async () => {
  auth.state.discovery = base => ({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: "https://evil.example/token" });
  await assert.rejects(discover(auth.base), /token_endpoint/);
});

test("PKCE authorize URL carries S256 challenge, state, nonce, scope and client id", () => {
  const d = parseDiscovery({ authorization_endpoint: "https://auth.x.ai/oauth2/auth", token_endpoint: "https://auth.x.ai/oauth2/token" }, "https://auth.x.ai");
  const u = new URL(authorizeUrl(d, { redirectUri: "http://127.0.0.1:56121/callback", challenge: "CH", state: "ST", nonce: "NO" }));
  assert.equal(u.origin + u.pathname, "https://auth.x.ai/oauth2/auth");
  const p = Object.fromEntries(u.searchParams);
  assert.deepEqual(p, {
    response_type: "code", client_id: CLIENT_ID, redirect_uri: "http://127.0.0.1:56121/callback", scope: SCOPE,
    code_challenge: "CH", code_challenge_method: "S256", state: "ST", nonce: "NO",
  });
  assert.equal(parseRedirect("http://127.0.0.1:56121/callback?code=c1&state=ST", "ST"), "c1");
  assert.throws(() => parseRedirect("http://127.0.0.1:56121/callback?code=c1&state=XX", "ST"), /State mismatch/);
  assert.throws(() => parseRedirect("http://127.0.0.1/callback?error=access_denied&state=ST", "ST"), /access_denied/);
});

test("PKCE login via pasted redirect URL exchanges the code with the verifier", async () => {
  const d = await discover(auth.base);
  const printed: string[] = [];
  let pushLine!: (s: string) => void;
  const lines = (async function* () { yield await new Promise<string>(r => { pushLine = r; }); })();
  const done = pkceLogin(d, { port: 0, print: l => printed.push(l), lines });
  // Wait for the authorize URL, then paste a redirect with its state.
  while (!printed.some(l => l.includes("/authorize?"))) await new Promise(r => setTimeout(r, 5));
  const url = new URL(printed.find(l => l.includes("/authorize?"))!);
  auth.state.idTokenNonce = url.searchParams.get("nonce")!;
  pushLine(`${url.searchParams.get("redirect_uri")}?code=code123&state=${url.searchParams.get("state")}`);
  const tokens = await done;
  assert.equal(tokens.access_token, "a-login");
  const form = auth.state.forms.find(f => f.grant_type === "authorization_code")!;
  assert.equal(form.code, "code123");
  assert.equal(form.client_id, CLIENT_ID);
  const challenge = createHash("sha256").update(form.code_verifier).digest("base64url");
  assert.equal(challenge, url.searchParams.get("code_challenge"));
  assert.equal(form.redirect_uri, url.searchParams.get("redirect_uri"));
});

test("device-code login polls past authorization_pending", async () => {
  const d = await discover(auth.base);
  const printed: string[] = [];
  const tokens = await deviceLogin(d, { print: l => printed.push(l), sleep: async () => undefined });
  assert.equal(tokens.access_token, "a-device");
  assert.match(printed[0], /ABCD-EFGH/);
  assert.equal(auth.state.devicePolls, 2);
});

test("refresh is single-flight and persists rotating refresh tokens", async () => {
  const home = tempHome();
  seedTokens(home, auth.base, { expiresAt: Date.now() + 60_000 }); // inside the 120 s skew
  const g = new GrokAuth({ home, issuer: auth.base });
  auth.state.delayMs = 30;
  const tokens = await Promise.all(Array.from({ length: 5 }, () => g.getToken()));
  assert.deepEqual(tokens, ["a2", "a2", "a2", "a2", "a2"]);
  assert.equal(auth.state.refreshCalls, 1);
  const f = readAuthFile(home)!;
  assert.equal(f.tokens.refresh_token, "r2");
  if (process.platform !== "win32") assert.equal(statSync(authPath(home)).mode & 0o777, 0o600);

  // Upstream rejected a2: forced refresh uses the rotated r2 (r1 would be invalid_grant).
  assert.equal(await g.getToken("a2"), "a3");
  assert.equal(readAuthFile(home)!.tokens.refresh_token, "r3");
  // A stale 401 for an old token returns the current live token without refreshing.
  const calls = auth.state.refreshCalls;
  assert.equal(await g.getToken("a2"), "a3");
  assert.equal(auth.state.refreshCalls, calls);
  assert.equal(g.status().state, "ready");
});

test("failed refresh backs off exponentially and never returns an expired token", async () => {
  const home = tempHome();
  let now = 1_000_000;
  seedTokens(home, auth.base, { expiresAt: now - 1 });
  const g = new GrokAuth({ home, issuer: auth.base, now: () => now });
  auth.state.failStatus = 500;
  await assert.rejects(g.getToken(), (e: ProxyError) => e.code === "grok_refresh_failed");
  assert.equal(auth.state.refreshCalls, 1);
  await assert.rejects(g.getToken(), (e: ProxyError) => e.code === "grok_auth_backoff");
  assert.equal(auth.state.refreshCalls, 1, "no network call during backoff");
  assert.equal(g.status().state, "error");
  now += 1_000; // first backoff is 1 s
  await assert.rejects(g.getToken(), (e: ProxyError) => e.code === "grok_refresh_failed");
  assert.equal(auth.state.refreshCalls, 2);
  now += 1_000; // second backoff is 2 s: still blocked
  await assert.rejects(g.getToken(), (e: ProxyError) => e.code === "grok_auth_backoff");
  for (let i = 0; i < 20; i++) { now += BACKOFF_CAP_MS; await g.getToken().catch(() => undefined); }
  const before = auth.state.refreshCalls;
  now += BACKOFF_CAP_MS - 1; // the cap holds: one more call only after the full cap
  await g.getToken().catch(() => undefined);
  assert.equal(auth.state.refreshCalls, before);
  now += 1;
  auth.state.failStatus = undefined;
  assert.equal(await g.getToken(), "a2");
  assert.equal(g.status().state, "ready");
});

test("invalid_grant marks the session as needing a login; a block signal trips accountBlocked", async () => {
  const home = tempHome();
  seedTokens(home, auth.base, { refresh: "gone", expiresAt: Date.now() - 1 });
  const g = new GrokAuth({ home, issuer: auth.base });
  await assert.rejects(g.getToken());
  assert.equal(g.status().state, "login_required");

  const home2 = tempHome();
  seedTokens(home2, auth.base, { expiresAt: Date.now() - 1 });
  auth.state.failStatus = 403;
  auth.state.failBody = { error: "access_denied", error_description: "Account has been suspended" };
  const g2 = new GrokAuth({ home: home2, issuer: auth.base });
  await assert.rejects(g2.getToken(), (e: ProxyError) => e.accountBlocked && e.status === 403);
});

test("missing auth.json is login_required", async () => {
  const g = new GrokAuth({ home: tempHome(), issuer: auth.base });
  assert.equal(g.status().state, "login_required");
  await assert.rejects(g.getToken(), (e: ProxyError) => e.code === "grok_login_required");
});
