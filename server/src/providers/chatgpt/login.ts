/**
 * ChatGPT OAuth login (PKCE), ported from GPTMock `infra/oauth.py` + `cli.py cmd_login`.
 *
 *   node dist/providers/chatgpt/login.js
 *
 * Starts a callback server on port 1455 (bind address CHATGPT_LOGIN_BIND, default 127.0.0.1),
 * prints the authorize URL, and also accepts the full redirect URL pasted on stdin for machines
 * the browser cannot reach. Writes auth.json into CHATGPT_HOME.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { ChatGptAuth, OAUTH_SCOPE } from "./auth.js";
import { homeFromEnv } from "./index.js";

export const REQUIRED_PORT = 1455;
export const REDIRECT_URI = `http://localhost:${REQUIRED_PORT}/auth/callback`;

const SUCCESS_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8" /><title>Login successful</title></head>
<body><div style="max-width: 640px; margin: 80px auto; font-family: system-ui, sans-serif;">
<h1>Login successful</h1><p>You can close this window and return to the terminal.</p></div></body></html>
`;

export interface Pkce { verifier: string; challenge: string }

export function generatePkce(): Pkce {
  const verifier = randomBytes(64).toString("hex");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export function authorizeUrl(auth: ChatGptAuth, pkce: Pkce, state: string, redirectUri = REDIRECT_URI): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: auth.clientId,
    redirect_uri: redirectUri,
    scope: OAUTH_SCOPE,
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
    id_token_add_organizations: "true",
    codex_cli_simplified_flow: "true",
    state,
  });
  return `${auth.issuer}/oauth/authorize?${params}`;
}

export const stateMatches = (got: unknown, want: string): boolean =>
  typeof got === "string" && got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));

/** Exchange an authorization code and persist auth.json. */
export async function exchangeCode(auth: ChatGptAuth, code: string, pkce: Pkce, redirectUri = REDIRECT_URI): Promise<void> {
  const res = await fetch(`${auth.issuer}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: auth.clientId, code_verifier: pkce.verifier }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`token exchange failed (HTTP ${res.status})`);
  const payload = await res.json() as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  if (!s(payload.access_token)) throw new Error("token exchange returned no access token");
  auth.saveLogin({ id_token: s(payload.id_token), access_token: s(payload.access_token), refresh_token: s(payload.refresh_token) });
}

/** Parse a callback/redirect URL into code + state. */
export function parseRedirect(raw: string): { code?: string; state?: string } {
  try {
    const url = new URL(raw.trim(), "http://localhost");
    return { code: url.searchParams.get("code") ?? undefined, state: url.searchParams.get("state") ?? undefined };
  } catch { return {}; }
}

export interface LoginOptions {
  auth: ChatGptAuth;
  bind?: string;
  port?: number;
  stdin?: NodeJS.ReadableStream;
  log?: (line: string) => void;
}

/** Run the login flow; resolves 0 on success, non-zero on failure. */
export async function runLogin(opts: LoginOptions): Promise<number> {
  const { auth } = opts;
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const port = opts.port ?? REQUIRED_PORT;
  const redirectUri = `http://localhost:${port}/auth/callback`;
  const pkce = generatePkce();
  const state = randomBytes(32).toString("hex");
  let done = false;
  let server: Server | undefined;
  let rl: ReturnType<typeof createInterface> | undefined;

  return await new Promise<number>(resolveExit => {
    const finish = (code: number) => {
      if (done) return;
      done = true;
      rl?.close();
      setTimeout(() => server?.close(), 500).unref();
      server?.closeIdleConnections?.();
      resolveExit(code);
    };
    const complete = async (code: string): Promise<boolean> => {
      try {
        await exchangeCode(auth, code, pkce, redirectUri);
        log(`Login successful. Tokens saved to ${auth.path}`);
        return true;
      } catch (error) {
        log(`ERROR: ${(error as Error).message}`);
        return false;
      }
    };

    server = createServer(async (req, res) => {
      const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");
      if (pathname !== "/auth/callback") { res.writeHead(404).end("Not Found"); return; }
      const code = searchParams.get("code");
      if (!code) { res.writeHead(400).end("Missing auth code"); return; }
      if (!stateMatches(searchParams.get("state"), state)) { res.writeHead(400).end("Invalid OAuth state"); return; }
      if (done) { res.writeHead(409).end("Login already completed"); return; }
      const ok = await complete(code);
      if (ok) res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(SUCCESS_HTML);
      else res.writeHead(500).end("Token exchange failed");
      finish(ok ? 0 : 1);
    });
    server.on("error", (error: NodeJS.ErrnoException) => {
      log(`ERROR: ${error.message}`);
      finish(error.code === "EADDRINUSE" ? 13 : 1);
    });
    server.listen(port, opts.bind ?? "127.0.0.1", () => {
      log(`Starting local login server on http://localhost:${port}`);
      log(`Open this URL in a browser to log in:\n${authorizeUrl(auth, pkce, state, redirectUri)}`);
      log("If the browser can't reach this machine, paste the full redirect URL here and press Enter:");
    });

    rl = createInterface({ input: opts.stdin ?? process.stdin, terminal: false });
    rl.on("line", async line => {
      if (done || !line.trim()) return;
      const { code, state: got } = parseRedirect(line);
      if (!code) { log("Input did not contain an auth code. Ignoring."); return; }
      if (!stateMatches(got, state)) { log("Missing or mismatched OAuth state. Ignoring pasted URL for safety."); return; }
      log("Received redirect URL. Completing login without callback...");
      if (await complete(code)) finish(0);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const auth = new ChatGptAuth({
    home: homeFromEnv(resolve(process.env.DATA_DIR ?? "./data")),
    issuer: process.env.CHATGPT_ISSUER?.trim() || undefined,
    clientId: process.env.CHATGPT_CLIENT_ID?.trim() || undefined,
  });
  runLogin({ auth, bind: process.env.CHATGPT_LOGIN_BIND?.trim() || "127.0.0.1" }).then(code => process.exit(code));
}
