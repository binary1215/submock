/** Local fakes for the grok tests: an xAI auth server and an API server. No real network. */
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "../../types.js";
import { clearDiscoveryCache, writeAuthFile } from "./oauth.js";

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function serve(handler: (req: IncomingMessage, res: ServerResponse, text: string) => void | Promise<void>) {
  const server = createServer((req, res) => { void body(req).then(t => handler(req, res, t)); });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, close: () => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }) };
}

const json = (res: ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
};

export const jwt = (claims: JsonObject): string =>
  `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.`;

export interface FakeAuthState {
  refreshCalls: number;
  validRefresh: Set<string>;
  counter: number;
  /** Respond to refresh with this HTTP status (and optional body) instead of tokens. */
  failStatus?: number;
  failBody?: JsonObject;
  delayMs: number;
  discovery?: (base: string) => JsonObject;
  forms: Array<Record<string, string>>;
  idTokenNonce?: string;
  devicePolls: number;
}

export async function fakeAuthServer() {
  const state: FakeAuthState = { refreshCalls: 0, validRefresh: new Set(["r1"]), counter: 1, delayMs: 0, forms: [], devicePolls: 0 };
  const s = await serve(async (req, res, text) => {
    const base = s.base;
    if (req.method === "GET" && req.url === "/.well-known/openid-configuration") {
      json(res, 200, state.discovery?.(base) ?? {
        issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, device_authorization_endpoint: `${base}/device`,
      });
      return;
    }
    const form = Object.fromEntries(new URLSearchParams(text));
    state.forms.push(form);
    if (req.url === "/device") { json(res, 200, { device_code: "dc1", user_code: "ABCD-EFGH", verification_uri: `${base}/activate`, expires_in: 60, interval: 0 }); return; }
    if (req.url !== "/token") { json(res, 404, {}); return; }
    if (form.grant_type === "refresh_token") {
      state.refreshCalls++;
      if (state.delayMs) await new Promise(r => setTimeout(r, state.delayMs));
      if (state.failStatus) { json(res, state.failStatus, state.failBody ?? { error: "server_error" }); return; }
      if (!state.validRefresh.has(form.refresh_token)) { json(res, 400, { error: "invalid_grant" }); return; }
      state.validRefresh.delete(form.refresh_token); // single-use, rotating
      const n = ++state.counter;
      state.validRefresh.add(`r${n}`);
      json(res, 200, { access_token: `a${n}`, refresh_token: `r${n}`, expires_in: 3600, token_type: "Bearer" });
    } else if (form.grant_type === "authorization_code") {
      json(res, 200, { access_token: "a-login", refresh_token: "r-login", expires_in: 3600, id_token: jwt({ nonce: state.idTokenNonce ?? "x" }) });
    } else if (form.grant_type === "urn:ietf:params:oauth:grant-type:device_code") {
      if (state.devicePolls++ === 0) { json(res, 400, { error: "authorization_pending" }); return; }
      json(res, 200, { access_token: "a-device", refresh_token: "r-device", expires_in: 3600 });
    } else json(res, 400, { error: "unsupported_grant_type" });
  });
  clearDiscoveryCache();
  return { ...s, state };
}

export interface ApiRequest { path: string; headers: IncomingMessage["headers"]; body: JsonObject }

export const sse = (events: JsonObject[], done = false): string =>
  events.map(e => `data: ${JSON.stringify(e)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : "");

/** API fake: `reply` decides each answer; every request is recorded. */
export async function fakeApiServer() {
  const requests: ApiRequest[] = [];
  let reply: (r: ApiRequest, res: ServerResponse) => void = (_r, res) => json(res, 500, {});
  const s = await serve((req, res, text) => {
    const r = { path: req.url ?? "", headers: req.headers, body: text ? JSON.parse(text) : {} };
    requests.push(r);
    reply(r, res);
  });
  return {
    ...s, requests,
    onRequest(fn: (r: ApiRequest, res: ServerResponse) => void) { reply = fn; },
    stream(res: ServerResponse, events: JsonObject[], done = false) {
      res.writeHead(200, { "content-type": "text/event-stream" }).end(sse(events, done));
    },
    json,
  };
}

export const tempHome = (): string => mkdtempSync(join(tmpdir(), "grok-test-"));

export function seedTokens(home: string, issuer: string, opts: { access?: string; refresh?: string; expiresAt: number }): void {
  writeAuthFile(home, {
    version: 1, issuer, client_id: "test", updated_at: new Date().toISOString(),
    tokens: { access_token: opts.access ?? "a1", refresh_token: opts.refresh ?? "r1", expires_at: opts.expiresAt },
  });
}

/** Set GROK_* env for one test and return a restore function. */
export function withEnv(vars: Record<string, string | undefined>): () => void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  return () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
}
