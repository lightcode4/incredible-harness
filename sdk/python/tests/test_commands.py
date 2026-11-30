"""Unit tests for LightCode4 Python / Slash Command Router, @ Mention Resolver & Fuzzy Autocomplete."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from lightcode4.commands import (
    discover_slash_commands,
    expand_slash_command,
    get_autocomplete_suggestions,
    preprocess_prompt,
    resolve_at_mentions,
)


class TestCommandContextParser(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.ws = Path(self._tmp.name)
        (self.ws / ".harness" / "commands").mkdir(parents=True)
        (self.ws / "src").mkdir(parents=True)
        (self.ws / ".harness" / "commands" / "brag.md").write_text(
            "---\ndescription: Summarize recent commits\n---\nSummarize wins from @git.\nFocus: $ARGUMENTS\n",
            encoding="utf-8",
        )
        (self.ws / "src" / "app.py").write_text(
            "def compute_total(a, b):\n    return a + b\n",
            encoding="utf-8",
        )
        (self.ws / "STATE.md").write_text(
            "# STATE\n## Active Step\n- [/] Implement billing\n",
            encoding="utf-8",
        )
        (self.ws / "lightcode4.md").write_text(
            "# Rules\nAlways test changes.\n",
            encoding="utf-8",
        )
        subprocess.run(["git", "init", "-b", "main"], cwd=self.ws, capture_output=True, check=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=self.ws, capture_output=True, check=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=self.ws, capture_output=True, check=True)
        subprocess.run(["git", "add", "-A"], cwd=self.ws, capture_output=True, check=True)
        subprocess.run(["git", "commit", "-m", "feat: add compute_total"], cwd=self.ws, capture_output=True, check=True)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_discover_and_expand_slash_command(self) -> None:
        cmds = discover_slash_commands(self.ws)
        self.assertTrue(any(c.name == "brag" and "Summarize" in c.description for c in cmds))
        cmd, args, expanded = expand_slash_command("/brag Q4 launch", self.ws)
        self.assertIsNotNone(cmd)
        self.assertEqual(args, "Q4 launch")
        self.assertIn("Focus: Q4 launch", expanded)

    def test_resolve_file_folder_git_state_url_and_ignore_email(self) -> None:
        prompt = (
            "Review @src/app.py @src/ @state @rules @https://example.com/docs "
            "and email dev@example.com without resolving emails"
        )
        final_prompt, contexts = resolve_at_mentions(
            prompt,
            self.ws,
            url_fetcher=lambda _u: "<html><body><h1>Docs</h1><p>Hello API</p></body></html>",
        )
        sources = [c.source for c in contexts]
        self.assertIn("src/app.py", sources)
        self.assertIn("src/", sources)
        self.assertIn("STATE.md", sources)
        self.assertIn("workspace-rules", sources)
        self.assertIn("https://example.com/docs", sources)
        self.assertFalse(any("example.com" == s for s in sources))
        self.assertIn('<context source="src/app.py">', final_prompt)
        self.assertIn("def compute_total", final_prompt)
        self.assertIn("Hello API", final_prompt)

    def test_preprocess_chains_slash_template_into_git_mention(self) -> None:
        pre = preprocess_prompt("/brag sprint 12", self.ws)
        self.assertIsNotNone(pre.matched_command)
        self.assertEqual(pre.matched_command.name, "brag")
        self.assertTrue(any(c.source == "git:git" for c in pre.contexts))
        self.assertIn("feat: add compute_total", pre.final_prompt)
        self.assertIn("Focus: sprint 12", pre.final_prompt)

    def test_symbol_mention_fallback(self) -> None:
        final_prompt, contexts = resolve_at_mentions("Explain @compute_total", self.ws)
        self.assertTrue(any(c.kind == "symbol" and "compute_total" in c.source for c in contexts))
        self.assertIn("return a + b", final_prompt)

    def test_fuzzy_autocomplete_for_slash_and_at_mentions(self) -> None:
        slash_sugg = get_autocomplete_suggestions("/br", self.ws)
        self.assertTrue(any(s.trigger == "/brag" for s in slash_sugg))

        file_sugg = get_autocomplete_suggestions("check @ap", self.ws)
        self.assertTrue(any(s.trigger == "@src/app.py" for s in file_sugg))

        git_sugg = get_autocomplete_suggestions("audit @gi", self.ws)
        self.assertTrue(any(s.trigger == "@git" for s in git_sugg))


if __name__ == "__main__":
    unittest.main()
