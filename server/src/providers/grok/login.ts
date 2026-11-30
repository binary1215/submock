/**
 * One-time xAI OAuth login for the grok provider.
 *
 *   node dist/providers/grok/login.js            PKCE flow: open the printed URL; the callback lands on
 *                                                http://127.0.0.1:56121/callback (ephemeral port if busy),
 *                                                or paste the full redirect URL on stdin.
 *   node dist/providers/grok/login.js --device   Device-code flow (best for headless servers), only if
 *                                                discovery advertises device_authorization_endpoint.
 *
 * Uses GROK_HOME / GROK_AUTH_ISSUER / DATA_DIR like the provider. Never prints tokens.
 */
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  CLIENT_ID, DEFAULT_ISSUER, OAuthError, SCOPE, authPath, b64url, decodeJwtPayload, discover, pkcePair, postForm, saveTokens, tokenRequest,
  type Discovery, type TokenResponse,
} from "./oauth.js";

export const DEFAULT_CALLBACK_PORT = 56121;

export function authorizeUrl(d: Discovery, p: { redirectUri: string; challenge: string; state: string; nonce: string }): string {
  const u = new URL(d.authorization_endpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", CLIENT_ID);
  u.searchParams.set("redirect_uri", p.redirectUri);
  u.searchParams.set("scope", SCOPE);
  u.searchParams.set("code_challenge", p.challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("state", p.state);
  u.searchParams.set("nonce", p.nonce);
  return u.toString();
}

/** Extract the authorization code from a redirect URL, checking state. */
export function parseRedirect(input: string, expectedState: string): string {
  let u: URL;
  try { u = new URL(input.trim()); } catch { throw new Error("Not a URL. Paste the full redirect URL from the browser address bar."); }
  const error = u.searchParams.get("error");
  if (error) throw new Error(`Authorization failed: ${error.slice(0, 64)}`);
  if (u.searchParams.get("state") !== expectedState) throw new Error("State mismatch; start the login again.");
  const code = u.searchParams.get("code");
  if (!code) throw new Error("Redirect URL has no code.");
  return code;
}

export async function exchangeCode(d: Discovery, code: string, redirectUri: string, verifier: string, nonce: string): Promise<TokenResponse> {
  const tokens = await tokenRequest(d.token_endpoint, {
    grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: CLIENT_ID, code_verifier: verifier,
  });
  const claims = decodeJwtPayload(tokens.id_token);
  if (claims && claims.nonce !== undefined && claims.nonce !== nonce) throw new Error("ID token nonce mismatch.");
  return tokens;
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((ok, fail) => {
    const onError = (e: Error) => { server.off("listening", onListen); fail(e); };
    const onListen = () => { server.off("error", onError); ok((server.address() as AddressInfo).port); };
    server.once("error", onError);
    server.once("listening", onListen);
    server.listen(port, "127.0.0.1");
  });
}

export interface PkceOptions {
  port?: number;
  print: (line: string) => void;
  /** Lines typed by the user (stdin fallback). */
  lines?: AsyncIterable<string>;
}

export async function pkceLogin(d: Discovery, opts: PkceOptions): Promise<TokenResponse> {
  const { verifier, challenge } = pkcePair();
  const state = b64url(randomBytes(24));
  const nonce = b64url(randomBytes(24));
  let settle!: (code: string) => void;
  const codePromise = new Promise<string>(r => { settle = r; });

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") { res.writeHead(404).end(); return; }
    try {
      const code = parseRedirect(url.toString(), state);
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("Login complete. You can close this tab.");
      settle(code);
    } catch (e) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end((e as Error).message);
    }
  });
  let port: number;
  try { port = await listen(server, opts.port ?? DEFAULT_CALLBACK_PORT); }
  catch { port = await listen(server, 0); } // preferred port busy: fall back to an ephemeral one
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  try {
    opts.print("Open this URL in a browser and sign in with your xAI account:");
    opts.print(authorizeUrl(d, { redirectUri, challenge, state, nonce }));
    opts.print(`Waiting for the callback on ${redirectUri}`);
    opts.print("If the browser runs on another machine, paste the full redirect URL here and press Enter.");
    if (opts.lines) {
      void (async () => {
        for await (const line of opts.lines!) {
          if (!line.trim()) continue;
          try { settle(parseRedirect(line, state)); return; } catch (e) { opts.print((e as Error).message); }
        }
      })().catch(() => undefined);
    }
    const code = await codePromise;
    return await exchangeCode(d, code, redirectUri, verifier, nonce);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}

export interface DeviceOptions {
  print: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

export async function deviceLogin(d: Discovery, opts: DeviceOptions): Promise<TokenResponse> {
  if (!d.device_authorization_endpoint) throw new Error("xAI discovery does not advertise device authorization; use the browser flow.");
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const start = await postForm(d.device_authorization_endpoint, { client_id: CLIENT_ID, scope: SCOPE });
  if (typeof start.device_code !== "string") throw new Error("Device authorization returned no device_code.");
  opts.print(`Open ${String(start.verification_uri_complete ?? start.verification_uri)} and enter code: ${String(start.user_code)}`);
  let interval = typeof start.interval === "number" && start.interval >= 0 ? start.interval : 5;
  const deadline = Date.now() + (typeof start.expires_in === "number" ? start.expires_in : 900) * 1000;
  while (Date.now() < deadline) {
    await sleep(interval * 1000);
    try {
      return await tokenRequest(d.token_endpoint, {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: start.device_code, client_id: CLIENT_ID,
      });
    } catch (e) {
      if (!(e instanceof OAuthError)) throw e;
      if (e.code === "authorization_pending") continue;
      if (e.code === "slow_down") { interval += 5; continue; }
      throw new Error(`Device login failed: ${e.code}`);
    }
  }
  throw new Error("Device code expired; start the login again.");
}

async function main(argv: string[]): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("Usage: node dist/providers/grok/login.js [--device] [--port N]");
    return;
  }
  const home = process.env.GROK_HOME || join(resolve(process.env.DATA_DIR ?? "./data"), "grok");
  const issuer = process.env.GROK_AUTH_ISSUER || DEFAULT_ISSUER;
  const portArg = argv.indexOf("--port");
  const port = portArg >= 0 ? Number(argv[portArg + 1]) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw new Error("--port must be 0-65535");
  const print = (line: string) => console.log(line);

  const d = await discover(issuer);
  let tokens: TokenResponse;
  if (argv.includes("--device")) {
    tokens = await deviceLogin(d, { print });
  } else {
    if (d.device_authorization_endpoint) print("Tip: --device uses the device-code flow, best for headless servers.");
    const rl = createInterface({ input: process.stdin, terminal: false });
    try { tokens = await pkceLogin(d, { port, print, lines: rl }); } finally { rl.close(); }
  }
  saveTokens(home, d.issuer, tokens);
  print(`Logged in. Tokens saved to ${authPath(home)} (mode 0600).${tokens.refresh_token ? "" : " Warning: no refresh token was issued."}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(() => process.exit(0), (e: Error) => {
    console.error(`grok login failed: ${e instanceof OAuthError ? e.code : e.message}`);
    process.exit(1);
  });
}
