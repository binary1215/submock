"""python -m unittest discover -s gateway"""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import generate  # noqa: E402

REG = """
[proxy]
base_url = "http://h:18080/"
api_key = "os.environ/SUBMOCK_API_KEY"
[providers.claude]
[providers.chatgpt]
[providers.grok]
[providers.gemini]
enabled = false

[[models]]
id = "claude-opus-5-5"
provider = "claude"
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


class GenerateTest(unittest.TestCase):
    def setUp(self) -> None:
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)

    def tearDown(self) -> None:
        self._td.cleanup()

    def build(self, text: str = REG, hosts: str | None = None) -> dict[str, dict]:
        reg = self.tmp / "m.toml"
        reg.write_text(text, encoding="utf-8")
        h = None
        if hosts is not None:
            h = self.tmp / "h.toml"
            h.write_text(hosts, encoding="utf-8")
        return {d["model_name"]: d for d in generate.deployments(generate.load(reg, h))}

    def test_every_model_gets_claude_and_openai_deployments_on_one_proxy(self) -> None:
        by = self.build()
        for mid in ["claude-opus-5-5", "gpt-6.2-sol", "gpt-6.2-sol-fast", "grok-4.7"]:
            m, r = by[f"{mid}-claude"], by[f"{mid}-openai"]
            self.assertEqual(m["litellm_params"], {"model": f"anthropic/{mid}", "api_base": "http://h:18080", "api_key": "os.environ/SUBMOCK_API_KEY"})
            self.assertEqual(m["model_info"]["supported_endpoints"], ["/v1/messages"])
            self.assertEqual(r["litellm_params"]["model"], f"openai/{mid}")
            self.assertEqual(r["litellm_params"]["api_base"], "http://h:18080/v1")
            self.assertEqual(r["model_info"]["mode"], "responses")
        self.assertEqual(len(by), 8)

    def test_effort_levels_carried_on_both(self) -> None:
        by = self.build()
        self.assertEqual(by["gpt-6.2-sol-claude"]["model_info"]["reasoning_effort_levels"], ["high", "low"])
        self.assertTrue(by["gpt-6.2-sol-fast-openai"]["model_info"]["supports_reasoning"])
        self.assertNotIn("supports_reasoning", by["grok-4.7-openai"]["model_info"])

    def test_disabled_models_and_providers_skipped(self) -> None:
        names = set(self.build())
        self.assertFalse(any(n.startswith("gpt-5.5") or n.startswith("gemini-x") for n in names))

    def test_hosts_override_proxy_and_provider(self) -> None:
        by = self.build(hosts='[proxy]\nbase_url = "http://10.0.0.1:1"\n[providers.gemini]\nenabled = true\n')
        self.assertEqual(by["grok-4.7-claude"]["litellm_params"]["api_base"], "http://10.0.0.1:1")
        self.assertIn("gemini-x-openai", by)
        with self.assertRaises(generate.RegistryError):
            self.build(hosts='[providers.nope]\nenabled = true\n')
        with self.assertRaises(generate.RegistryError):
            self.build(hosts='[other]\nx = 1\n')

    def test_api_key_must_be_an_env_reference(self) -> None:
        with self.assertRaises(generate.RegistryError):
            self.build(REG.replace('"os.environ/SUBMOCK_API_KEY"', '"sk-literal"'))

    def test_duplicate_alias_rejected(self) -> None:
        with self.assertRaises(generate.RegistryError):
            self.build(REG + '\n[[models]]\nid = "grok-4.7"\nprovider = "grok"\n')

    def test_render_quotes_and_counts(self) -> None:
        text = generate.render(list(self.build().values()))
        self.assertEqual(text.count("model_name:"), 8)
        for line in text.splitlines():
            if "api_key:" in line:
                self.assertIn("os.environ/", line)

    def test_committed_registry_is_valid(self) -> None:
        entries = generate.deployments(generate.load(generate.REGISTRY))
        names = {e["model_name"] for e in entries}
        self.assertIn("claude-opus-5-5-claude", names)
        self.assertIn("gpt-6.2-sol-openai", names)
        self.assertFalse(any(n.endswith("-codex") for n in names))


if __name__ == "__main__":
    unittest.main()
