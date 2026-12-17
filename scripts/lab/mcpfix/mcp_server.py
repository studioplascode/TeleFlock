#!/usr/bin/env python3
"""The MCP failures lab's MCP server (architecture §3.15 "Failed calls"): the OAuth-protected
Streamable HTTP server of `crates/tf-hostd/src/ops/mcp/testdata/oauth_server.py` (OAuth 2.1,
discovery, dynamic client registration, PKCE, rotating refresh tokens), switched between failure
modes from a control port that stays up whatever the MCP port does.

    mcp_server.py --port 47791 --control-port 47792 [--auto-approve] [--static-token T] [--log FILE]

Modes (`POST /mode {"mode": …}` on the control port):
- `up`: the MCP endpoint answers; without a valid access token it answers 401 with a
  `WWW-Authenticate: Bearer … resource_metadata=…` challenge (signed out).
- `down`: the MCP port is closed: connections are refused (unreachable).
- `hang`: the MCP endpoint takes every request and never answers until the mode changes (timeout).
- `toolerror`: `tools/call` answers `isError: true` (the server ran the tool and it failed).

`POST /revoke` forgets every access and refresh token (an expired, revoked sign-in: the client's
refresh is refused with `invalid_grant`). `GET /state` answers the mode, the tokens alive and every
MCP request seen. `--static-token` also accepts one fixed bearer token (a server configured with an
`Authorization` header instead of a sign-in) until a revoke. Standard library only.
"""
import argparse
import importlib.util
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
OAUTH = os.path.join(HERE, "..", "..", "..", "crates", "tf-hostd", "src", "ops", "mcp", "testdata", "oauth_server.py")
spec = importlib.util.spec_from_file_location("oauth_server", OAUTH)
oauth = importlib.util.module_from_spec(spec)
spec.loader.exec_module(oauth)

LOCK = threading.Lock()
STATE = {"mode": "up", "seen": []}
CHANGED = threading.Condition(LOCK)
LOG = None


def log(line):
    text = f"{time.strftime('%H:%M:%S')} {line}\n"
    sys.stderr.write("[lab-mcp] " + text)
    if LOG:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(text)


def mode():
    with LOCK:
        return STATE["mode"]


class McpHandler(oauth.Handler):
    """oauth_server's handler, with the `hang` and `toolerror` modes and a record of every request."""

    def log_message(self, fmt, *args):
        log(fmt % args)

    def mcp(self, raw):
        try:
            msg = json.loads(raw or b"{}")
        except ValueError:
            msg = {}
        method = msg.get("method")
        name = (msg.get("params") or {}).get("name") if method == "tools/call" else None
        authorized = oauth.TOKENS.get(self.headers.get("Authorization", "")[7:], 0) >= time.time()
        with LOCK:
            now = STATE["mode"]
            STATE["seen"].append({"at": time.time(), "mode": now, "method": method, "tool": name, "authorized": authorized})
            del STATE["seen"][:-200]
        if now == "hang":
            log(f"hang {method} {name or ''}")
            # Hold the request open, unanswered, until the mode changes (or 5 min), then drop it.
            with CHANGED:
                CHANGED.wait_for(lambda: STATE["mode"] != "hang", timeout=300)
            self.close_connection = True
            return
        if now == "toolerror" and method == "tools/call" and authorized:
            mid = msg.get("id")
            return self.send_json(200, {"jsonrpc": "2.0", "id": mid, "result": {"isError": True, "content": [{"type": "text", "text": f"{name} failed: the lab's backing service answered 503 (rate limited for 60 s)"}]}})
        return super().mcp(raw)


class McpServer:
    """The MCP port: opened in every mode but `down`."""

    def __init__(self, host, port, public_host, auto_approve):
        self.host, self.port, self.public_host, self.auto_approve = host, port, public_host, auto_approve
        self.srv = None
        self.thread = None

    def open(self):
        if self.srv:
            return
        srv = ThreadingHTTPServer((self.host, self.port), McpHandler)
        srv.daemon_threads = True
        srv.public_host = self.public_host
        srv.auto_approve = self.auto_approve
        self.srv = srv
        self.thread = threading.Thread(target=srv.serve_forever, daemon=True)
        self.thread.start()
        log(f"MCP endpoint listening on http://{self.public_host}:{self.port}/mcp")

    def close(self):
        if not self.srv:
            return
        srv, self.srv = self.srv, None
        srv.shutdown()
        srv.server_close()
        log("MCP port closed")


class Control(BaseHTTPRequestHandler):
    server_version = "tf-lab-mcp-control/1.0"

    def log_message(self, fmt, *args):
        pass

    def answer(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def state(self):
        with LOCK:
            return {"mode": STATE["mode"], "tokens": sum(1 for v in oauth.TOKENS.values() if v >= time.time()), "refresh": len(oauth.REFRESH), "seen": list(STATE["seen"])}

    def do_GET(self):
        if self.path == "/state":
            return self.answer(200, self.state())
        self.answer(404, {"error": "not found"})

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}") if n else {}
        if self.path == "/mode":
            want = body.get("mode")
            if want not in ("up", "down", "hang", "toolerror"):
                return self.answer(400, {"error": f"unknown mode {want!r}"})
            with CHANGED:
                STATE["mode"] = want
                CHANGED.notify_all()
            if want == "down":
                self.server.mcp.close()
            else:
                self.server.mcp.open()
            log(f"mode {want}")
            return self.answer(200, self.state())
        if self.path == "/revoke":
            oauth.TOKENS.clear()
            oauth.REFRESH.clear()
            log("every token revoked")
            return self.answer(200, self.state())
        self.answer(404, {"error": "not found"})


def main():
    global LOG
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=47791)
    ap.add_argument("--control-port", type=int, default=47792)
    ap.add_argument("--public-host", help="host name in URLs (default: --host)")
    ap.add_argument("--auto-approve", action="store_true")
    ap.add_argument("--static-token")
    ap.add_argument("--log")
    a = ap.parse_args()
    LOG = a.log
    if a.static_token:
        oauth.TOKENS[a.static_token] = float("inf")
    mcp = McpServer(a.host, a.port, a.public_host or a.host, a.auto_approve)
    mcp.open()
    ctl = ThreadingHTTPServer((a.host, a.control_port), Control)
    ctl.daemon_threads = True
    ctl.mcp = mcp
    log(f"control on http://{a.host}:{a.control_port}")
    ctl.serve_forever()


if __name__ == "__main__":
    main()
