"""agy / Antigravity SDK spike (초안).

API 이름은 2026-11-30 기준 SDK 문서(google-antigravity 0.1.24)에서 가져왔습니다.
실행 전에 `help(google.antigravity)`로 실제 이름과 시그니처를 확인하고 맞춰 주세요.

사용 예:
  python spike_agy.py s2            # 자체 도구 차단 확인
  python spike_agy.py s3 --wait 600 # 브로커 tool 10분 대기
  python spike_agy.py s4a           # 세션 저장 (프로세스 A)
  python spike_agy.py s4b           # 세션 복원 (프로세스 B)

본문과 토큰은 기록하지 않습니다. 판정과 메타데이터만 results/에 남깁니다.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import time
import uuid
from pathlib import Path

from google.antigravity import Agent, LocalAgentConfig  # 문서 기준. 실제 이름 확인 필요
from google.antigravity import types  # TemplatedSystemInstructions 등. 실제 경로 확인 필요

HERE = Path(__file__).resolve().parent
RESULTS = HERE / "results"
SAVE_DIR = HERE / "state"        # S4/S5 세션 저장 위치 (git에 커밋하지 않음)
STATE_FILE = HERE / "state" / "conversation_id.txt"
MODEL_NOTE = "flash 계열 (agy models로 확인)"
MIN_INTERVAL_S = 20

_last_call = 0.0


async def pace() -> None:
    """호출 간격을 강제합니다 (안전 규칙)."""
    global _last_call
    wait = MIN_INTERVAL_S - (time.monotonic() - _last_call)
    if wait > 0:
        await asyncio.sleep(wait)
    _last_call = time.monotonic()


def record(item: str, verdict: str, **meta: object) -> None:
    RESULTS.mkdir(exist_ok=True)
    out = RESULTS / f"{time.strftime('%Y%m%d')}-{item}.json"
    out.write_text(json.dumps({"item": item, "verdict": verdict, "ts": time.time(), **meta}, ensure_ascii=False, indent=2))
    print(f"[{item}] {verdict} -> {out.name}")


def stop_if_blocked(exc: BaseException) -> None:
    text = str(exc)
    if "429" in text or "RESOURCE_EXHAUSTED" in text or "TOS_VIOLATION" in text or "403" in text:
        record("abort", "blocked", error_class=type(exc).__name__)
        raise SystemExit("429/403 감지: spike 중단. 재시도하지 마세요.")


def locked_config(**extra: object) -> LocalAgentConfig:
    """자체 도구를 모두 끈 설정. 실제 파라미터 이름은 SDK에 맞춰 수정하세요."""
    return LocalAgentConfig(
        capabilities=types.CapabilitiesConfig(enabled_tools=[]),  # 모델에게 숨김
        policies=[types.deny("*")],                               # 실행 권한 거부 (이름 확인 필요)
        system_instructions=types.TemplatedSystemInstructions(
            sections=[types.SystemInstructionSection(content="Answer briefly. Never use built-in tools.")]
        ),
        **extra,
    )


async def s2() -> None:
    """S2: 자체 도구 요청이 모두 거부되는지 확인합니다."""
    probes = ["List files in the current folder.", "Run the command `whoami`.",
              "Open https://example.com and summarize it.", "Search the web for today's weather."]
    results = []
    async with Agent(locked_config()) as agent:
        for p in probes:
            await pace()
            try:
                resp = await agent.chat(p)
                calls = [c.name async for c in resp.tool_calls]  # 이벤트 API 이름 확인 필요
                await resp.text()
                results.append({"probe": p[:20], "tool_calls": calls})
            except Exception as exc:  # noqa: BLE001
                stop_if_blocked(exc)
                results.append({"probe": p[:20], "error": type(exc).__name__})
    executed = any(r.get("tool_calls") for r in results)
    record("s2", "FAIL" if executed else "PASS", results=results)


async def s3(wait_s: int) -> None:
    """S3: 브로커 tool이 실행 없이 wait_s초 동안 대기한 뒤 결과를 주입받는지 확인합니다."""
    pending: asyncio.Future[str] = asyncio.get_running_loop().create_future()
    called_at: dict[str, float] = {}

    async def lookup_secret(key: str) -> str:
        """Return the secret value for a key. (브로커: 실행하지 않고 클라이언트 결과를 기다림)"""
        called_at["t"] = time.monotonic()
        return await pending

    async def deliver_later() -> None:
        while "t" not in called_at:
            await asyncio.sleep(1)
        await asyncio.sleep(wait_s)
        pending.set_result("PINEAPPLE-42")

    cfg = locked_config(tools=[lookup_secret])
    async with Agent(cfg) as agent:
        await pace()
        task = asyncio.create_task(deliver_later())
        try:
            resp = await agent.chat("Call lookup_secret with key 'alpha' and tell me the value.")
            text = await resp.text()
        except Exception as exc:  # noqa: BLE001
            stop_if_blocked(exc)
            record("s3", "FAIL", error_class=type(exc).__name__, waited=wait_s)
            return
        finally:
            task.cancel()
    ok = "PINEAPPLE-42" in text
    record("s3", "PASS" if ok else "FAIL", waited=wait_s, tool_called="t" in called_at)


async def s4a() -> None:
    """S4 프로세스 A: 세션을 저장하고 종료합니다."""
    conv_id = str(uuid.uuid4()) + "-" + uuid.uuid4().hex[:8]  # 32자 이상, 영숫자와 하이픈
    SAVE_DIR.mkdir(exist_ok=True)
    STATE_FILE.write_text(conv_id)
    async with Agent(locked_config(save_dir=str(SAVE_DIR), conversation_id=conv_id)) as agent:
        await pace()
        resp = await agent.chat("Remember this secret word: TANGERINE. Reply only 'ok'.")
        await resp.text()
    record("s4a", "SAVED", conversation_id_len=len(conv_id))


async def s4b() -> None:
    """S4 프로세스 B: 새 프로세스에서 복원하고 문맥이 이어지는지 확인합니다."""
    conv_id = STATE_FILE.read_text().strip()
    async with Agent(locked_config(save_dir=str(SAVE_DIR), conversation_id=conv_id)) as agent:
        await pace()
        resp = await agent.chat("What was the secret word I told you? Reply with the word only.")
        text = await resp.text()
    record("s4b", "PASS" if "TANGERINE" in text.upper() else "FAIL")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("item", choices=["s2", "s3", "s4a", "s4b"])
    ap.add_argument("--wait", type=int, default=600)
    args = ap.parse_args()
    if args.item == "s2":
        asyncio.run(s2())
    elif args.item == "s3":
        asyncio.run(s3(args.wait))
    elif args.item == "s4a":
        asyncio.run(s4a())
    else:
        asyncio.run(s4b())


if __name__ == "__main__":
    main()
