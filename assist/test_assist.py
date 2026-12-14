"""assist の単体テスト（標準ライブラリのみ）。リポジトリの直下で: python -m unittest assist.test_assist"""
import tempfile
import unittest
from pathlib import Path

from assist import runner, tools


class RunnerTest(unittest.TestCase):
    def test_claude_gets_only_our_tools(self):
        with tempfile.TemporaryDirectory() as d:
            args, stdin = runner.command("claude", "質問", Path(d), runner._mcp_server("http://x", "t"))
        self.assertEqual(stdin, "質問")
        self.assertEqual(args[args.index("--tools") + 1], "")          # 組み込みの道具なし
        self.assertEqual(args[args.index("--allowedTools") + 1], "mcp__app")
        self.assertIn("--strict-mcp-config", args)

    def test_model_must_not_carry_options(self):
        with tempfile.TemporaryDirectory() as d, self.assertRaises(ValueError):
            runner.command("claude", "q", Path(d), {}, "x --dangerously-skip-permissions")

    def test_codex_is_refused(self):
        with tempfile.TemporaryDirectory() as d, self.assertRaises(ValueError):
            runner.command("codex", "q", Path(d), {})

    def test_child_gets_no_secret_and_no_personal_instructions(self):
        env = runner.child_env({"ASSIST_KEY": "k", "PATH": "p"})
        self.assertNotIn("ASSIST_KEY", env)
        self.assertEqual(env["CLAUDE_CODE_DISABLE_CLAUDE_MDS"], "1")

    def test_partial_and_final_text(self):
        busy = '{"event":{"type":"content_block_start","content_block":{"type":"tool_use","name":"mcp__app__effort"}}}'
        self.assertIn("工数を集計", runner.partial_text("claude", busy))
        done = '{"type":"result","is_error":false,"result":"答え"}'
        self.assertEqual(runner.final_text("claude", busy + "\n" + done), "答え")
        self.assertEqual(runner.final_text("claude", '{"type":"result","is_error":true,"result":"x"}'), "")


class ToolsTest(unittest.TestCase):
    def setUp(self):
        self.real = tools.api
        self.calls = []

        def fake(path, params=None):
            self.calls.append((path, params))
            if path == "tools":
                return [{"name": "rows", "description": "行",
                         "params": [{"name": "sheet", "description": "名前", "required": True}]}]
            return {"text": "ok"}

        tools.api = fake

    def tearDown(self):
        tools.api = self.real

    def test_list_and_call_are_relayed(self):
        listed = tools.handle({"id": 1, "method": "tools/list"})["result"]["tools"]
        self.assertEqual(listed[0]["inputSchema"]["required"], ["sheet"])
        got = tools.handle({"id": 2, "method": "tools/call",
                            "params": {"name": "rows", "arguments": {"sheet": 3, "offset": ""}}})
        self.assertFalse(got["result"]["isError"])
        self.assertEqual(self.calls[-1], ("rows", {"sheet": "3"}))


if __name__ == "__main__":
    unittest.main()
