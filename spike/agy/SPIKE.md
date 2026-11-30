# agy (Gemini) spike — 실제 바이너리로 검증할 항목

gemini provider(`server/src/providers/gemini/`)는 가짜 agy로만 테스트되었습니다. 아래 항목을 실제 `agy`로 확인한 뒤에만 운영 계정으로 agy에 로그인합니다(로그인 전에는 프록시가 gemini 요청을 거부합니다).
agy 출력 파싱은 `events.ts` 한 곳에 모여 있어, 필드 이름이 다르면 그 파일만 고치면 됩니다.

## 0. 안전 규칙
- **전용 Google 계정**(AI Pro)만 사용합니다. 약관 6조 위반 소지와 정지 위험은 DESIGN.md §7을 보세요.
- 전체 50회 이내, 동시 1개(`GEMINI_MAX_CONCURRENT=1`), 최소 간격 3초 이상(기본값).
- 429·`RESOURCE_EXHAUSTED`가 나오면 provider가 30분 쿨다운에 들어갑니다. 수동으로 풀지 말고 기록합니다.
- `TOS_VIOLATION`이 나오면 차단기가 영구 중단합니다. 즉시 spike를 멈춥니다.

## 1. 준비 (사용자 작업 포함)
1. `docker compose build` (agy는 manifest + SHA-512 검증으로 설치되며, 빌드 로그에 버전이 남습니다)
2. `docker compose run --rm -it router agy` → 전용 계정으로 로그인 (**사용자만 가능**)
3. `docker compose run --rm router agy --version`, `agy models` → 버전과 모델 slug 기록, `registry/models.toml`과 대조
4. `docker compose up -d`, `GET /v1/status`로 `gemini` 상태 확인 (끄려면 `DISABLE_PROVIDERS=gemini`)

## 2. 체크리스트
| ID | 확인할 것 | 실패 시 |
|---|---|---|
| S1 | 컨테이너에서 keyring 로그인이 재시작 후에도 유지되는가 (Secret Service 없음; `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR`) | gnome-keyring+dbus 추가 또는 호스트 실행 |
| S2 | 설정 경로 `~/.gemini/antigravity-cli/settings.json`, 정책 문자열(`toolPermission:"strict"`, `read_file(*)`, `write_file(*)`, `command(regex:.*)`, `read_url(*)`, `execute_url(*)`, `unsandboxed`, `mcp(broker/*)`)이 의도대로 동작하는가. 파일 목록/명령/URL 요청이 모두 거부되고 `denied_actions`에만 남는가 | **gemini 중단** (프록시에서 도구가 실행될 수 있음) |
| S3 | `--input-format stream-json` 줄 형식 `{"event":"user","message":{"content":...}}`, 턴 사이와 도구 대기 중에 프로세스가 살아 있는가 | 세션 경로 재설계 |
| S4 | stream-json 필드: `type`, `step_type`, `state`, `text_delta`(증분인가), `tool_name`/`tool_info`, `conversation_id`, `status`, `error`, `usage.*`, `denied_actions`; 상태값 `WAITING`/`RUNNING`의 의미 | `events.ts` 수정 |
| S5 | `<cwd>/.agents/mcp_config.json`을 읽고 `env`를 전달하며 `process.execPath`를 명령으로 받는가. 브로커 도구 이름이 `mcp_broker_<tool>`인지 `call_mcp_tool`인지 | `sessions.ts`/`events.ts` 수정 |
| S6 | 브로커 MCP 호출을 `timeoutSeconds: 86400` 동안 기다리는가 (클라이언트가 10분 뒤 결과를 줘도 이어지는가) | 클라이언트 도구 미지원으로 축소 |
| S7 | `--conversation <id>`로 새 프로세스에서 이어지는가, 대화가 턴 완료 시 저장되는가, id 형식 | 경로 1.5 비활성 → 2번(텍스트 재생)만 |
| S8 | 사용량: `input_tokens`에 캐시가 포함되는가, `output_tokens`에 thinking이 빠지는가 | usage 매핑 수정 |
| S9 | 오류 문구: "authentication required", 429/`RESOURCE_EXHAUSTED`(result `error` vs stderr), `TOS_VIOLATION` | `events.ts` 분류 수정 |
| S10 | `--version`이 모델 호출을 하지 않는가 | `status()`에서 제거 |
| S11 | 클라이언트 실검증: Codex(`/v1/responses`)와 Claude Code(`/v1/messages`)에서 텍스트, 도구 1회 왕복 | 해당 경로 수정 |

결과는 `spike/agy/results/YYYYMMDD-<ID>.json`에 판정과 메타데이터만 기록합니다(프롬프트·응답·토큰 제외, gitignore 대상).
