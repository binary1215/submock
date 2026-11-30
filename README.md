# submock

**English** | [한국어](README.ko.md)

**One self-hosted proxy that lets any Anthropic-Messages or OpenAI-Responses client use your personal Claude, ChatGPT, Grok and Gemini subscriptions.**

```text
Claude Code ── /v1/messages ───┐                            ┌─ claude  : official Claude CLI (Agent SDK worker)  [messages]
Codex / OpenCode ─ /v1/responses┼─ router (model → provider) ┼─ chatgpt : ChatGPT Codex backend (OAuth)          [responses]
LiteLLM / curl ────────────────┘                            ├─ grok    : api.x.ai with xAI OAuth                   [responses]
                                                            └─ gemini  : official Antigravity CLI (agy)            [responses]
```

- **Any client, any model.** Both endpoints serve every model. When the client protocol matches the provider's, the stream passes through untouched; otherwise a Messages ⇄ Responses translator maps the request and the SSE stream. Claude Code can use GPT; Codex can use Claude.
- **Official clients where it matters.** Claude and Gemini run their vendors' own CLIs. ChatGPT and Grok use the same OAuth flows their CLIs and LiteLLM use, with no client impersonation.
- **Tools stay on the client.** The proxy never executes a tool. Tool calls are returned to the client; results come back in the next request.
- **Reasoning state survives the round trip.** Claude signed thinking and OpenAI encrypted reasoning travel through the client in AES-GCM capsules bound to provider, model and client key.
- **Fails closed.** A provider without a subscription login is refused locally. An account-block signal (`TOS_VIOLATION`, "organization has been disabled", …) pauses that provider permanently instead of retrying.
- **Quiet logs.** One JSON line per request: ids, status, timing, token counts. Never prompts, outputs, tokens or upstream error bodies.

> **Status (2026-11-30).** 244 unit/integration tests and a container smoke test pass in CI against fake upstreams. **No provider has been exercised with a real subscription through this proxy yet**; see [Verification](#verification).

---

## Contents
[Quick start](#quick-start) · [Logins](#provider-logins) · [Clients](#connecting-clients) · [Model names](#model-names) · [Endpoints](#endpoints) · [Configuration](#configuration) · [Support matrix](#support-matrix) · [Limits](#known-limits) · [Conversations](#keeping-conversations-intact) · [Security](#security-model) · [Architecture](#architecture) · [Development](#development) · [Policy](#terms-and-account-risk)

## Quick start

Requirements: Docker with Compose v2, network access on first start, and a paid subscription for each provider you want.

```sh
git clone https://github.com/binary1215/submock.git && cd submock
cp .env.example .env            # set LAN_BIND_IP, PROXY_API_KEYS, STATE_KEY (see below)
docker compose pull             # public image ghcr.io/binary1215/submock:latest
# log in to the providers you use (next section), then:
docker compose up -d
curl -s http://<LAN_BIND_IP>:18080/health
curl -s -H "Authorization: Bearer <key>" http://<LAN_BIND_IP>:18080/v1/status
```

Minimal `.env`:

```dotenv
LAN_BIND_IP=192.0.2.10
PROXY_API_KEYS=change-me-long-random      # comma separated; clients send one of these
STATE_KEY=                                # openssl rand -base64 32  (keep stable)
```

The image contains only this project's code. On first start the entrypoint installs the **Claude Code CLI**, the **Claude Agent SDK** worker dependencies and the **Antigravity CLI** from their official sources into the `tools` volume, verifying agy by SHA-512. Later starts reuse them. Build locally instead with `docker compose build`.

## Provider logins

Every provider is enabled. A provider is used once it is logged in. Until then its requests get `503 <provider>_login_required` and its models are hidden from `/v1/models`. `GET /v1/status` shows each provider's state.

| Provider | Subscription | Log in |
|---|---|---|
| ChatGPT | Plus / Pro / Team | `docker compose run --rm -p 127.0.0.1:1455:1455 router node dist/providers/chatgpt/login.js` → open the printed URL. If the callback can't reach the container, paste the final redirect URL into the terminal. An existing GPTMock `auth.json` can be copied to the `router-data` volume under `chatgpt/`. |
| Grok | SuperGrok / X Premium+ | `docker compose run --rm router node dist/providers/grok/login.js --device` (device code; drop `--device` for the browser flow). `XAI_API_KEY` uses a pay-per-token key instead. |
| Claude | Pro / Max | Either set `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`), or set `CLAUDE_AUTH_SOURCE=claude_cli` and run `docker compose run --rm -it router claude auth login` (stored in the `claude-config` volume; optional `CLAUDE_AUTH_AUTO_REFRESH=true`). |
| Gemini | Google AI Pro / Ultra | **Read [Terms and account risk](#terms-and-account-risk) first.** Logging in is the opt-in: `docker compose run --rm -it router agy`. Work through [spike/agy/SPIKE.md](spike/agy/SPIKE.md) on a dedicated account before relying on it. `DISABLE_PROVIDERS=gemini` switches it off. |

## Connecting clients

Use the proxy directly (plain model ids) or through LiteLLM (suffixed names, see [Model names](#model-names)).

**Claude Code** (Anthropic Messages)

```sh
export ANTHROPIC_BASE_URL=http://192.0.2.10:18080
export ANTHROPIC_AUTH_TOKEN=<proxy key>          # sent as Authorization: Bearer
export ANTHROPIC_MODEL=claude-opus-5-5           # or gpt-6.2-sol, grok-4.7, …
claude
```

**Codex** (`~/.codex/config.toml`, OpenAI Responses)

```toml
model = "gpt-6.2-sol"            # or claude-opus-5-5, grok-4.7, …
model_provider = "submock"

[model_providers.submock]
name = "submock"
base_url = "http://192.0.2.10:18080/v1"
env_key = "SUBMOCK_API_KEY"      # export SUBMOCK_API_KEY=<proxy key>
wire_api = "responses"
```

Codex sends `store: false` and replays the full history itself, which is what the proxy expects.

**curl**

```sh
# Messages
curl -s http://192.0.2.10:18080/v1/messages -H "x-api-key: $KEY" -H 'content-type: application/json' \
  -d '{"model":"gpt-6.2-sol","max_tokens":256,"messages":[{"role":"user","content":"Reply with OK."}]}'
# Responses
curl -s http://192.0.2.10:18080/v1/responses -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"claude-opus-5-5","input":"Reply with OK.","store":false}'
```

**LiteLLM.** Generate the model list for your proxy address and merge it into LiteLLM's `model_list`:

```sh
cp registry/hosts.example.toml registry/hosts.local.toml   # set [proxy] base_url
python gateway/generate.py --hosts registry/hosts.local.toml --out -
```

Set `SUBMOCK_API_KEY` in LiteLLM's environment to one of `PROXY_API_KEYS`. If LiteLLM already keeps models in its database, compare with `/model/info` before adding.

## Model names

Models are declared once in [`registry/models.toml`](registry/models.toml). The suffix names the **client protocol**, for every provider:

| Name | Use from | LiteLLM deployment |
|---|---|---|
| `<id>` | the proxy directly, either endpoint | — |
| `<id>-claude` | Anthropic Messages clients (Claude Code, …) | `anthropic/<id>`, proxy root |
| `<id>-openai` | OpenAI Responses clients (Codex, OpenCode, …) | `openai/<id>`, proxy `/v1`, `mode: responses` |

Examples: `gpt-6.2-sol-claude` is GPT in Claude Code, and `claude-opus-5-5-openai` is Claude in Codex. ChatGPT `-fast` variants (priority service tier) follow the same rule, e.g. `gpt-6.2-sol-fast-openai`. Claude's old `<id>-codex` still routes on the proxy but is not listed or generated.

Current registry: Claude `opus/sonnet/haiku-5-5`, `fable-5-2`; GPT `6.2-sol/astra`, `6.1-sol/terra`, `6-astra/sol/luna`, `5.6-sol/terra/luna` (+ `-fast`); Grok `4.7`, `4.6`, `4.5`, `4.3`, `build-0.1`, `4.20-*`; Gemini `4-neon/hydrogen/carbon-*`. Availability depends on your account; check `GET /v1/models`.

## Endpoints

| Route | Notes |
|---|---|
| `POST /v1/messages` | Anthropic Messages, streaming or not, any model |
| `POST /v1/responses` | OpenAI Responses, streaming or not, any model; stateless (`store:false`) |
| `POST /v1/responses/compact` | Standalone compaction (Claude models) |
| `POST /v1/images/generations` | Image generation on the ChatGPT subscription (PNG) |
| `GET /v1/models` | Connected models; Anthropic shape when `anthropic-version` is sent, OpenAI shape otherwise |
| `GET /v1/status` | Per-provider credential state, cooldowns, blocks (authenticated) |
| `GET /health` | Liveness only, unauthenticated |
| `POST /v1/messages/count_tokens` | `501`: not available on subscription backends |

Authenticate with `Authorization: Bearer <key>` or `x-api-key: <key>`.

## Configuration

All settings are environment variables (see [`compose.yaml`](compose.yaml) and [`.env.example`](.env.example)). Secrets come only from the environment and are never logged.

**Core**

| Variable | Default | Meaning |
|---|---|---|
| `PROXY_API_KEYS` | — (required) | Accepted client keys, comma separated |
| `STATE_KEY` | — (required) | Base64 32-byte key for reasoning-state capsules. Rotating it ends in-flight conversations' reasoning replay |
| `STATE_TTL_SECONDS` | `7776000` (90 days, max 365) | Capsule lifetime; long-running conversations need it long |
| `UPSTREAM_TIMEOUT_MS` | `600000` | Per-turn timeout (also for image generation and compaction) |
| `SHUTDOWN_DRAIN_SECONDS` | `120` | On stop, finish running turns for up to this long; keep compose `stop_grace_period` above it |
| `MAX_REQUEST_BYTES` | `67108864` (64 MiB) | Client request body ceiling (long sessions with screenshots grow) |
| `SSE_MAX_EVENT_BYTES` | `33554432` (32 MiB) | Largest single upstream event (e.g. a base64 image) |
| `DISABLE_PROVIDERS` | — | Providers to switch off entirely, e.g. `gemini` |
| `HOST` / `PORT` | `0.0.0.0` / `8080` (image) | Listen address inside the container; publish with `LAN_BIND_IP`/`ROUTER_PORT` |
| `DATA_DIR`, `TOOLS_DIR`, `REGISTRY_PATH` | `/data`, `/tools`, bundled | Paths (rarely changed) |
| `CLAUDE_CODE_VERSION` | `2.1.322` | Claude Code CLI version installed into `/tools` |
| `AGY_URL` + `AGY_SHA512` | latest | Pin the agy release (values from its manifest); `SKIP_AGY=true` skips it |

**Claude** — `CLAUDE_AUTH_SOURCE` (`configured` | `claude_cli`), `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`, `CLAUDE_AUTH_AUTO_REFRESH`, `CLAUDE_CLI_MAX_SESSIONS` (8), `CLAUDE_CLI_CAPACITY_WAIT_MS` (30000, wait for a free worker before 503), `CLAUDE_CLI_SESSION_TTL_SECONDS` (3600), `CLAUDE_CLI_AUTO_COMPACT_WINDOW`. Responses clients on Claude: `RESPONSES_APPLY_PATCH_MODE` (`reject` | `validated`), `RESPONSES_DEVELOPER_MESSAGE_MODE` (`reject` | `hoist`), `RESPONSES_MAX_OUTPUT_TOKENS` (8192), `RESPONSES_THINKING_BUDGET_TOKENS` (1024).

**ChatGPT** — `CHATGPT_REASONING_EFFORT` (`medium`), `CHATGPT_REASONING_SUMMARY` (`auto`), `CHATGPT_OUTPUT_TOKEN_POLICY` (`omit` drops unenforceable `max_output_tokens`; `reject` returns 400).

**Grok** — `GROK_WIRE` (`responses`, as LiteLLM's xAI config; `chat` uses `/chat/completions`), `GROK_API_BASE` (`https://api.x.ai/v1`), `XAI_API_KEY` (use an API key instead of OAuth).

**Gemini** — `GEMINI_MANAGE_SETTINGS` (`true` in compose: write agy's deny-all tool policy), `GEMINI_MAX_CONCURRENT` (1), `GEMINI_MIN_INTERVAL_MS` (3000), `GEMINI_COOLDOWN_SECONDS` (1800 after any 429), `GEMINI_MAX_SESSIONS` (6; idle sessions send no requests), `GEMINI_SESSION_TTL_SECONDS` (1800).

## Support matrix

| Feature | Claude | ChatGPT | Grok | Gemini |
|---|---|---|---|---|
| `/v1/messages` and `/v1/responses` | ✓ | ✓ | ✓ | ✓ |
| Streaming and non-streaming | ✓ | ✓ | ✓ | ✓ |
| Client tool calls (relayed, never executed) | ✓ | ✓ | ✓ | ✓ (MCP broker) |
| Reasoning replay across turns | ✓ signed thinking | ✓ encrypted reasoning | ✓ when the client asks | — |
| Prompt caching | ✓ `cache_control` | ✓ `prompt_cache_key` | pass-through | — |
| Cached-token usage reported | ✓ | ✓ | ✓ | if agy reports it |
| Image input | ✓ | ✓ | ✓ | ✗ (agy input is text-only) |
| PDF input | Messages only | via `input_file` | — | ✗ |
| Image generation | — | ✓ `/v1/images/generations` | — | — |
| Standalone compaction | ✓ | — | — | — |

## Known limits

- **Not implemented by design:** Chat Completions, Ollama API, embeddings, `store:true` / `previous_response_id` / background Responses, admin UI and per-key quotas (use LiteLLM for keys, budgets and logs).
- **Claude** runs only through the official CLI. Forcing a specific tool, sampling/stop overrides, Anthropic server tools (so **Claude Code's WebSearch does not work**) and `count_tokens` would need direct API calls with the subscription token, which this project avoids.
- **Messages clients on GPT/Grok/Gemini:** `cache_control` has no equivalent and is dropped; Anthropic server tools are dropped on agent turns; thinking from another provider is not replayed.
- **Switching models mid-conversation** (Messages clients on GPT/Grok/Gemini): the earlier model's hidden reasoning cannot transfer, so it is left out and the response carries `x-submock-reasoning-dropped: <n>` (also logged); the visible history continues as is. Expired reasoning is handled the same way. A corrupted capsule or one issued to another client key is a `409 invalid_reasoning_state`. Responses clients on Claude get the same treatment for earlier turns; only the signed thinking of the turn being continued (before a pending tool call) is required, so losing that one is a `409`.
- **Gemini** is text-only and its agy output parsing is unverified against the real binary.
- Conversations started on the old claudemock or GPTMock proxies cannot continue their reasoning state here; start new ones.

## Verification

| Layer | State |
|---|---|
| Unit and integration tests (fake upstreams, no credentials) | 244 pass on Windows and Linux (CI) |
| Container: first-start tool install, second start, `/health`, `/v1/status` | passes in CI |
| Real subscriptions through this proxy | **not yet**. Open points: ChatGPT 429 body shape; xAI accepting OAuth on `/responses`, refresh-token rotation, device login; Claude Code ⇄ GPT translation with real tool loops; every item in [spike/agy/SPIKE.md](spike/agy/SPIKE.md) |

## Keeping conversations intact

The proxy stores no conversations: clients resend their full history every turn, so a restart or an evicted worker never loses the visible conversation. What can be lost is hidden state, and the defaults are set to avoid it:

| Risk | Behaviour |
|---|---|
| Long-running conversation | Reasoning capsules live 90 days (`STATE_TTL_SECONDS`, up to 365). An expired or other-model capsule in an *earlier* turn is left out and reported (`x-submock-reasoning-dropped`); only state the current turn depends on (Claude's signed thinking before a pending tool call) or a corrupted/foreign-key capsule fails with `409`. |
| Many conversations | Claude keeps up to `CLAUDE_CLI_MAX_SESSIONS` live workers. A new conversation recycles the least recently used idle worker (its next turn re-imports the client's history) or waits up to `CLAUDE_CLI_CAPACITY_WAIT_MS` instead of failing at once. Gemini keeps more idle sessions (6) at the same request rate. ChatGPT and Grok hold no session state. |
| Restart / redeploy | `docker compose stop` drains: new turns get `503 shutting_down` (clients retry), running turns finish within `SHUTDOWN_DRAIN_SECONDS`. |
| Large turns | Request bodies up to 64 MiB and upstream events up to 32 MiB (base64 images) by default. |

Operations:

- **Back up `STATE_KEY`** with your `.env`. Losing or rotating it ends reasoning continuity for every ongoing conversation.
- Back up the volumes `router-data` (ChatGPT/Grok logins, breaker state), `claude-config`, `gemini-config` (agy settings and stored conversations). `tools` can be recreated.
- `GET /v1/status` shows per-provider counters, e.g. Claude `imports` (conversations rebuilt from history), `evictions`, `capacityWaits`, `capacityRejections`. Rising rejections mean `CLAUDE_CLI_MAX_SESSIONS` is too low for your load (each worker costs memory).

## Security model

- Provider containers bind to `LAN_BIND_IP` only and require a client key; `/health` reveals nothing else.
- Keys are compared in constant time over SHA-256 digests; the log carries only a key fingerprint.
- No tool is ever executed by the proxy. Built-in CLI tools are removed (Claude) or denied by policy in a sandbox with an empty workspace and temp dir (Gemini); the Gemini provider refuses to start agy if the policy is missing.
- Credentials live in volumes (`router-data`, `claude-config`, `gemini-config`), written atomically with mode 0600; token refresh is single-flight with backoff and never returns an expired token.
- The read-only root filesystem keeps installed CLIs from self-updating inside a running container.
- Reasoning capsules are authenticated and bound to provider, model and client key; foreign or tampered capsules are dropped, not forwarded.

## Architecture

```text
server/src/
  app.ts, front.ts        HTTP surface; one turn = route → translate → provider → stream/accumulate → commit
  translate/              messagesToResponses.ts, responsesToMessages*.ts (+ identity pass-through)
  providers/claude/       CLI session pool + Agent SDK worker (server/worker/claude), credentials, compaction
  providers/chatgpt/      OAuth login/refresh, Codex request building, effort validation, images
  providers/grok/         xAI OAuth (PKCE/device), /responses or /chat wire
  providers/gemini/       agy sessions, MCP tool broker, event mapping, deny-all settings, pacing/cooldown
  registry.ts, state.ts, readiness.ts, breaker.ts, sse.ts, usage.ts
server/scripts/           bootstrap.mjs (entrypoint, tool install), fetch-agy.mjs (verified agy download)
registry/models.toml      single model registry
gateway/generate.py       LiteLLM model list generator
providers/claude|chatgpt  original claudemock / GPTMock trees (git subtree), kept as reference
```

Design notes and the decision record are in [DESIGN.md](DESIGN.md).

## Development

```sh
cd server && npm ci && npm test                   # proxy (Node 22+, no network, no credentials)
cd server/worker/claude && npm ci && npm test     # Claude Agent SDK worker
python -m unittest discover -s gateway            # registry / LiteLLM generator
python gateway/generate.py --check
```

CI (`.github/workflows/ci.yml`) runs these, builds the image, smoke-tests a first and second container start, then pushes `ghcr.io/binary1215/submock` (`latest`, `sha-*`, semver tags) on `main` and `v*` tags. Actions are pinned to commit SHAs.

## Terms and account risk

Using a consumer subscription behind a proxy can conflict with the provider's terms, and accounts have been suspended for it:

- **Gemini:** Antigravity's terms (§6) prohibit accessing the service with third-party software and name OAuth use in third-party tools as a breach. Waves of `TOS_VIOLATION` suspensions were reported throughout 2026. Running the official `agy` avoids client impersonation but not the terms.
- **Claude:** Anthropic's 2026 consumer terms restrict subscription use outside its own products; enforcement waves were reported.
- **ChatGPT / Grok:** both vendors publicly support subscription sign-in in some third-party tools; a personal proxy is not a named integration.

Use dedicated accounts where losing access matters, keep request rates human-scale, and treat this as personal infrastructure. You are responsible for complying with each provider's terms.

## Credits

Built from [binary1215/claudemock](https://github.com/binary1215/claudemock) (fork of [MehdiMohseni82/claude-code-proxy](https://github.com/MehdiMohseni82/claude-code-proxy)) and [binary1215/GPTMock](https://github.com/binary1215/GPTMock) (fork of [rapidrabbit76/GPTMock](https://github.com/rapidrabbit76/GPTMock), originally [RayBytes/chatmock](https://github.com/RayBytes/chatmock)), both MIT licensed. Their history is preserved under `providers/`. The Codex `apply_patch` grammar is reproduced under Apache-2.0 ([notice](licenses/CODEX-NOTICE.md)).

This project is released under the [MIT License](LICENSE). Third-party CLIs (Claude Code, Claude Agent SDK, Antigravity CLI) are downloaded from their vendors at runtime and are governed by their own terms.
