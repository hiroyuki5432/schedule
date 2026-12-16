"""AI の CLI（Claude Code / Copilot）を1回動かして答えを返す。

道具は自分の MCP（tools.py）だけを許し、shell とファイル書き込みは禁じる。作業フォルダは毎回空。
Copilot 向けの起動指定は偽のモデルで確かめただけで、GitHub の認証を通した実機では未確認。
Codex は shell の読み取りを止められないので対応しない。
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

CLIS = ("claude", "copilot")
SECRET_PREFIX = "ASSIST_"    # 受付の合言葉などは CLI へ渡さない
TIMEOUT_SEC = 600
_SYSTEM = "あなたは業務システムの相談相手です。使える道具は app の読み取りだけです。"
_HERE = Path(__file__).parent
_MODEL = re.compile(r"[A-Za-z0-9][\w.:/-]{0,79}")       # 起動の引数になる＝記号を通さない


class Stopped(Exception):
    pass


def _mcp_server(api: str, token: str) -> dict:
    return {"command": sys.executable, "args": ["-m", f"{__package__}.tools"],
            "env": {"ASSIST_API": api, "ASSIST_TOKEN": token,
                    "PYTHONPATH": str(_HERE.parents[__package__.count(".")])}}


def command(cli: str, prompt: str, work: Path, server: dict,
            model: str = "") -> tuple[list[str], str | None]:
    """(起動の引数, 標準入力に流す文字列)。model が空なら CLI の標準。"""
    args, stdin = _base_command(cli, prompt, work, server)
    if model:
        if not _MODEL.fullmatch(model):
            raise ValueError("モデルの指定が正しくありません")
        args += ["--model", model]
    return args, stdin


def _base_command(cli: str, prompt: str, work: Path, server: dict) -> tuple[list[str], str | None]:
    if cli == "claude":
        cfg = work / "mcp.json"
        cfg.write_text(json.dumps({"mcpServers": {"app": server}}), encoding="utf-8")
        return (["claude", "-p", "--output-format", "stream-json", "--verbose",
                 "--include-partial-messages", "--mcp-config", str(cfg),
                 "--strict-mcp-config", "--tools", "", "--allowedTools", "mcp__app",
                 "--setting-sources", "project", "--disable-slash-commands",
                 "--no-session-persistence", "--system-prompt", _SYSTEM], prompt)
    if cli == "copilot":
        cfg = work / "mcp.json"
        cfg.write_text(json.dumps({"mcpServers": {"app": {
            "type": "local", "tools": ["*"], **server}}}), encoding="utf-8")
        # --available-tools が無いと shell・view・web_fetch なども AI に見える（1.0.128 で確認）。
        return (["copilot", "-p", prompt, "-s", "--no-color", "--no-ask-user", "--no-auto-update",
                 "--available-tools=app",
                 "--secret-env-vars=COPILOT_GITHUB_TOKEN,GH_TOKEN,GITHUB_TOKEN",
                 "--disable-builtin-mcps", "--no-custom-instructions",
                 f"--additional-mcp-config=@{cfg}", "--allow-tool=app",
                 "--deny-tool=shell", "--deny-tool=write"], None)
    raise ValueError(f"対応していない AI です: {cli}（{' / '.join(CLIS)}）")


def _events(stdout: str):
    for line in stdout.splitlines():
        try:
            d = json.loads(line)
        except ValueError:          # 書きかけの行・イベントでない出力
            continue
        if isinstance(d, dict):
            yield d


# 道具を使っている間に画面へ出す言葉。"⏳ " で始まる文は「本文ではなく途中の様子」
BUSY = "⏳ "
_DOING: dict[str, str] = {
    "overview": "全体を確認しています",
    "rows": "シートを読んでいます",
    "effort": "工数を集計しています",
    "worklog": "日報を読んでいます",
    "monthly_plan": "月次計画を読んでいます",
}


def _doing(tool: str) -> str:
    return f"{BUSY}{_DOING.get(tool.rsplit('__', 1)[-1], '調べています')}…"


def partial_text(cli: str, stdout: str) -> str:
    """走っている途中の標準出力から、いま見せる文（本文か、途中の様子）を取り出す。"""
    if cli == "copilot":                                # -s は答えの文章がそのまま流れる
        return stdout.strip()
    text, fresh, now = "", False, ""
    for d in _events(stdout):
        e = d.get("event") or {}
        block, delta = e.get("content_block") or {}, e.get("delta") or {}
        if e.get("type") == "message_start":
            fresh = True                                # 次の文章が来たら前のぶんと入れ替える
        elif block.get("type") == "tool_use":
            now = _doing(str(block.get("name", "")))
        elif block.get("type") == "thinking":
            now = f"{BUSY}考えています…"
        if delta.get("type") == "text_delta":
            text, fresh, now = ("" if fresh else text) + delta.get("text", ""), False, ""
    return now or text


def final_text(cli: str, stdout: str) -> str:
    if cli == "claude":
        for d in _events(stdout):
            if d.get("type") == "result":
                return "" if d.get("is_error") else str(d.get("result") or "").strip()
        return ""
    return stdout.strip()


def _kill(p: subprocess.Popen) -> None:
    if p.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(p.pid)], capture_output=True)
    else:
        os.killpg(p.pid, 9)


def child_env(base) -> dict[str, str]:
    """CLI に渡す環境変数。受付の合言葉は渡さず、個人の指示やメモリは読ませない。

    ``--setting-sources project`` だけでは、手元の CLAUDE.md（利用者個人のもの）が
    読み込まれて外へ送られる（実機で確認）。下の2つで止める。
    """
    env = {k: v for k, v in base.items() if not k.startswith(SECRET_PREFIX)}
    env["CLAUDE_CODE_DISABLE_CLAUDE_MDS"] = "1"
    env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"] = "1"
    return env


def run(cli: str, prompt: str, api: str, token: str,
        cancel: threading.Event, timeout: int = TIMEOUT_SEC,
        model: str = "", on_text=None) -> str:
    with tempfile.TemporaryDirectory(prefix="assist-", ignore_cleanup_errors=True) as tmp:
        work = Path(tmp)
        args, stdin = command(cli, prompt, work, _mcp_server(api, token), model)
        exe = shutil.which(args[0])
        if exe is None:
            raise RuntimeError(f"AI の CLI（{args[0]}）が見つかりません。設置した人に知らせてください")
        env = child_env(os.environ)
        out, err = work / "stdout.txt", work / "stderr.txt"
        with out.open("wb") as o, err.open("wb") as e:
            p = subprocess.Popen([exe, *args[1:]], cwd=work, env=env, stdout=o, stderr=e,
                                 stdin=subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
                                 start_new_session=os.name != "nt")
            try:
                if stdin is not None:
                    p.stdin.write(stdin.encode("utf-8"))
                    p.stdin.close()
                end, shown = time.monotonic() + timeout, ""
                while p.poll() is None:
                    if on_text:
                        now = partial_text(cli, out.read_bytes().decode("utf-8", errors="ignore"))
                        if now and now != shown:
                            shown = now
                            on_text(now)
                    if cancel.wait(0.3):
                        raise Stopped()
                    if time.monotonic() > end:
                        raise RuntimeError("時間がかかりすぎたので打ち切りました。頼む範囲を小さくしてください")
            finally:
                _kill(p)
                p.wait(timeout=30)
        text = final_text(cli, out.read_text(encoding="utf-8", errors="replace"))
        if p.returncode != 0 or not text:
            tail = err.read_text(encoding="utf-8", errors="replace")[-800:]
            print(f"assist: {cli} exit={p.returncode}\n{tail}", file=sys.stderr, flush=True)
            raise RuntimeError("AI が答えを返せませんでした。続くようなら設置した人に知らせてください")
        return text
