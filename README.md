# subscription-router

Claude · ChatGPT · Grok (· Gemini) **개인 구독 요금제**를 기존 LiteLLM 게이트웨이 뒤에서 라우팅하기 위한 단일 레포입니다.
설계와 근거는 [DESIGN.md](DESIGN.md)에 있습니다.

```text
클라이언트 ── LiteLLM (키·예산·alias) ──┬─ providers/claude   (claudemock, 공식 Claude CLI 구동) ── Claude Pro/Max
                                        ├─ providers/chatgpt  (GPTMock, Codex backend)          ── ChatGPT Plus/Pro
                                        ├─ LiteLLM 내장 xai oauth (providers/grok, 코드 없음)     ── SuperGrok
                                        └─ (gemini: 미구현, 기본 비활성 · spike/agy)
```

| 경로 | 내용 |
|---|---|
| `registry/models.toml` | 단일 모델 레지스트리 |
| `gateway/generate.py` | 레지스트리 → LiteLLM `model_list` (`gateway/litellm.models.yaml`) |
| `providers/claude` | [binary1215/claudemock](https://github.com/binary1215/claudemock) `master` (git subtree, history 보존) |
| `providers/chatgpt` | [binary1215/GPTMock](https://github.com/binary1215/GPTMock) `main` (git subtree, history 보존) |
| `providers/grok` | LiteLLM xAI OAuth 로그인 절차 |
| `spike/agy` | Gemini(agy) 검증 계획 (미실행) |
| `compose.yaml` | provider 컨테이너 (profiles: `claude`, `chatgpt`, `chatgpt-login`) |

## 사용
```sh
cp .env.example .env                  # 값 채우기
docker compose --profile chatgpt-login run --rm chatgpt-login    # ChatGPT 최초 로그인
docker compose --profile claude --profile chatgpt up -d --build

cp registry/hosts.example.toml registry/hosts.local.toml          # 실제 주소
python gateway/generate.py --hosts registry/hosts.local.toml --out -   # LiteLLM에 병합할 model_list
```

## 검증
```sh
python -m unittest discover -s gateway                     # 생성기
python gateway/generate.py --check                         # 생성물 최신 여부
(cd providers/claude && npm ci && npm test)                # claudemock
(cd providers/chatgpt && uv sync --dev && uv run pytest tests/ --no-testmon -q)   # GPTMock
```

## upstream 동기화
```sh
git subtree pull --prefix=providers/claude  https://github.com/binary1215/claudemock.git master
git subtree pull --prefix=providers/chatgpt https://github.com/binary1215/GPTMock.git main
```

## 정책 주의
구독 OAuth를 프록시 뒤에서 쓰는 것은 각 회사 약관과 충돌할 수 있으며 계정 정지 위험이 있습니다. 회사별 정리는 DESIGN.md 7절을 보세요.
