# submock

[English](README.md) | **한국어**

**Anthropic Messages나 OpenAI Responses를 쓰는 어떤 클라이언트든, 개인 Claude·ChatGPT·Grok·Gemini 구독으로 쓸 수 있게 해 주는 셀프호스트 프록시 하나.**

```text
Claude Code ── /v1/messages ───┐                            ┌─ claude  : 공식 Claude CLI (Agent SDK worker)  [messages]
Codex / OpenCode ─ /v1/responses┼─ 라우터 (모델 → provider)  ┼─ chatgpt : ChatGPT Codex 백엔드 (OAuth)        [responses]
LiteLLM / curl ────────────────┘                            ├─ grok    : api.x.ai + xAI OAuth                 [responses]
                                                            └─ gemini  : 공식 Antigravity CLI (agy)           [responses]
```

- **어떤 클라이언트로든 어떤 모델이든.** 두 엔드포인트 모두 모든 모델을 받습니다. 클라이언트와 provider의 프로토콜이 같으면 스트림을 그대로 통과시키고, 다르면 Messages ⇄ Responses 변환기가 요청과 SSE 스트림을 바꿉니다. Claude Code로 GPT를, Codex로 Claude를 쓸 수 있습니다.
- **중요한 곳은 공식 클라이언트로.** Claude와 Gemini는 각 회사의 CLI를 직접 구동합니다. ChatGPT와 Grok은 각 CLI·LiteLLM과 같은 OAuth 흐름을 쓰고, 클라이언트를 위장하지 않습니다.
- **도구는 클라이언트에서 실행.** 프록시는 도구를 실행하지 않습니다. 도구 호출은 클라이언트로 돌려주고, 결과는 다음 요청으로 받습니다.
- **reasoning 상태 유지.** Claude의 서명된 thinking과 OpenAI의 암호화 reasoning을 provider·모델·클라이언트 키에 묶인 AES-GCM 캡슐로 클라이언트를 거쳐 다음 턴에 복원합니다.
- **안전하게 실패.** 구독 로그인이 없는 provider는 로컬에서 거부합니다. 계정 정지 신호(`TOS_VIOLATION`, "organization has been disabled" 등)가 오면 재시도하지 않고 그 provider를 영구 중단합니다.
- **조용한 로그.** 요청마다 JSON 한 줄(ID, 상태, 시간, 토큰 수)만 남깁니다. 프롬프트, 응답, 토큰, upstream 오류 본문은 남기지 않습니다.

> **상태 (2026-11-30).** 가짜 upstream을 상대로 한 테스트 244건과 컨테이너 smoke 테스트가 CI에서 통과합니다. **실제 구독으로 이 프록시를 거쳐 호출해 본 provider는 아직 없습니다.** [검증 현황](#검증-현황)을 보세요.

---

## 목차
[빠른 시작](#빠른-시작) · [로그인](#provider-로그인) · [클라이언트 연결](#클라이언트-연결) · [모델 이름](#모델-이름) · [엔드포인트](#엔드포인트) · [설정](#설정) · [지원표](#지원표) · [제약](#알려진-제약) · [대화 보존](#대화-보존) · [보안](#보안-설계) · [구조](#구조) · [개발](#개발) · [약관](#약관과-계정-위험)

## 빠른 시작

필요한 것: Docker와 Compose v2, 첫 시작 시 네트워크, 쓰려는 provider의 유료 구독.

```sh
git clone https://github.com/binary1215/submock.git && cd submock
cp .env.example .env            # LAN_BIND_IP, PROXY_API_KEYS, STATE_KEY 설정 (아래 참고)
docker compose pull             # 공개 이미지 ghcr.io/binary1215/submock:latest
# 쓰려는 provider에 로그인한 뒤 (다음 절):
docker compose up -d
curl -s http://<LAN_BIND_IP>:18080/health
curl -s -H "Authorization: Bearer <key>" http://<LAN_BIND_IP>:18080/v1/status
```

최소 `.env`:

```dotenv
LAN_BIND_IP=192.0.2.10
PROXY_API_KEYS=change-me-long-random      # 쉼표로 여러 개. 클라이언트는 이 중 하나를 보냅니다
STATE_KEY=                                # openssl rand -base64 32  (바꾸지 말고 유지)
```

이미지에는 이 프로젝트 코드만 들어 있습니다. 첫 시작에 entrypoint가 **Claude Code CLI**, **Claude Agent SDK** worker 의존성, **Antigravity CLI**를 각 공식 경로에서 받아 `tools` 볼륨에 설치하고(agy는 SHA-512 검증), 이후에는 재사용합니다. 직접 빌드하려면 `docker compose build`.

## Provider 로그인

모든 provider가 켜져 있고, 로그인한 provider만 실제로 쓰입니다. 로그인 전에는 `503 <provider>_login_required`를 돌려주고 `/v1/models`에서도 숨깁니다. `GET /v1/status`로 상태를 확인할 수 있습니다.

| Provider | 구독 | 로그인 |
|---|---|---|
| ChatGPT | Plus / Pro / Team | `docker compose run --rm -p 127.0.0.1:1455:1455 router node dist/providers/chatgpt/login.js` → 출력된 URL을 엽니다. 콜백이 컨테이너에 닿지 않으면 마지막 리디렉션 URL을 터미널에 붙여 넣습니다. 기존 GPTMock `auth.json`은 `router-data` 볼륨의 `chatgpt/`에 복사해 쓸 수 있습니다. |
| Grok | SuperGrok / X Premium+ | `docker compose run --rm router node dist/providers/grok/login.js --device` (device code. `--device`를 빼면 브라우저 방식). `XAI_API_KEY`를 주면 종량제 API 키를 씁니다. |
| Claude | Pro / Max | `CLAUDE_CODE_OAUTH_TOKEN`(`claude setup-token`으로 발급)을 설정하거나, `CLAUDE_AUTH_SOURCE=claude_cli`로 두고 `docker compose run --rm -it router claude auth login` (`claude-config` 볼륨에 저장, 선택적으로 `CLAUDE_AUTH_AUTO_REFRESH=true`). |
| Gemini | Google AI Pro / Ultra | **먼저 [약관과 계정 위험](#약관과-계정-위험)을 읽으세요.** 로그인이 곧 사용 동의입니다: `docker compose run --rm -it router agy`. 운영에 쓰기 전에 전용 계정으로 [spike/agy/SPIKE.md](spike/agy/SPIKE.md)를 진행하세요. `DISABLE_PROVIDERS=gemini`로 완전히 끌 수 있습니다. |

## 클라이언트 연결

프록시에 직접 붙거나(접미사 없는 모델 ID), LiteLLM을 거칩니다(접미사 이름, [모델 이름](#모델-이름) 참고).

**Claude Code** (Anthropic Messages)

```sh
export ANTHROPIC_BASE_URL=http://192.0.2.10:18080
export ANTHROPIC_AUTH_TOKEN=<프록시 키>           # Authorization: Bearer 로 전송
export ANTHROPIC_MODEL=claude-opus-5-5           # 또는 gpt-6.2-sol, grok-4.7, …
claude
```

**Codex** (`~/.codex/config.toml`, OpenAI Responses)

```toml
model = "gpt-6.2-sol"            # 또는 claude-opus-5-5, grok-4.7, …
model_provider = "submock"

[model_providers.submock]
name = "submock"
base_url = "http://192.0.2.10:18080/v1"
env_key = "SUBMOCK_API_KEY"      # export SUBMOCK_API_KEY=<프록시 키>
wire_api = "responses"
```

Codex는 `store: false`로 전체 이력을 직접 다시 보내며, 프록시도 이 방식을 전제로 합니다.

**curl**

```sh
# Messages
curl -s http://192.0.2.10:18080/v1/messages -H "x-api-key: $KEY" -H 'content-type: application/json' \
  -d '{"model":"gpt-6.2-sol","max_tokens":256,"messages":[{"role":"user","content":"Reply with OK."}]}'
# Responses
curl -s http://192.0.2.10:18080/v1/responses -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"claude-opus-5-5","input":"Reply with OK.","store":false}'
```

**LiteLLM.** 프록시 주소에 맞춘 모델 목록을 만들어 LiteLLM의 `model_list`에 합칩니다.

```sh
cp registry/hosts.example.toml registry/hosts.local.toml   # [proxy] base_url 설정
python gateway/generate.py --hosts registry/hosts.local.toml --out -
```

LiteLLM 환경변수 `SUBMOCK_API_KEY`에는 `PROXY_API_KEYS` 중 하나를 넣습니다. LiteLLM이 모델을 DB에 등록해 쓰고 있다면, 추가하기 전에 `/model/info`와 대조하세요.

## 모델 이름

모델은 [`registry/models.toml`](registry/models.toml) 한 곳에 선언합니다. 접미사는 **클라이언트 프로토콜**을 뜻하고, 모든 provider에 같은 규칙이 적용됩니다.

| 이름 | 쓰는 곳 | LiteLLM 배포 |
|---|---|---|
| `<id>` | 프록시에 직접. 두 엔드포인트 모두 | — |
| `<id>-claude` | Anthropic Messages 클라이언트 (Claude Code 등) | `anthropic/<id>`, 프록시 루트 |
| `<id>-openai` | OpenAI Responses 클라이언트 (Codex, OpenCode 등) | `openai/<id>`, 프록시 `/v1`, `mode: responses` |

예: `gpt-6.2-sol-claude`는 Claude Code에서 쓰는 GPT, `claude-opus-5-5-openai`는 Codex에서 쓰는 Claude입니다. ChatGPT의 `-fast` 변형(priority service tier)도 같은 규칙입니다(예: `gpt-6.2-sol-fast-openai`). Claude의 옛 이름 `<id>-codex`는 프록시에서만 계속 동작하고, 목록과 생성 결과에는 나오지 않습니다.

현재 레지스트리: Claude `opus/sonnet/haiku-5-5`, `fable-5-2` · GPT `6.2-sol/astra`, `6.1-sol/terra`, `6-astra/sol/luna`, `5.6-sol/terra/luna` (+`-fast`) · Grok `4.7`, `4.6`, `4.5`, `4.3`, `build-0.1`, `4.20-*` · Gemini `4-neon/hydrogen/carbon-*`. 실제로 쓸 수 있는 모델은 계정에 따라 다르니 `GET /v1/models`로 확인하세요.

## 엔드포인트

| 경로 | 설명 |
|---|---|
| `POST /v1/messages` | Anthropic Messages, 스트리밍 여부 무관, 모든 모델 |
| `POST /v1/responses` | OpenAI Responses, 스트리밍 여부 무관, 모든 모델, stateless(`store:false`) |
| `POST /v1/responses/compact` | 단독 compaction (Claude 모델) |
| `POST /v1/images/generations` | ChatGPT 구독으로 이미지 생성 (PNG) |
| `GET /v1/models` | 연결된 모델. `anthropic-version` 헤더가 있으면 Anthropic 형식, 없으면 OpenAI 형식 |
| `GET /v1/status` | provider별 자격증명 상태, 쿨다운, 차단 (인증 필요) |
| `GET /health` | liveness만. 인증 없음 |
| `POST /v1/messages/count_tokens` | `501`: 구독 백엔드에서는 제공하지 않음 |

인증은 `Authorization: Bearer <key>` 또는 `x-api-key: <key>`.

## 설정

모든 설정은 환경변수입니다([`compose.yaml`](compose.yaml), [`.env.example`](.env.example) 참고). 비밀값은 환경변수로만 받고 로그에 남기지 않습니다.

**공통**

| 변수 | 기본값 | 의미 |
|---|---|---|
| `PROXY_API_KEYS` | — (필수) | 허용할 클라이언트 키, 쉼표 구분 |
| `STATE_KEY` | — (필수) | reasoning 캡슐용 base64 32바이트 키. 바꾸면 진행 중인 대화의 reasoning 복원이 끊깁니다 |
| `STATE_TTL_SECONDS` | `7776000` (90일, 최대 365일) | 캡슐 유효 기간. 오래 이어 가는 대화를 위해 길게 둡니다 |
| `UPSTREAM_TIMEOUT_MS` | `600000` | 턴당 타임아웃 (이미지 생성·compaction 포함) |
| `SHUTDOWN_DRAIN_SECONDS` | `120` | 종료 시 진행 중인 턴을 마칠 때까지 기다리는 최대 시간. compose의 `stop_grace_period`는 이보다 길어야 합니다 |
| `MAX_REQUEST_BYTES` | `67108864` (64MiB) | 요청 본문 상한 (스크린샷이 쌓인 긴 세션 대비) |
| `SSE_MAX_EVENT_BYTES` | `33554432` (32MiB) | upstream 이벤트 하나의 상한 (예: base64 이미지) |
| `DISABLE_PROVIDERS` | — | 완전히 끌 provider (예: `gemini`) |
| `HOST` / `PORT` | `0.0.0.0` / `8080` (이미지) | 컨테이너 내부 주소. 외부 공개는 `LAN_BIND_IP`/`ROUTER_PORT` |
| `DATA_DIR`, `TOOLS_DIR`, `REGISTRY_PATH` | `/data`, `/tools`, 내장 | 경로 (거의 바꿀 일 없음) |
| `CLAUDE_CODE_VERSION` | `2.1.322` | `/tools`에 설치할 Claude Code CLI 버전 |
| `AGY_URL` + `AGY_SHA512` | 최신 | agy 버전 고정 (manifest 값). `SKIP_AGY=true`면 설치 안 함 |

**Claude** — `CLAUDE_AUTH_SOURCE`(`configured` | `claude_cli`), `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`, `CLAUDE_AUTH_AUTO_REFRESH`, `CLAUDE_CLI_MAX_SESSIONS`(8), `CLAUDE_CLI_CAPACITY_WAIT_MS`(30000, 503 전에 빈 worker를 기다리는 시간), `CLAUDE_CLI_SESSION_TTL_SECONDS`(3600), `CLAUDE_CLI_AUTO_COMPACT_WINDOW`. Responses 클라이언트로 Claude를 쓸 때: `RESPONSES_APPLY_PATCH_MODE`(`reject` | `validated`), `RESPONSES_DEVELOPER_MESSAGE_MODE`(`reject` | `hoist`), `RESPONSES_MAX_OUTPUT_TOKENS`(8192), `RESPONSES_THINKING_BUDGET_TOKENS`(1024).

**ChatGPT** — `CHATGPT_REASONING_EFFORT`(`medium`), `CHATGPT_REASONING_SUMMARY`(`auto`), `CHATGPT_OUTPUT_TOKEN_POLICY`(`omit`: 강제할 수 없는 `max_output_tokens`를 빼고 보냄 / `reject`: 400).

**Grok** — `GROK_WIRE`(`responses`: LiteLLM의 xAI 설정과 동일 / `chat`: `/chat/completions` 사용), `GROK_API_BASE`(`https://api.x.ai/v1`), `XAI_API_KEY`(OAuth 대신 API 키).

**Gemini** — `GEMINI_MANAGE_SETTINGS`(compose 기본 `true`: agy 도구 전면 거부 정책 작성), `GEMINI_MAX_CONCURRENT`(1), `GEMINI_MIN_INTERVAL_MS`(3000), `GEMINI_COOLDOWN_SECONDS`(429 후 1800), `GEMINI_MAX_SESSIONS`(6, 쉬는 세션은 요청을 보내지 않음), `GEMINI_SESSION_TTL_SECONDS`(1800).

## 지원표

| 기능 | Claude | ChatGPT | Grok | Gemini |
|---|---|---|---|---|
| `/v1/messages`, `/v1/responses` | ✓ | ✓ | ✓ | ✓ |
| 스트리밍 / non-stream | ✓ | ✓ | ✓ | ✓ |
| 클라이언트 tool call (중계만, 실행 안 함) | ✓ | ✓ | ✓ | ✓ (MCP 브로커) |
| 턴 간 reasoning 복원 | ✓ 서명된 thinking | ✓ 암호화 reasoning | ✓ 클라이언트가 요청할 때 | — |
| 프롬프트 캐싱 | ✓ `cache_control` | ✓ `prompt_cache_key` | 그대로 전달 | — |
| 캐시 토큰 사용량 보고 | ✓ | ✓ | ✓ | agy가 보고하면 |
| 이미지 입력 | ✓ | ✓ | ✓ | ✗ (agy 입력은 텍스트 전용) |
| PDF 입력 | Messages만 | `input_file`로 | — | ✗ |
| 이미지 생성 | — | ✓ `/v1/images/generations` | — | — |
| 단독 compaction | ✓ | — | — | — |

## 알려진 제약

- **설계상 구현하지 않음:** Chat Completions, Ollama API, embeddings, `store:true` / `previous_response_id` / background Responses, 관리 화면과 키별 할당량(키·예산·로그는 LiteLLM 사용).
- **Claude**는 공식 CLI로만 동작합니다. 특정 도구 강제 지정, sampling/stop 변경, Anthropic 서버 도구(그래서 **Claude Code의 WebSearch는 동작하지 않음**), `count_tokens`는 구독 토큰으로 API를 직접 호출해야 해서 이 프로젝트는 하지 않습니다.
- **Messages 클라이언트로 GPT/Grok/Gemini를 쓸 때:** `cache_control`은 대응 기능이 없어 버리고, Anthropic 서버 도구는 에이전트 턴에서 빼며, 다른 provider의 thinking은 재전송하지 않습니다.
- **대화 중 모델 전환** (Messages 클라이언트로 GPT/Grok/Gemini): 이전 모델의 숨은 reasoning은 옮길 수 없어 빼고 진행하며, 응답 헤더 `x-submock-reasoning-dropped: <개수>`와 로그로 알립니다. 보이는 대화 이력은 그대로 이어집니다. 만료된 reasoning도 같게 처리합니다. 손상된 캡슐이나 다른 클라이언트 키로 발급된 캡슐은 `409 invalid_reasoning_state`입니다. Responses 클라이언트로 Claude를 쓸 때도 이전 턴은 같게 처리합니다. 다만 이어 가는 턴(대기 중인 tool call 앞)의 서명 thinking은 Claude가 반드시 요구하므로, 그것을 잃은 경우만 `409`입니다.
- **Gemini**는 텍스트 전용이고, agy 출력 파싱은 실제 바이너리로 검증되지 않았습니다.
- 예전 claudemock·GPTMock 프록시에서 시작한 대화는 reasoning 상태를 이어 갈 수 없습니다. 새 대화로 시작하세요.

## 검증 현황

| 단계 | 상태 |
|---|---|
| 단위·통합 테스트 (가짜 upstream, 자격증명 없음) | 244건 통과, Windows·Linux(CI) |
| 컨테이너: 첫 시작 도구 설치, 재시작, `/health`, `/v1/status` | CI에서 통과 |
| 실제 구독으로 프록시를 거친 호출 | **아직 안 함.** 확인할 것: ChatGPT 429 응답 형식, xAI의 `/responses` OAuth 허용·refresh token 회전·device 로그인, 실제 도구 루프에서 Claude Code ⇄ GPT 변환, [spike/agy/SPIKE.md](spike/agy/SPIKE.md)의 전 항목 |

## 대화 보존

프록시는 대화를 저장하지 않습니다. 클라이언트가 매 턴 전체 이력을 다시 보내므로, 재시작이나 worker 교체로 보이는 대화가 사라지지는 않습니다. 잃을 수 있는 것은 숨은 상태이고, 기본값은 이를 막도록 맞춰져 있습니다.

| 위험 | 동작 |
|---|---|
| 오래 이어 가는 대화 | reasoning 캡슐은 90일 유지됩니다(`STATE_TTL_SECONDS`, 최대 365일). *이전 턴*의 만료되거나 다른 모델의 캡슐은 빼고 알립니다(`x-submock-reasoning-dropped`). 현재 턴이 의존하는 상태(대기 중인 tool call 앞의 Claude 서명 thinking)를 잃었거나, 손상·다른 키의 캡슐만 `409`입니다. |
| 대화가 많음 | Claude는 live worker를 최대 `CLAUDE_CLI_MAX_SESSIONS`개 유지합니다. 새 대화는 가장 오래 쉰 worker를 재활용하거나(그 대화는 다음 턴에 이력을 다시 가져옴), 바로 실패하지 않고 `CLAUDE_CLI_CAPACITY_WAIT_MS`만큼 기다립니다. Gemini는 같은 요청 속도로 쉬는 세션을 더 많이(6개) 유지합니다. ChatGPT·Grok은 세션 상태가 없습니다. |
| 재시작·재배포 | `docker compose stop`은 종료 대기를 합니다. 새 턴은 `503 shutting_down`(클라이언트가 재시도), 진행 중인 턴은 `SHUTDOWN_DRAIN_SECONDS` 안에 마칩니다. |
| 큰 턴 | 기본적으로 요청 본문 64MiB, upstream 이벤트 32MiB(base64 이미지)까지 받습니다. |

운영 수칙:

- **`STATE_KEY`를 `.env`와 함께 백업하세요.** 잃거나 바꾸면 진행 중인 모든 대화의 reasoning 연속성이 끊깁니다.
- 볼륨 `router-data`(ChatGPT·Grok 로그인, 차단기 상태), `claude-config`, `gemini-config`(agy 설정과 저장된 대화)를 백업하세요. `tools`는 다시 만들 수 있습니다.
- `GET /v1/status`에서 provider별 카운터를 볼 수 있습니다. 예: Claude `imports`(이력에서 다시 만든 대화), `evictions`, `capacityWaits`, `capacityRejections`. rejection이 늘면 부하에 비해 `CLAUDE_CLI_MAX_SESSIONS`가 작은 것입니다(worker마다 메모리를 씁니다).

## 보안 설계

- 컨테이너는 `LAN_BIND_IP`에만 바인딩하고 클라이언트 키를 요구합니다. `/health`는 그 외 정보를 내보내지 않습니다.
- 키는 SHA-256 다이제스트를 상수시간으로 비교하고, 로그에는 키 지문만 남습니다.
- 프록시는 어떤 도구도 실행하지 않습니다. CLI 내장 도구는 제거(Claude)하거나, 빈 작업 폴더·빈 TEMP의 sandbox에서 정책으로 거부(Gemini)합니다. 정책이 없으면 Gemini provider는 agy를 실행하지 않습니다.
- 자격증명은 볼륨(`router-data`, `claude-config`, `gemini-config`)에 0600 권한으로 원자적으로 기록합니다. 토큰 갱신은 동시에 하나만, 실패 시 backoff, 만료된 토큰은 반환하지 않습니다.
- 루트 파일시스템이 read-only라서 실행 중인 컨테이너 안에서 CLI가 스스로 업데이트되지 않습니다.
- reasoning 캡슐은 인증되고 provider·모델·클라이언트 키에 묶입니다. 다른 곳의 캡슐이나 변조된 캡슐은 전달하지 않고 버립니다.

## 구조

```text
server/src/
  app.ts, front.ts        HTTP 처리. 한 턴 = 라우팅 → 변환 → provider → 스트림/누적 → commit
  translate/              messagesToResponses.ts, responsesToMessages*.ts (+ 같은 프로토콜은 통과)
  providers/claude/       CLI 세션 풀 + Agent SDK worker (server/worker/claude), 자격증명, compaction
  providers/chatgpt/      OAuth 로그인/갱신, Codex 요청 구성, effort 검증, 이미지
  providers/grok/         xAI OAuth (PKCE/device), /responses 또는 /chat 경로
  providers/gemini/       agy 세션, MCP 도구 브로커, 이벤트 매핑, 도구 거부 설정, 속도 제한/쿨다운
  registry.ts, state.ts, readiness.ts, breaker.ts, sse.ts, usage.ts
server/scripts/           bootstrap.mjs (entrypoint, 도구 설치), fetch-agy.mjs (검증된 agy 다운로드)
registry/models.toml      단일 모델 레지스트리
gateway/generate.py       LiteLLM 모델 목록 생성기
providers/claude|chatgpt  원본 claudemock / GPTMock (git subtree), 참고용
```

설계 배경과 결정 기록은 [DESIGN.md](DESIGN.md)에 있습니다.

## 개발

```sh
cd server && npm ci && npm test                   # 프록시 (Node 22+, 네트워크·자격증명 불필요)
cd server/worker/claude && npm ci && npm test     # Claude Agent SDK worker
python -m unittest discover -s gateway            # 레지스트리 / LiteLLM 생성기
python gateway/generate.py --check
```

CI(`.github/workflows/ci.yml`)는 위 테스트를 돌리고, 이미지를 빌드해 컨테이너 첫 시작과 재시작을 smoke 테스트한 뒤, `main`과 `v*` 태그에서 `ghcr.io/binary1215/submock`(`latest`, `sha-*`, semver)에 push합니다. 액션은 커밋 SHA로 고정되어 있습니다.

## 약관과 계정 위험

개인 구독을 프록시 뒤에서 쓰는 것은 각 회사 약관과 충돌할 수 있고, 실제로 계정이 정지된 사례가 있습니다.

- **Gemini:** Antigravity 약관 6조는 서드파티 소프트웨어로 서비스에 접근하는 것을 금지하고, 서드파티 도구에서 OAuth를 쓰는 것을 위반 예로 명시합니다. 2026년 내내 `TOS_VIOLATION` 정지 물결이 보고되었습니다. 공식 `agy`를 구동하면 클라이언트 위장은 피하지만 약관 문제는 남습니다.
- **Claude:** Anthropic의 2026년 소비자 약관은 자사 제품 밖에서의 구독 사용을 제한하며, 단속 사례가 보고되었습니다.
- **ChatGPT / Grok:** 두 회사 모두 일부 서드파티 도구에서 구독 로그인을 공식 지원하지만, 개인 프록시는 그 대상이 아닙니다.

접근을 잃으면 곤란한 계정이라면 전용 계정을 쓰고, 사람이 쓰는 수준의 요청량을 유지하며, 개인 인프라로만 쓰세요. 각 회사 약관을 지킬 책임은 사용자에게 있습니다.

## 출처와 라이선스

[binary1215/claudemock](https://github.com/binary1215/claudemock)([MehdiMohseni82/claude-code-proxy](https://github.com/MehdiMohseni82/claude-code-proxy)의 fork)과 [binary1215/GPTMock](https://github.com/binary1215/GPTMock)([rapidrabbit76/GPTMock](https://github.com/rapidrabbit76/GPTMock)의 fork, 원본 [RayBytes/chatmock](https://github.com/RayBytes/chatmock))을 바탕으로 만들었고, 두 프로젝트 모두 MIT입니다. 두 레포의 history는 `providers/` 아래에 보존되어 있습니다. Codex `apply_patch` 문법은 Apache-2.0으로 재사용합니다([고지](licenses/CODEX-NOTICE.md)).

이 프로젝트는 [MIT 라이선스](LICENSE)로 배포합니다. 서드파티 CLI(Claude Code, Claude Agent SDK, Antigravity CLI)는 실행 시 각 회사에서 받으며, 각자의 약관을 따릅니다.
