# grok: LiteLLM 내장 xAI OAuth (컨테이너 없음)

SuperGrok 또는 X Premium+ 구독을 LiteLLM(v1.103.1 이상)의 `use_xai_oauth`로 직접 사용합니다.
LiteLLM은 클라이언트 위장 헤더 없이 `api.x.ai`에 Bearer 토큰만 보냅니다(scope `grok-cli:access api:access`).
이 디렉터리에는 코드가 없고, 절차만 적어 둡니다.

## 1. LiteLLM 컨테이너 설정 (기존 스택에 추가)
```yaml
services:
  litellm:
    environment:
      - XAI_OAUTH_TOKEN_DIR=/app/xai_oauth
    volumes:
      - xai-oauth:/app/xai_oauth      # 0700, 백업 시 암호화
volumes:
  xai-oauth:
```

## 2. 1회 로그인
```sh
docker exec -it <litellm-container> litellm xai-oauth login --no-browser
```
- 출력된 URL을 브라우저에서 엽니다. 콜백은 컨테이너 안의 `127.0.0.1:56121/callback`입니다.
- 브라우저가 다른 PC에 있으면 SSH 포트포워딩(`ssh -L 56121:127.0.0.1:56121 …`)으로 받습니다. 컨테이너 네트워크 구성에 따라 추가 포워딩이 필요할 수 있습니다(미검증).
- 토큰은 `$XAI_OAUTH_TOKEN_DIR/auth.json`(0600)에 저장되고, 만료 120초 전에 자동 갱신됩니다.

## 3. 모델 등록
`registry/models.toml`의 grok 항목 → `python gateway/generate.py` → `litellm_params: {model: xai/<id>, use_xai_oauth: true}`.

## 주의
- refresh token은 1회용이고 갱신 lock은 프로세스 단위입니다. LiteLLM worker를 여러 개 띄우면 갱신이 서로 충돌할 수 있습니다(미검증). worker 1개로 운영하거나 먼저 검증합니다.
- 갱신 실패 시 backoff가 없습니다. 실패하면 재로그인합니다.
- 2026-11-05 기준 운영 LiteLLM에 grok 모델 8개가 등록되어 있으나, OAuth로 실제 동작하는지는 이 레포에서 확인하지 않았습니다.
- 구독 사용량은 채팅·Grok Build와 주간 풀을 공유합니다(xAI는 수치를 공개하지 않음).
