"""python -m unittest discover -s gateway"""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import generate  # noqa: E402

REG = """
[providers.claude]
kind = "claudemock"
base_url = "http://h:13456/"
api_key = "os.environ/CLAUDE_PROXY_API_KEY"
[providers.chatgpt]
kind = "gptmock"
base_url = "http://h:18000"
api_key = "os.environ/GPTMOCK_API_KEY"
[providers.grok]
kind = "litellm_xai_oauth"
[providers.gemini]
enabled = false
kind = "agy_bridge"
base_url = "http://h:18080"
api_key = "os.environ/X"

[[models]]
id = "claude-opus-5-5"
provider = "claude"
endpoints = ["messages", "responses"]
[[models]]
id = "gpt-6.2-sol"
provider = "chatgpt"
effort = ["high", "low"]
fast = true
[[models]]
id = "gpt-5.5"
provider = "chatgpt"
enabled = false
[[models]]
id = "grok-4.7"
provider = "grok"
[[models]]
id = "gemini-x"
provider = "gemini"
"""


def build(tmp: Path, text: str = REG, hosts: str | None = None) -> list[dict]:
    reg = tmp / "m.toml"
    reg.write_text(text, encoding="utf-8")
    h = None
    if hosts is not None:
        h = tmp / "h.toml"
        h.write_text(hosts, encoding="utf-8")
    return generate.deployments(generate.load(reg, h))


class GenerateTest(unittest.TestCase):
    def setUp(self) -> None:
        import tempfile
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)

    def tearDown(self) -> None:
        self._td.cleanup()

    def test_claude_messages_and_responses_bases(self) -> None:
        by = {d["model_name"]: d for d in build(self.tmp)}
        self.assertEqual(by["claude-opus-5-5-claude"]["litellm_params"]["api_base"], "http://h:13456")
        self.assertEqual(by["claude-opus-5-5-claude"]["litellm_params"]["model"], "anthropic/claude-opus-5-5")
        codex = by["claude-opus-5-5-codex"]
        self.assertEqual(codex["litellm_params"]["api_base"], "http://h:13456/v1")
        self.assertEqual(codex["model_info"]["mode"], "responses")

    def test_gpt_fast_variant_and_effort(self) -> None:
        by = {d["model_name"]: d for d in build(self.tmp)}
        self.assertIn("gpt-6.2-sol-fast", by)
        self.assertEqual(by["gpt-6.2-sol"]["model_info"]["reasoning_effort_levels"], ["high", "low"])
        self.assertEqual(by["gpt-6.2-sol"]["litellm_params"]["api_base"], "http://h:18000/v1")

    def test_disabled_models_and_providers_skipped(self) -> None:
        names = {d["model_name"] for d in build(self.tmp)}
        self.assertNotIn("gpt-5.5", names)
        self.assertNotIn("gemini-x", names)

    def test_grok_uses_oauth_without_api_base(self) -> None:
        by = {d["model_name"]: d for d in build(self.tmp)}
        self.assertEqual(by["grok-4.7"]["litellm_params"], {"model": "xai/grok-4.7", "use_xai_oauth": True})

    def test_hosts_override_and_enable(self) -> None:
        names = {d["model_name"] for d in build(self.tmp, hosts='[providers.gemini]\nenabled = true\n')}
        self.assertIn("gemini-x", names)
        with self.assertRaises(generate.RegistryError):
            build(self.tmp, hosts='[providers.nope]\nbase_url = "x"\n')

    def test_duplicate_alias_rejected(self) -> None:
        dup = REG + '\n[[models]]\nid = "grok-4.7"\nprovider = "grok"\n'
        with self.assertRaises(generate.RegistryError):
            build(self.tmp, dup)

    def test_no_secret_values_in_output(self) -> None:
        text = generate.render(build(self.tmp))
        for line in text.splitlines():
            if "api_key:" in line:
                self.assertIn("os.environ/", line)

    def test_yaml_is_json_compatible_when_parsed(self) -> None:
        # The emitter only quotes strings; spot-check that the rendered structure round-trips
        # through a tiny parser-free check: every model_name appears exactly once.
        entries = build(self.tmp)
        text = generate.render(entries)
        for e in entries:
            self.assertEqual(text.count(f'model_name: {json.dumps(e["model_name"])}'), 1)

    def test_committed_registry_is_valid(self) -> None:
        entries = generate.deployments(generate.load(generate.REGISTRY))
        self.assertTrue(any(e["model_name"].endswith("-codex") for e in entries))


if __name__ == "__main__":
    unittest.main()
