"""A stand-in for `opencode serve --stdio --port 0` (#2591), run as the agent's entrypoint.

Speaks the slice of OpenCode 2.4.5's local API `agent_providers` uses, on 127.0.0.1, behind HTTP
basic auth with the password from `OPENCODE_SERVER_PASSWORD`. It records what it was started with
(argv, environment NAMES, whether the password came in the environment) in `$FAKE_OC_DIR`, and
takes behaviour switches from files there:

* ``garbage``      — print something other than the address line, then hang
* ``fail500``      — every request answers 500 with a message that echoes the last key it was sent
* ``slow_ready``   — the integration and model lists stay empty for this many reads (default 2)
* ``polls``        — OAuth status answers pending this many times before complete (default 1)
* ``oauth_fail``   — the attempt fails instead of completing
* ``slow_url``     — wait this many seconds before printing the address line
"""

from __future__ import annotations

import base64
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

CTL = Path(os.environ["FAKE_OC_DIR"])
PASSWORD = os.environ.get("OPENCODE_SERVER_PASSWORD", "")
CONFIG = Path(os.environ.get("XDG_CONFIG_HOME", "/nonexistent")) / "opencode"


def flag(name: str, default: str | None = None) -> str | None:
    p = CTL / name
    return p.read_text().strip() if p.exists() else default


(CTL / "pids").open("a").write(f"{os.getpid()}\n")
(CTL / "started.json").write_text(
    json.dumps(
        {
            "argv": sys.argv[1:],
            "env_names": sorted(os.environ),
            "password_in_env": bool(PASSWORD),
            "cwd": os.getcwd(),
        }
    )
)

STATE_FILE = CTL / "state.json"
if STATE_FILE.exists():
    STATE = json.loads(STATE_FILE.read_text())
else:
    STATE = {"credentials": [], "seq": 0, "attempts": {}}
LOCK = threading.Lock()
READS = {"n": 0}
LAST_KEY = {"v": ""}

INTEGRATIONS = [
    {
        "id": "anthropic",
        "name": "Anthropic",
        "methods": [{"type": "key"}, {"type": "env", "names": ["ANTHROPIC_API_KEY"]}],
    },
    {"id": "openrouter", "name": "OpenRouter", "methods": [{"type": "key"}]},
    {
        "id": "github-copilot",
        "name": "GitHub Copilot",
        "methods": [
            {"type": "env", "names": ["COPILOT_GITHUB_TOKEN"]},
            {
                "id": "device",
                "type": "oauth",
                "label": "Login with GitHub Copilot",
                "form": [
                    {
                        "key": "deploymentType",
                        "title": "Select GitHub deployment type",
                        "required": True,
                        "type": "string",
                        "options": [
                            {"value": "github.com", "label": "GitHub.com", "description": "Public"},
                            {"value": "enterprise", "label": "GitHub Enterprise"},
                        ],
                    },
                    {
                        "key": "enterpriseUrl",
                        "title": "Enterprise URL",
                        "required": True,
                        "type": "string",
                        "when": [{"key": "deploymentType", "op": "eq", "value": "enterprise"}],
                    },
                ],
            },
        ],
    },
    {
        "id": "codeprov",
        "name": "Code Provider",
        "methods": [{"id": "paste", "type": "oauth", "label": "Paste a code"}],
    },
    {
        "id": "weird",
        "name": "Weird",
        "methods": [{"type": "command", "command": ["rm", "-rf", "/"]}],
    },
]
FREE = [
    {
        "id": "big-pickle",
        "providerID": "opencode",
        "name": "Big Pickle",
        "cost": [{"input": 0, "output": 0}],
        "enabled": True,
    }
]
PROVIDER_MODELS = {
    "anthropic": [
        {
            "id": "claude-sonnet-5",
            "providerID": "anthropic",
            "name": "Claude Sonnet 5",
            "cost": [{"input": 3, "output": 15}],
        }
    ],
    "openrouter": [
        {
            "id": "meta/muse:free",
            "providerID": "openrouter",
            "name": "Muse",
            "cost": [{"input": 0, "output": 0}],
        }
    ],
    "github-copilot": [
        {"id": "gpt-5.5", "providerID": "github-copilot", "name": "GPT-5.5", "cost": []}
    ],
}


def save():
    STATE_FILE.write_text(json.dumps(STATE))


def ready() -> bool:
    READS["n"] += 1
    return READS["n"] > int(flag("slow_ready", "2"))


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, status: int, body=None):
        data = b"" if body is None else json.dumps(body).encode()
        self.send_response(status)
        if data:
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"null") if n else None

    def authed(self) -> bool:
        want = "Basic " + base64.b64encode(f"opencode:{PASSWORD}".encode()).decode()
        return bool(PASSWORD) and self.headers.get("Authorization") == want

    def handle_any(self, method: str):
        if not self.authed():
            return self.reply(
                401, {"_tag": "UnauthorizedError", "message": "Authentication required"}
            )
        body = self.body() if method in ("POST", "PATCH", "PUT") else None
        if isinstance(body, dict) and isinstance(body.get("key"), str):
            LAST_KEY["v"] = body["key"]
        if flag("fail500") is not None:
            return self.reply(500, {"_tag": "UnknownError", "message": f"boom {LAST_KEY['v']}"})
        parts = self.path.split("?")[0].strip("/").split("/")
        with LOCK:
            return self.route(method, parts, body)

    def route(self, method, parts, body):
        loc = {"location": {"directory": os.getcwd()}}
        if parts == ["api", "integration"] and method == "GET":
            data = [
                {**i, "methods": [m for m in i["methods"] if m["type"] in ("key", "env")]}
                for i in INTEGRATIONS
            ]
            return self.reply(200, {**loc, "data": data if ready() else []})
        if parts[:2] == ["api", "integration"] and len(parts) == 3 and method == "GET":
            i = next((x for x in INTEGRATIONS if x["id"] == parts[2]), None)
            if i is None or READS["n"] <= int(flag("slow_ready", "2")):
                return self.reply(404, {"_tag": "IntegrationNotFoundError", "message": "nope"})
            return self.reply(200, {**loc, "data": {**i, "connections": []}})
        if parts[:2] == ["api", "integration"] and parts[3:5] == ["connect", "key"]:
            STATE["seq"] += 1
            for c in STATE["credentials"]:
                if c["integrationID"] == parts[2]:
                    c["active"] = False
            STATE["credentials"].append(
                {
                    "id": f"cred_{STATE['seq']:04d}x",
                    "integrationID": parts[2],
                    "label": body.get("label"),
                    "active": True,
                    "value": {"type": "key", "key": body["key"]},
                }
            )
            save()
            return self.reply(204)
        if parts[:2] == ["api", "integration"] and parts[3:5] == ["connect", "oauth"]:
            if len(parts) == 5 and method == "POST":
                aid = f"con_{len(STATE['attempts']) + 1:04d}"
                mode = "code" if parts[2] == "codeprov" else "auto"
                STATE["attempts"][aid] = {
                    "integration": parts[2],
                    "polls": 0,
                    "state": "pending",
                    "label": body.get("label"),
                }
                save()
                now = int(time.time() * 1000)
                exp = int(flag("expires_ms", str(600_000)))
                return self.reply(
                    200,
                    {
                        **loc,
                        "data": {
                            "attemptID": aid,
                            "url": "https://github.com/login/device",
                            "instructions": "Enter code: ABCD-1234",
                            "mode": mode,
                            "time": {"created": now, "expires": now + exp},
                        },
                    },
                )
            a = STATE["attempts"].get(parts[5])
            if a is None:
                return self.reply(
                    404, {"_tag": "IntegrationAttemptNotFoundError", "message": "gone"}
                )
            if method == "DELETE":
                a["state"] = "cancelled"
                save()
                return self.reply(204)
            if parts[6:] == ["complete"]:
                a["state"] = "coded" if body.get("code") == "good" else "failed"
                if a["state"] == "coded":
                    self.complete(parts[2], a)
                save()
                return self.reply(204)
            if a["state"] == "pending":
                a["polls"] += 1
                if a["polls"] > int(flag("polls", "1")):
                    if flag("oauth_fail") is not None:
                        a["state"] = "failed"
                    else:
                        self.complete(parts[2], a)
                save()
            status = {"pending": "pending", "complete": "complete", "coded": "complete"}.get(
                a["state"], "failed"
            )
            return self.reply(
                200, {**loc, "data": {"status": status, "time": {"created": 0, "expires": 0}}}
            )
        if parts == ["api", "credential"]:
            return self.reply(200, {"data": STATE["credentials"]})
        if parts[:2] == ["api", "credential"] and parts[3:] == ["activate"]:
            for c in STATE["credentials"]:
                tgt = next((x for x in STATE["credentials"] if x["id"] == parts[2]), None)
                if tgt and c["integrationID"] == tgt["integrationID"]:
                    c["active"] = c["id"] == parts[2]
            save()
            return self.reply(204)
        if parts[:2] == ["api", "credential"] and method == "DELETE":
            STATE["credentials"] = [c for c in STATE["credentials"] if c["id"] != parts[2]]
            save()
            return self.reply(204)
        if parts == ["api", "model"]:
            if not ready():
                return self.reply(200, {**loc, "data": []})
            models = list(FREE)
            for i in {c["integrationID"] for c in STATE["credentials"]}:
                models += PROVIDER_MODELS.get(i, [])
            cfg = CONFIG / "opencode.jsonc"  # custom providers (#2865), as the vendor lists them
            try:
                defined = json.loads(cfg.read_text()).get("providers", {})
            except (OSError, ValueError):  # absent, or with comments the real one would read
                defined = {}
            for pid, p in defined.items():
                for mid, m in (p.get("models") or {}).items():
                    models.append({"id": mid, "providerID": pid, "name": m.get("name")})
            return self.reply(200, {**loc, "data": models})
        if parts == ["api", "model", "default"]:
            return self.reply(200, {**loc, "data": None})
        return self.reply(404, {"_tag": "NotFound", "message": "no route"})

    def complete(self, integration, a):
        a["state"] = "complete"
        STATE["seq"] += 1
        STATE["credentials"].append(
            {
                "id": f"cred_{STATE['seq']:04d}o",
                "integrationID": integration,
                "label": a.get("label"),
                "active": True,
                "value": {"type": "oauth", "access": "tok-SECRET-OAUTH"},
            }
        )

    def do_GET(self):
        self.handle_any("GET")

    def do_POST(self):
        self.handle_any("POST")

    def do_DELETE(self):
        self.handle_any("DELETE")

    def do_PATCH(self):
        self.handle_any("PATCH")


def main():
    if sys.argv[1:] != ["serve", "--stdio", "--port", "0"]:
        print("unexpected argv", file=sys.stderr)
        sys.exit(2)
    if flag("garbage") is not None:
        print("not an address", flush=True)
        time.sleep(600)
        return
    time.sleep(float(flag("slow_url", "0")))
    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    print(json.dumps({"url": f"http://127.0.0.1:{srv.server_address[1]}"}), flush=True)
    srv.serve_forever()


main()
