"""assist コンテナの受付。backend からの依頼で CLI を1回動かして答えを返す。

    ASSIST_CLI=claude ASSIST_KEY=… python -m assist.receiver

外には公開しない（compose の内側だけ）。それでも鍵の一致を確かめる。
"""
import hmac
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import runner

_JOBS: dict[str, threading.Event] = {}


class Handler(BaseHTTPRequestHandler):
    def _send(self, code: int, body: dict) -> None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        key = os.environ.get("ASSIST_KEY", "")
        if not key or not hmac.compare_digest(self.headers.get("X-Assist-Key", ""), key):
            return self._send(403, {"error": "forbidden"})
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        job = str(req.get("job"))
        if self.path == "/stop":
            if job in _JOBS:
                _JOBS[job].set()
            return self._send(200, {})
        cancel = _JOBS[job] = threading.Event()
        # 途中の文章を1行ずつ流し、最後の行が結果（長さを先に言わない＝閉じて終わり）
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.end_headers()

        def line(body: dict) -> None:
            try:
                self.wfile.write(json.dumps(body, ensure_ascii=False).encode("utf-8") + b"\n")
                self.wfile.flush()
            except OSError:
                cancel.set()                    # app がいなくなった＝続ける意味がない

        try:
            line({"answer": runner.run(os.environ["ASSIST_CLI"], req["prompt"], req["api"],
                                     req["token"], cancel,
                                     model=req.get("model", ""), on_text=lambda t: line({"text": t}))})
        except runner.Stopped:
            line({"stopped": True})
        except Exception as e:
            line({"error": str(e)})
        finally:
            _JOBS.pop(job, None)


def main() -> None:
    addr = (os.environ.get("ASSIST_HOST", "0.0.0.0"), int(os.environ.get("ASSIST_PORT", "8200")))
    ThreadingHTTPServer(addr, Handler).serve_forever()


if __name__ == "__main__":
    main()
