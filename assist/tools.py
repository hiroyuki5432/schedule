"""AI に渡す道具（MCP の stdio サーバ・標準ライブラリのみ）。

道具の一覧と中身は backend にある（``backend/app/assist_data.py``）。ここは中継するだけで、
道具を足すときにこのコンテナを作り直す必要は無い。
"""
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def api(path: str, params: dict | None = None):
    url = os.environ["ASSIST_API"].rstrip("/") + "/api/assist/data/" + urllib.parse.quote(path)
    if params:
        url += "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {os.environ['ASSIST_TOKEN']}"})
    try:
        with _OPENER.open(req, timeout=60) as r:
            return json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:                  # 理由を AI に返して直させる
        raise RuntimeError(f"{e.code}: {e.read().decode('utf-8', errors='replace')[:500]}") from None


def tool_list() -> list[dict]:
    return [
        {"name": t["name"], "description": t["description"],
         "inputSchema": {
             "type": "object",
             "properties": {p["name"]: {"type": "string", "description": p["description"]}
                            for p in t["params"]},
             "required": [p["name"] for p in t["params"] if p["required"]]}}
        for t in api("tools")
    ]


def handle(msg: dict) -> dict | None:
    method, rid = msg.get("method"), msg.get("id")
    if rid is None:                                      # 通知には返事をしない
        return None
    reply = lambda result: {"jsonrpc": "2.0", "id": rid, "result": result}
    fail = lambda code, text: {"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": text}}
    if method == "initialize":
        return reply({"protocolVersion": msg["params"].get("protocolVersion", "2025-06-18"),
                      "capabilities": {"tools": {}}, "serverInfo": {"name": "app", "version": "1"}})
    if method == "tools/list":
        try:
            return reply({"tools": tool_list()})
        except Exception as e:
            print(f"assist tools: {e}", file=sys.stderr)
            return fail(-32603, str(e))
    if method == "tools/call":
        p = msg.get("params") or {}
        try:
            args = {k: str(v) for k, v in (p.get("arguments") or {}).items() if v not in (None, "")}
            text, err = api(str(p.get("name")), args)["text"], False
        except Exception as e:
            text, err = f"{type(e).__name__}: {e}", True
        return reply({"content": [{"type": "text", "text": text}], "isError": err})
    if method == "ping":
        return reply({})
    return fail(-32601, "method not found")


def main() -> None:
    for line in sys.stdin.buffer:
        if not line.strip():
            continue
        out = handle(json.loads(line))
        if out is not None:
            sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode("utf-8") + b"\n")
            sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
