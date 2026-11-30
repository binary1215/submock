# submock

**One proxy** that lets any Anthropic-Messages or OpenAI-Responses client use personal **Claude, ChatGPT and Grok subscriptions**, plus **Gemini** through the official `agy` CLI (unverified against the real binary yet).

Every provider is enabled: a provider is used once its subscription is logged in on the proxy. Until then its requests get `503 <provider>_login_required` without touching the upstream, and its models are hidden from `/v1/models`.

```text
Claude Code ── /v1/messages ──┐                          ┌─ claude  : official Claude CLI (Agent SDK worker)   [messages]
Codex/OpenCode ─ /v1/responses ┼─ router (model → provider) ┼─ chatgpt : ChatGPT Codex backend (OAuth)            [responses]
LiteLLM ───────────────────────┘                          ├─ grok    : api.x.ai with xAI OAuth (as LiteLLM does)  [responses]
                                                           └─ gemini  : official agy CLI, opt-in                 [responses]
```

- Same protocol on both sides → events pass through untouched. Otherwise a Messages ⇄ Responses translator maps the request and the SSE stream.
- Opaque reasoning state (Claude signed thinking, OpenAI encrypted reasoning) round-trips through the client in AES-GCM capsules bound to provider, model and client key.
- The proxy never executes tools. Tool calls go back to the client; results come in the next request.
- A provider that reports an account-block signal (`TOS_VIOLATION`, "organization has been disabled", …) is paused permanently (`data/blocked-providers.json`) instead of being retried.
- Logs are one JSON line per request with ids, status, timing and token counts — never prompts, outputs, tokens or upstream error bodies.

## Endpoints
| Route | Notes |
|---|---|
| `POST /v1/messages` | Anthropic Messages, stream or not, any model |
| `POST /v1/responses` | OpenAI Responses, stream or not, any model (`store:false` semantics) |
| `POST /v1/responses/compact` | Claude models |
| `POST /v1/images/generations` | ChatGPT subscription |
| `GET /v1/models` | OpenAI or Anthropic shape (by `anthropic-version` header) |
| `GET /v1/status` | per-provider credential readiness (authenticated) |
| `GET /health` | liveness only |

Auth: `Authorization: Bearer <key>` or `x-api-key: <key>` from `PROXY_API_KEYS`. Models come from [`registry/models.toml`](registry/models.toml).

**Model names** — the suffix names the client protocol, for every provider:

| Name | Client | LiteLLM deployment |
|---|---|---|
| `<id>-claude` | Anthropic Messages (Claude Code, …) | `anthropic/<id>`, proxy root |
| `<id>-openai` | OpenAI Responses (Codex, OpenCode, …) | `openai/<id>`, proxy `/v1`, `mode: responses` |
| `<id>` | direct to the proxy, either endpoint | — |

e.g. `gpt-6.2-sol-claude` = GPT in Claude Code, `claude-opus-5-5-openai` = Claude in Codex. Fast variants follow the same rule (`gpt-6.2-sol-fast-openai`). Claude's old `<id>-codex` still routes on the proxy but is not generated for LiteLLM. `python gateway/generate.py --hosts registry/hosts.local.toml --out -` prints the LiteLLM model list.

## Run
```sh
cp .env.example .env                      # fill in
docker compose pull                       # public image ghcr.io/binary1215/submock (or: docker compose build)
docker compose run --rm -p 127.0.0.1:1455:1455 router node dist/providers/chatgpt/login.js
docker compose run --rm router node dist/providers/grok/login.js --device
docker compose up -d
```
The image contains only this project's code. On first start the entrypoint installs the Claude Code CLI, the Claude Agent SDK worker dependencies and the Antigravity CLI from their official sources into the `tools` volume (network required; versions via `CLAUDE_CODE_VERSION`, `AGY_URL`+`AGY_SHA512`).

An existing GPTMock `auth.json` can be copied into the `router-data` volume under `chatgpt/`.

**Gemini (opt-in).** Antigravity's terms forbid third-party software using the subscription and accounts have been suspended for it (DESIGN.md §7). Logging in is the opt-in: only on a dedicated account, after working through [spike/agy/SPIKE.md](spike/agy/SPIKE.md), run `docker compose run --rm -it router agy` once. `DISABLE_PROVIDERS=gemini` switches it off entirely. The provider runs `agy` with every built-in tool denied (`GEMINI_MANAGE_SETTINGS=true` writes the policy), relays client tools through a local MCP broker, paces turns, and stops on 429 or `TOS_VIOLATION`.

## Develop
```sh
cd server && npm ci && npm test                       # proxy (no network, no credentials)
cd server/worker/claude && npm ci && npm test         # Claude CLI worker
```
Layout: `server/src/{front,app,registry,state,sse,breaker}.ts` core · `server/src/translate/` protocol translators · `server/src/providers/{claude,chatgpt,grok,gemini}/` drivers · `server/worker/claude/` Agent SDK worker.

`providers/claude` and `providers/chatgpt` are the original claudemock / GPTMock trees (git subtree) kept as reference until the cut-over is verified.

## Policy
Using subscription logins behind a proxy can conflict with provider terms and risks account suspension. See [DESIGN.md](DESIGN.md) §7.
