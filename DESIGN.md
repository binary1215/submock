# subscription-router 설계 (초안, 2026-11-30)

Claude · ChatGPT · Gemini · Grok 네 개의 **개인 구독 요금제**를 하나의 레포와 하나의 게이트웨이(LiteLLM)로 라우팅하기 위한 설계입니다.
아직 GitHub 레포는 만들지 않았고, 이 폴더는 로컬 설계 단계입니다.

> **2026-11-30 갱신: 단일 프록시로 전환.** 아래 1~6절의 "provider별 별도 프록시 + LiteLLM 라우팅" 구성은 대체되었습니다.
> 현재 구조는 `server/` 하나의 TypeScript 프록시가 `/v1/messages`와 `/v1/responses`를 모두 받아 모델별로 claude(공식 CLI), chatgpt(Codex 백엔드), grok(api.x.ai, xAI OAuth) driver로 보내는 방식입니다. 입구와 provider의 프로토콜이 같으면 그대로 통과시키고, 다르면 Messages⇄Responses 변환기를 씁니다. LiteLLM은 앞단에 그대로 둡니다. 사용법은 README.md를 보세요. 7절(위험), 8절, 5.3절(Gemini), 5.5절은 여전히 유효합니다.

## 1. 결정 사항

| 항목 | 결정 | 근거 |
|---|---|---|
| 게이트웨이 | **기존 LiteLLM v1.103.1을 그대로 사용** (키·예산·alias·라우팅 담당) | 이미 운영 중입니다. claudemock과 GPTMock의 키·rate limit 기능과 겹치는 부분은 LiteLLM 쪽으로 몰아줍니다. |
| Claude | **claudemock 유지** (공식 Claude CLI를 하위 프로세스로 구동) | CLIProxyAPI는 OAuth 토큰으로 직접 호출하면서 Claude Code를 위장합니다(UA, billing header, TLS 지문). 바이트 보존과 서명된 thinking의 암호화 보관도 claudemock만 지원합니다. |
| ChatGPT | **GPTMock 유지** | Ollama API, `<think>` 모드, max_tokens 정책(omit/reject), view_image는 CLIProxyAPI에 없습니다. Codex 핵심 기능은 양쪽이 대등합니다. |
| Gemini | **`agy`(Antigravity CLI) headless 래퍼를 새로 작성. 기본 비활성** | 구독으로 쓰는 Gemini CLI 경로는 2026-06-18에 종료됐습니다. CLIProxyAPI는 `agy`를 구동하지 않고 `daily-cloudcode-pa.googleapis.com`을 직접 호출하면서 Antigravity로 위장합니다. 이것이 2026년 2월 이후 계정 대량 정지의 원인이 된 방식입니다. |
| Grok | **LiteLLM 내장 `use_xai_oauth`** (코드 없음) | 위장 헤더 없이 `api.x.ai`에 Bearer 토큰만 보냅니다(scope `grok-cli:access api:access`). xAI가 서드파티 OAuth를 공식으로 허용하고 있습니다. |
| CLIProxyAPI | **도입하지 않음.** 설계 참고만 | 결정적 이유는 기능 차이가 아니라 **호출 방식**입니다. 네 provider 모두 공식 CLI를 쓰지 않고 클라이언트를 위장해 직접 호출합니다. 그 밖에 기본 설정이 무인증에 모든 인터페이스 bind이고, 하루에도 여러 번 릴리스할 만큼 변경이 잦습니다. (embeddings, view_image, 키별 RPM/TPM, 이력 DB 같은 차이는 부차적입니다. 8.1절 참조) |

참고할 아이디어: 다중 계정 풀, 쿼터 소진 시 cooldown/failover, 모델 단위 cooling. 필요해지면 LiteLLM의 `router_settings`(fallbacks, cooldown)로 대체합니다.

## 2. 아키텍처

```text
 Claude Code ─┐                                   ┌─ claude   (claudemock, TS)    ── claude CLI ── Claude Pro/Max
 Codex ───────┤                                   ├─ chatgpt  (GPTMock, Python)   ── Codex backend ── ChatGPT Plus/Pro
 OpenCode ────┼── LiteLLM :4000 ── model alias ───┼─ gemini   (agy-bridge, 신규)  ── agy headless ── Google AI Pro/Ultra   [opt-in]
 Ollama 앱 ───┘    (키·예산·로그)                  └─ (LiteLLM 내장 xai oauth) ── api.x.ai ── SuperGrok / X Premium+
                                                        Ollama 앱은 chatgpt 컨테이너의 /api/*로 직접 붙습니다
```

- 모든 provider 컨테이너는 **LiteLLM이 있는 내부 Docker 네트워크에만** 붙습니다. 호스트 포트는 publish하지 않고, 로그인할 때만 일시적으로 엽니다.
- 클라이언트는 LiteLLM 키만 받습니다. provider 컨테이너의 키는 LiteLLM만 알고 있습니다.

## 3. 레포 구조 (목표)

```text
subscription-router/
  registry/models.toml        # 단일 진실 공급원: 모델 → provider/API/alias
  gateway/
    generate.py               # models.toml → litellm.models.yaml (model_list) 생성
    litellm.models.yaml       # 생성물 (커밋하되 수정 금지)
  providers/
    claude/                   # git subtree ← binary1215/claudemock (master)
    chatgpt/                  # git subtree ← binary1215/GPTMock (main)
    gemini/                   # agy-bridge (신규, Python/FastAPI 권장: GPTMock 변환 코드 재사용)
    grok/README.md            # LiteLLM xai-oauth 로그인 절차와 설정만
  compose.yaml                # profiles: claude, chatgpt, gemini, (litellm은 기존 스택)
  docs/  SECURITY.md  RISKS.md
```

- subtree를 쓰는 이유: 두 레포의 history를 보존하면서, upstream(MehdiMohseni82, rapidrabbit76)에서 cherry-pick할 여지를 남기기 위해서입니다.
- 언어는 당분간 TS와 Python을 섞어 둡니다. 공용 계층은 LiteLLM이 맡으므로 지금 통일할 이유가 없습니다.

## 4. 모델 레지스트리와 LiteLLM 생성

`registry/models.toml`(주소 덮어쓰기는 `registry/hosts.local.toml`)을 참고하세요. 규칙은 다음과 같습니다.

- `alias`는 클라이언트가 쓰는 이름입니다. **기존 alias(`claude-opus-5-5-claude`, `-codex`, `gpt-6.1-sol` 등)는 그대로 유지합니다.**
- 한 모델이 여러 API 형식으로 노출되면 `endpoints`에 나열합니다. 생성기가 LiteLLM deployment를 그 수만큼 만듭니다.
  - Claude 예: `messages` → `anthropic/…` + api_base `http://claude:3456`, `responses` → `openai/…` + `/v1` + `mode: responses`
- `enabled: false`인 provider는 생성에서 빠집니다(Gemini 기본값).
- 비용 필드는 **구독이므로 0이 아니라 비워 둡니다.** "사용량을 모르면 0이라고 주장하지 않는다"는 claudemock 원칙을 따릅니다.

## 5. Provider별 설계

### 5.1 claude (claudemock 이관)
그대로 가져온 뒤 리뷰에서 나온 항목을 고칩니다.
- `adminAuth.ts:16` 상수시간 비교로 변경(`crypto.timingSafeEqual`)
- `/health`: 공개 응답은 `{status}`만 남기고, 상세 정보는 인증 뒤로 옮김. 요청마다 Ollama를 호출하는 부분 제거
- `cliUpstream.ts:195`: drain/close listener를 쌍으로 정리 (`cliRelay.writeCliBytes`와 같은 패턴)
- `settingsService.ts:60-72`: 75초 sync 폴링을 비동기 대기와 상한으로 바꾸고, dead code 제거
- `CLAUDE.md:3`의 "CLI를 실행하지 않는다" 문구를 실제 동작에 맞게 수정
- compose 파일 5개를 1개(`profiles`)로 통합하고 `init: true`를 기본으로 설정
- `/v1/embeddings`(Ollama 연동)는 claude provider 범위 밖이므로 제거하거나 별도 route로 분리
- `x-claude-proxy-cli-session` 헤더는 디버그 모드에서만 내보냄

### 5.2 chatgpt (GPTMock 이관)
- **먼저 upstream 10커밋을 정리합니다.** 9개 파일이 충돌하며, GPT-6.2와 이미지 생성은 fork와 upstream이 따로 구현했습니다. 선택지는 다음 둘입니다.
  - a) upstream 구현을 채택하고, fork 고유 기능(replay, cache fidelity)만 다시 얹기
  - b) fork를 유지하고 upstream은 더 이상 추적하지 않기
  - 권장은 a)입니다. 모델 추가를 upstream이 따라가 줍니다.
- 기본 compose를 내부 네트워크 전용으로 바꾸고 `GPTMOCK_API_KEY`를 필수로, `--verbose`를 제거
- `prompt.md` symlink를 실제 파일 1개로 정리(패키지 내부). CWD fallback 제거
- `auth.py` refresh 개선:
  - 실패 시 exponential backoff, 만료 토큰 반환 금지
  - upstream 401이 오면 1회 강제 refresh 후 재시도
  - `TimeoutError`를 503으로 매핑
  - refresh 응답에 `id_token`이 없어도 허용
  - `os.open(..., 0o600)`으로 파일 생성
- `upstream.py:21-25`의 하드코딩 모델 목록을 `model_registry`로 일원화
- README가 안내하는 브랜치를 main으로 수정하고, `feat/*`와 `codex/*` 브랜치는 정리
- 테스트 순서 의존 수정: 전체 suite에서 `tests/test_pre_pr_contracts.py` 4건 실패(단독 실행 시 통과). 원본 레포에서도 동일하게 재현됨(2026-11-30, Windows/Python 3.13). 앞선 테스트가 자격증명 상태를 오염시키는 것으로 보임

### 5.3 gemini (agy-bridge, 신규, opt-in)
**전제: 계정 정지 위험이 남아 있습니다. 주 계정이 아닌 전용 Google 계정을 권장합니다.**

동작 방식:
**정책 주의 (antigravity.google/terms 6조, 2026-11-30 확인):** 서드파티 소프트웨어로 서비스에 접근하는 것을 계약 위반으로 명시하고, 예시로 "OpenClaw with Antigravity OAuth"를 듭니다. 정지 사유가 될 수 있다고도 적혀 있습니다. **공식 `agy`로 감싸도 OpenAI 호환 프록시 뒤에서 구독 OAuth를 쓰면 이 조항에 해당합니다.** 공식적으로 허용되는 자동화 경로는 Gemini API 키 모드뿐입니다(`"modelProvider": "gemini"` + `GEMINI_API_KEY`, 종량제).

#### 공통 "공식 CLI 래퍼 런타임" (claude와 gemini가 공유)
claudemock의 CLI 백엔드(`cliSessions` 세션 풀, worker 프로세스, MCP tool 브로커, Responses 변환)를 provider 중립 런타임으로 떼어 냅니다. worker 프로토콜은 JSON lines이므로 driver 언어는 자유입니다.

| driver | 구동 대상 | 클라이언트 도구 | system prompt | 다중 턴 |
|---|---|---|---|---|
| claude (기존) | Agent SDK `query()` → `claude` CLI | MCP 브로커 (검증됨) | SDK 옵션으로 제어 | 세션 재사용 + history import |
| gemini (신규) | **1안(권장): Python SDK `google-antigravity`**<br>2안: `agy -p --input-format stream-json --output-format stream-json` | 1안: SDK async Python 함수 tool이 브로커 역할(실행하지 않고 클라이언트 결과를 기다림)<br>2안: workspace `.agents/mcp_config.json` + `permissions.allow: ["mcp(broker/*)"]` | 1안: `CustomSystemInstructions`/`TemplatedSystemInstructions`. CLI에는 플래그 없음 | 아래 "세션 복원 경로" 참조 |

agy 공식 문서에서 확인한 사항 (cli/headless, cli/reference, mcp, permissions, sdk/overview):
- 출력: stream-json 이벤트는 `init`, `step_update`(text_delta, tool_info, usage), `result`입니다. usage에는 input/output/thinking/cache_read 토큰이 포함됩니다. **남은 쿼터는 headless에서 노출되지 않습니다.**
- 모델: `--model <slug>`, `--effort low…max`. Pro/Ultra는 gemini-4-neon/carbon/hydrogen, 3.x flash 등을 씁니다. 일부 모델은 2026-11-30에 제거되므로 `agy models`로 동적으로 조회합니다.
- 자체 도구: `settings.json`의 `permissions.deny`로 `write_file`, `command(regex:.*)`, `read_url`, `execute_url`, `unsandboxed`를 거부하고, `toolPermission: strict`와 `--sandbox`를 씁니다. **자체 도구를 완전히 비활성화하는 옵션은 문서에 없습니다.** deny 규칙과 빈 read-only workspace로 막습니다. `--dangerously-skip-permissions`는 절대 쓰지 않습니다.
- 인증: OS keyring(Linux Secret Service)에 저장합니다. 컨테이너에는 keyring 데몬(gnome-keyring 등)이 필요하며 spike로 확인합니다. 원격 로그인은 URL을 열고 코드를 붙여 넣는 방식입니다.
- 남은 spike: 컨테이너에서 keyring 저장, 동시 실행 시 자격증명 충돌, SDK와 CLI의 init `tools` 이름 불일치(run_command, write_to_file).

#### gemini 세션 복원 경로 (SDK `google-antigravity` 0.1.24 문서 기준, 2026-11-30)
SDK에는 이력을 주입하는 API가 없습니다(`history=`, `messages=` 같은 것 없음). 대신 `save_dir` + `conversation_id`로 **저장된 세션을 다른 프로세스에서 복원**할 수 있습니다. 그래서 경로를 3단계로 둡니다.

| 경로 | 조건 | 방법 | 충실도 |
|---|---|---|---|
| 1. 세션 유지 | 같은 대화의 다음 요청이 TTL 안에 옴 | 살아 있는 `Agent`의 다음 `chat()`. 클라이언트 도구는 **SDK의 async Python 함수 tool로 등록**하고, 이 함수는 실행하지 않고 클라이언트 결과(future)를 기다리는 브로커 역할만 함 | 완전 |
| 1.5 저장 세션 복원 | 프로세스가 죽었거나 TTL이 지났지만 클라이언트 이력이 우리가 기록한 것과 일치 | `history-hash → conversation_id` 매핑을 DB에 저장하고 `save_dir`를 볼륨에 둠. 새 프로세스에서 같은 `conversation_id`로 복원. `Conversation.history`로 일치 여부 검증 | 완전 (spike 필요) |
| 2. 텍스트 이어 붙이기 | 매핑이 없음 (클라이언트가 이력을 수정, 다른 백엔드에서 온 대화, 모델 전환 등) | 이력을 직렬화해 새 세션에 넣음. 이전 tool call/result는 구조화된 텍스트 블록으로. 응답 헤더와 로그에 저하 모드임을 표시 | 낮음 (캐시 깨짐) |

- 하지 않는 것: agy/SDK의 디스크 대화 파일을 직접 수정해서 이력을 주입하는 것. 형식이 문서화되어 있지 않아 깨지기 쉽고, 공식 클라이언트 상태를 조작하는 일이라 탐지 위험도 커집니다.
- spike:
  - 도구 결과를 기다리던 중 프로세스가 죽었을 때, 복원된 세션이 미완료 tool call을 어떻게 다루는지 (1.5의 핵심)
  - SDK가 agy CLI 로그인(구독 OAuth)을 그대로 쓰는지
  - `CustomSystemInstructions`(기본 prompt 교체)와 `TemplatedSystemInstructions`(기본 유지 + 추가) 중 무엇을 쓸지. 7.1의 "기본 prompt 교체" 위험을 고려하면 Templated가 더 보수적입니다.
  - 자체 도구 제거: `CapabilitiesConfig(enabled_tools=[])` + `policies` `deny("*")`에서 브로커 tool만 allow. 웹 검색과 URL 읽기가 기본 켜짐이므로 반드시 끕니다.

운영 상한(7.1 반영): 동시 실행 1~2개, 분당 상한, 429가 오면 재시도하지 않고 장시간 중단, `TOS_VIOLATION`을 감지하면 영구 중단.

### 5.4 grok (LiteLLM 내장)
1. LiteLLM 컨테이너에 `XAI_OAUTH_TOKEN_DIR=/app/xai_oauth`를 설정하고 전용 볼륨(0700)을 마운트합니다.
2. 1회 로그인: `docker exec -it litellm litellm xai-oauth login --no-browser`
   - 콜백은 `127.0.0.1:56121`입니다. 원격 서버라면 SSH 포트포워딩으로 받습니다. device-auth가 지원되면 그쪽을 씁니다(spike로 확인).
3. `models.toml`의 grok 항목 → `xai/<model>` + `use_xai_oauth: true`. 모델 목록은 10/19 조사 결과(`.agent-work/20261019-xai-inspect/models-registration.json`)를 다시 확인한 뒤 씁니다.
4. 주의: 이 xAI 모듈에는 refresh 실패 시 backoff가 없고 lock이 프로세스 단위입니다. LiteLLM worker를 여러 개 두면 refresh token이 1회용이라 갱신 경쟁이 생길 수 있습니다(확인 필요). **worker 1개로 운영하거나, 경쟁이 실제로 생기는지 검증**합니다.

### 5.5 참고 구현: Moris-kr/ai-chatroom (MIT, 2026-11-30 검토)
네 개의 공식 CLI를 headless로 감싼 채팅방 앱입니다(API 프록시는 아님). 턴마다 프로세스 1개를 띄우고, 상태 없이 최근 40개 메시지를 다시 보내며, 텍스트만 출력합니다. **공식 CLI의 도구 차단 플래그와 사용량 조회 방법**은 그대로 참고할 수 있습니다 (`lib/agents.mjs`, `lib/usage.mjs`).

| CLI | 채팅 호출 (도구 차단) | 사용량 조회 (모델 호출 없음) |
|---|---|---|
| claude | `-p --tools "" --strict-mcp-config --no-session-persistence --setting-sources "" --system-prompt-file <f>` (이미지가 있으면 stream-json) | `claude -p "/usage"` |
| codex | `exec --ignore-user-config --ephemeral -s read-only --disable shell_tool/computer_use/browser_use/apps -c web_search="disabled" -o <out>` | `codex app-server` JSON-RPC `account/rateLimits/read` |
| grok | `--prompt-file --disallowed-tools <26개 목록> --permission-mode dontAsk --no-subagents --disable-web-search` (`--tools ""`가 무시되므로 deny 목록 방식) | `grok agent stdio` (ACP) `_x.ai/billing` |
| agy | `--model --output-format json -p <prompt>` (system prompt 플래그 없음, 프롬프트를 argv로 전달해 26000자 제한, TEMP를 빈 폴더로 교체) | `agy -p "/usage" --output-format json` |

시사점:
- **agy의 남은 쿼터를 headless로 조회할 수 있습니다**(`/usage`). 5.3절의 "노출 안 됨"을 보완합니다.
- **Codex도 공식 CLI로 감쌀 수 있습니다.** GPTMock(백엔드 직접 호출)의 대안으로 검토할 가치가 있습니다.
- grok의 `read_file`은 Windows에서 경로 제한을 무시하고 디스크 전체를 읽는다고 저장소 코드에 적혀 있습니다. grok CLI를 감쌀 경우 그대로 주의해야 합니다.
- claude 호출은 `--system-prompt-file`로 Claude Code 기본 system prompt를 **교체**합니다. CPA 이슈에서 의심된 패턴(Claude Code가 아닌 system prompt)과 같은 형태이며, 영향은 확인되지 않았습니다.
- provider 컨테이너: 내부 네트워크만 사용, API 키 필수, `read_only`, `cap_drop: ALL`, `no-new-privileges`, `init: true`, 비루트 UID
- 로그: 프롬프트·응답·토큰·서명을 기록하지 않습니다. verbose는 개발 프로필에서만 켭니다.
- 자격증명: provider별 볼륨 분리, 0600/0700. 백업은 암호화해서 보관합니다.
- `/health`: 인증 없이는 liveness만 공개합니다. 토큰 상태 같은 상세 정보는 admin 인증 뒤에 둡니다.
- 로그인 포트(1455, 56121 등)는 로그인할 때만 loopback으로 열고 바로 닫습니다.

## 7. 위험 등록부

| Provider | 방식 | 정책/정지 위험 | 메모 |
|---|---|---|---|
| ChatGPT | Codex backend OAuth | 낮음~중간 | 2026-09 "Sign in with ChatGPT" 공식화. 단, 개인 프록시는 파트너가 아님 |
| Grok | xAI OAuth → api.x.ai | 낮음~중간 | xAI가 OpenCode·Kilo·Warp에서 구독 사용을 홍보. 약관의 "bots" 조항은 모호 |
| Claude | 공식 CLI 하위 프로세스 | 중간 | 2026-02 서드파티 사용 금지, 2026-05 부분 허용(별도 한도)이라는 보도가 있으나 원문 미확인 |
| Gemini | 공식 agy headless | **높음** | 2026-02 이후 서드파티 OAuth 사용으로 대량 정지. agy를 직접 구동하는 방식에 대한 Google 입장은 미확인 |

### 7.1 CLIProxyAPI 이슈 트래커의 정지 보고 (2026-11-30 조회)
모두 사용자 보고라서 원인을 확정할 수는 없습니다. 하지만 패턴은 분명합니다.

| Provider | 대표 이슈 | 요지 |
|---|---|---|
| Gemini/Antigravity | #1637, #1803, #1823 (2026-02~03), #3195 (05), #7296 (11-06), #7552 (11-15), #7768 | 잦고 대량입니다. `403 TOS_VIOLATION`(Cloud Code 서비스 단위)이 나며, 웹 Gemini와 구독 자체는 유지됩니다. #7552는 계정 6개가 동시에 정지됐고, `loadCodeAssist`가 레거시 OAuth client를 `UNSUPPORTED_CLIENT`로 판정했습니다. 한 댓글은 **공식 agy CLI에서도 정지 상태**였다고 합니다. #7768 운영 데이터에서 정지 직전 나타난 것: 429 폭주, 신규 계정에 즉시 대량 부하, 분당 약 177 요청 burst, 서드파티 에이전트 system prompt. 메인테이너 입장은 "Google 쪽 판단이며 코드 결함이 아님"입니다. |
| Claude | #2211 (03-18, OpenCode 클라이언트), #2442 (03-31, 하루 1계정 꼴), #3409 (05-14), #5343 (08) | `This organization has been disabled`. 의심 원인으로 Claude Code가 아닌 system prompt나 "OpenCode" 같은 키워드가 거론됩니다(댓글 추정). 반대로 US IP의 정상 Pro 계정이 한 달간 문제없었다는 보고도 있습니다. |
| ChatGPT/Codex | #2396 (03), #3195 (05), #7319 (11-07, 필리핀 지역 계정 대량) | 주로 무료·대량 등록 계정입니다. 정상 결제한 유료 계정의 정지 사례는 없다는 댓글이 있습니다(#3195). |
| Grok | #4372 (07), #7241 (11) | 정지 보고는 없습니다. 일시적 403이나 콘텐츠 거부 403뿐입니다. |

**설계에 반영할 점**
- Gemini 정지는 Cloud Code 서비스 단위입니다. **CPA로 이미 정지된 계정은 공식 agy에서도 정지 상태가 유지**됩니다(#7552 댓글). 이는 정지 범위에 대한 증거이지, agy 사용이 정지를 유발한다는 증거가 아닙니다. 오히려 #7552 계정들은 `loadCodeAssist`에서 레거시 Code Assist OAuth client가 `UNSUPPORTED_CLIENT`로 판정됐으므로, **client 위장을 탐지한 것**으로 볼 수 있어 공식 agy 래퍼에 유리한 신호입니다. 다만 공식 agy만 쓰다가 정지된 사례는 이번 조사에서 확인하지 못했습니다(없다는 증거도 아님). 약관 6조 위반이라는 점은 그대로입니다.
  - agy-bridge에 넣을 것: 동시 실행 1~2, 분당 요청 상한, 429가 오면 즉시 장시간 중단하고 자동 재시도하지 않음, 신규 계정 워밍업, 서드파티 에이전트 system prompt를 그대로 전달하지 않음.
- Claude: 공식 CLI 경로(claudemock)를 유지합니다. 클라이언트 system prompt가 그대로 들어가는 구조이므로, 대량 병렬 사용을 제한하는 상한을 둡니다.
- 정지 신호(`TOS_VIOLATION`, `organization has been disabled`)를 감지하면 해당 provider를 **즉시 영구 중단**하고 알림을 보냅니다. 재시도와 refresh 폴링은 중단합니다.

## 8. 이관 단계

| 단계 | 내용 | 완료 기준 |
|---|---|---|
| P0 | 이 설계 확정, models.toml 초안 | 사용자 승인 |
| P1 | 레포 생성, claude/chatgpt subtree 이관, compose 통합. **기능 변경 없이** 기존 운영과 동일하게 | 기존 LiteLLM alias로 회귀 테스트 통과 |
| P2 | 보안 기준선과 리뷰 버그 수정 (5.1, 5.2) | 각 provider 테스트 + 수정 항목별 회귀 테스트 |
| P3 | Grok: LiteLLM xai-oauth 로그인과 모델 등록 | 텍스트, 스트리밍, tool call 실호출 확인 |
| P4 | GPTMock upstream 정리 (5.2 a) | 충돌 해소, GPT-6.2와 images 테스트 |
| P5 | Gemini agy-bridge spike → 1단계 구현 (기본 비활성) | 전용 계정으로 텍스트·스트리밍 확인, 도구 비활성화 검증 |
| P6 | 생성기(`gateway/generate.py`)로 LiteLLM 설정 일원화 | 생성 결과와 운영 설정의 diff가 0 |

## 8.1 부가 기능 정리 (모두 upstream에서 물려받은 기능, 2026-11-30 코드로 확인)

| 기능 | 출처 | 실제 동작 | 처리 |
|---|---|---|---|
| claudemock `/v1/embeddings` | upstream (Mehdi, 2026-04-13) | Claude와 무관합니다. `OLLAMA_URL/v1/embeddings`(기본 `nomic-embed-text`)로 그대로 넘깁니다. Anthropic에는 embeddings API가 없어서, OpenAI base URL 하나로 임베딩까지 기대하는 RAG 클라이언트용으로 추가된 것입니다. | **제거.** 임베딩이 필요하면 LiteLLM에 Ollama를 직접 등록합니다. `/health`의 Ollama 호출도 함께 제거합니다. |
| claudemock API 키·RPM/TPM·이력 DB·task 취소·Next.js admin | upstream 최초 커밋 | LiteLLM의 virtual key, 예산, spend log와 겹칩니다. | P2에서 필요한지 재검토합니다. LiteLLM 뒤에서는 provider 키 1개만 있으면 됩니다. |
| GPTMock `view_image` | upstream (2026-04-23) | 클라이언트가 `view_image` 도구를 선언하고 모델이 그것만 호출하면, **GPTMock 서버가 자기 디스크의 이미지를 읽어** base64로 붙이고 자동으로 후속 요청을 보냅니다. 클라이언트와 서버가 같은 머신일 때만 의미가 있습니다. | **홈서버 배포에서는 비활성화합니다.** 클라이언트 쪽 경로가 서버 디스크 경로로 해석됩니다. 같은 이름의 클라이언트 도구(Codex 계열)를 가로챌 수 있는지도 확인합니다. |
| GPTMock `reasoning_compat` | 원본 chatmock (think-tags 등) | Chat 응답에서 reasoning을 어떤 필드에 넣을지 정합니다. `standard`(기본, `reasoning_content`), `think-tags`(`content` 앞에 `<think>…</think>`), `o3`(`reasoning.content[]`), `legacy`(`reasoning`/`reasoning_summary`). | 기본 `standard`를 유지합니다. `<think>` 태그만 렌더링하는 클라이언트를 쓸 때만 전환합니다. |

## 8.2 claudemock thinking 캡슐 암호화와 프롬프트 캐싱의 관계
- **암호화 자체는 프롬프트 캐싱 때문이 아닙니다.** 문서에 캡슐 만료가 provider prompt-cache TTL과 무관하다고 명시되어 있습니다 (`docs/RESPONSES-ADAPTER.md:92`).
- 실제 목적은 Responses 클라이언트가 보관하는 불투명 필드 `encrypted_content` 하나에 원본 thinking 블록(서명 포함)을 **정확히** 실어 보내고, 다음 턴에 그대로 복원하는 것입니다. AES-GCM과 바인딩(모델, 키, 자격증명)이 하는 일은 세 가지입니다.
  - 변조된 캡슐 차단
  - 다른 계정·모델의 캡슐을 upstream에 보내기 전에 거부 (서명 불일치로 생기는 400 예방)
  - 클라이언트 저장소에 원문 노출 방지
- 캐시와 관련 있는 것은 **정확한 복원**입니다. tool-use 루프에서 이전 thinking 블록이 바이트 단위로 같아야 서명 검증을 통과하고 메시지 prefix가 유지됩니다. 이 효과는 평문으로 실어도 똑같습니다(CLIProxyAPI 방식). 그래서 캐싱 관점에서 두 방식의 차이는 없습니다.

## 9. 미확인 사항
- `agy` headless의 정확한 플래그·출력 형식·비-TTY 동작·토큰 위치
- Anthropic의 2026-05 정책 변경 원문(서드파티 Agent SDK 사용 한도)
- LiteLLM xai-oauth의 multi-worker refresh 경쟁 여부와 headless 로그인 방법
- Grok 구독의 수치 쿼터 (xAI가 공개하지 않음, 채팅과 공유하는 주간 풀)
