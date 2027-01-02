"""The BattleLab shelf tool (#1740 P1a): ``battlelab_shelf`` for an agent working on a mission.

A minimal stdio MCP server (``python -I -m agent_sessions.shelf_mcp``), the same shape as
`hq_report_mcp`, started by the agent CLI as its own child (`agent_tools`). ``shelf_add``: put a
result — a file, a link or a piece of text — on the mission's shelf for the operator to review.
``hand_over`` (#3054): give this step's declared values to later steps. It is listed only when the
step behind this launch hands something over, with a schema made from its own declaration; the
server judges every value (`mission_values`), and a refusal names a value and why, never the value.

Its only inputs are its own environment: ``BATTLELAB_SHELF_SOCKET`` and the PATH of this launch's
token file (``BATTLELAB_SHELF_TOKEN_FILE``). It takes **no mission or session argument**: the broker
(`shelf_broker`) maps the token to the launch. A relative path is resolved against this process's
own working directory (the agent's workspace) and sent absolute; every rule — the project
folders, roots, exclusions, symlinks, sizes, sniffing, credentials — is the server's
(`mission_shelf`), and a refusal comes back as one of `MEANING`. It never opens the file and makes
no network request.

Import-light on purpose (the agent starts it): only `memory_mcp`'s JSON-RPC helpers.
"""

from __future__ import annotations

import json
import os
import socket
import sys

from .memory_mcp import PRODUCT, PROTOCOL_VERSIONS, ToolError, _error, _result, _text, serve

ENV_SOCKET = "BATTLELAB_SHELF_SOCKET"
ENV_TOKEN_FILE = "BATTLELAB_SHELF_TOKEN_FILE"  # noqa: S105 — a variable NAME
TOKEN_MAX = 256
SERVER_NAME = "battlelab-shelf"
SERVER_VERSION = "1"
REPLY_MAX = 64 * 1024
#: The broker's request cap (`shelf_broker.REQUEST_MAX`).
REQUEST_MAX = 512 * 1024
TIMEOUT_S = 60.0  # a large file is hashed before the broker answers

#: What a refusal code means, in words an agent can act on. Nothing else a refusal ever says.
#: `mission_shelf.REFUSALS` IS this table (one source of truth, kept import-light here).
MEANING: dict[str, str] = {
    "bad_request": (
        "that item is not valid: give a title, a one-line why, and exactly one of path, url or "
        "text; kind (if given) is one of image, video, audio, document, link, text"
    ),
    "title_required": "every shelf item needs a short title",
    "kind_mismatch": (
        "the kind you gave does not match the item (a path's kind follows its file type)"
    ),
    "too_long": "too long: title is at most 120 characters, why 300, text 64 KB",
    "not_found": "no such file",
    "not_a_file": "that path is not a regular file",
    "symlink": "that path is a symbolic link; shelve the file it points to, inside the project",
    "outside_project": (
        "that file is outside this mission's project folders (or under an excluded folder); "
        "save it inside the project and shelve that"
    ),
    "too_large": "that file is too large for the shelf (1 GB at most)",
    "content_mismatch": "that file's contents do not match its extension; nothing was shelved",
    "url_invalid": "a link must be an http or https URL with a host",
    "url_credentials": "refused: that URL carries credentials; shelve it without them",
    "credential": (
        "refused: that contains a secret or looks like a credential, so nothing was shelved; "
        "describe it without the value"
    ),
    "shelf_full": "this mission's shelf is full (2,000 items)",
    "not_in_mission": "this session no longer belongs to a mission, so it cannot shelve items",
    "unknown_capability": "this session cannot shelve items; it was not started with the tool",
    "store_unavailable": f"{PRODUCT} cannot record shelf items right now; try again later",
    "unavailable": f"the {PRODUCT} shelf service is not reachable; try again later",
}
INSTRUCTIONS = (
    f"{PRODUCT} shelf: this session works on a mission. Put every result the operator should see "
    "on the mission's shelf with shelf_add: files you produced (images, video, audio, documents), "
    "links (a pull request, a deploy, a page) and text (an answer, a report, a finding). Give each "
    "a short title and one line saying why it matters. Files must be inside the project. The "
    "operator reviews the shelf; nothing you shelve is acted on."
)
TOOLS = [
    {
        "name": "shelf_add",
        "description": (
            "Put one result on this mission's shelf for the operator to review: exactly one of "
            "path (a file inside the project; relative paths are from your working directory), "
            "url (an http/https link) or text (up to 64 KB). Always give a short title and a "
            "one-line why. Use it for everything you produced that the operator should see."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "maxLength": 120},
                "why": {"type": "string", "maxLength": 300},
                "path": {"type": "string"},
                "url": {"type": "string"},
                "text": {"type": "string"},
                "kind": {
                    "type": "string",
                    "enum": ["image", "video", "audio", "document", "link", "text"],
                },
            },
            "required": ["title", "why"],
            "additionalProperties": False,
        },
    }
]
HAND_OVER_MEANING: dict[str, str] = {
    "bad_request": "give values: an object of name and value",
    "values_refused": "nothing was handed over, because of:",
    "call_too_large": "too much at once: 64 KB at most; publish an artifact and hand over its id",
    "too_many_calls": "this step has handed values over 20 times already; what it gave stays",
    "run_full": "this step has handed over 256 KB already; what it gave stays",
    "nothing_declared": "this step hands nothing over",
    "step_over": "this step is over, so its values are final; nothing was changed",
    "not_in_mission": "this session no longer belongs to a mission, so it can hand nothing over",
    "unknown_capability": "this session cannot hand values over; it was not started with the tool",
    "store_unavailable": f"{PRODUCT} cannot take values right now; try again later",
    "too_long": "too much at once: 64 KB at most; publish an artifact and hand over its id",
}
#: Why one value was refused. `mission_values.VALUE_CODES` IS this table's keys.
VALUE_MEANING: dict[str, str] = {
    "unknown_name": "is not a name this step declares",
    "wrong_type": "is not of its declared type",
    "empty": "is empty",
    "not_in_list": "is not one of its choices",
    "too_long": "is too long (text 8 KB, a link 2,048 characters)",
    "characters": "holds characters that are not text",
    "link_invalid": "is not an http or https link",
    "link_login": "is a link with a login in it; leave the login out",
    "artifact_unknown": "is not the id of an artifact this session published",
    "credential": "holds a secret or looks like a credential; describe it without the value",
}
HAND_OVER = "hand_over"


def hand_over_tool(gives: list[dict]) -> dict:
    """The tool's schema for one step, from its declaration."""
    props: dict[str, dict] = {}
    for g in gives:
        kind, about = g["type"], [g["about"]] if g["about"] else []
        if kind == "number":
            p: dict = {"type": "number"}
        elif kind == "yes_no":
            p = {"type": "boolean"}
        else:
            p = {"type": "string"}
            if kind == "choice":
                p["enum"] = g["choices"]
            hint = {
                "text": "Text, at most 8 KB.",
                "link": "An http or https link without a login.",
                "artifact": "The id of an artifact published in this session.",
                "branch": "A git branch name.",
                "commit": "A git commit id.",
            }.get(kind)
            about += [hint] if hint else []
        if g["optional"]:
            about.append("Optional.")
        if about:
            p["description"] = " ".join(about)
        props[g["name"]] = p
    return {
        "name": HAND_OVER,
        "description": (
            "Hand this step's values to the steps after it. They get exactly these values and do "
            "not read your messages. Call it before you stop, with every value that is not "
            "optional; you may call it again to change one while the step is open. All of a call "
            "is kept or none of it. Never put a password, key or token in a value."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "values": {"type": "object", "properties": props, "additionalProperties": False}
            },
            "required": ["values"],
            "additionalProperties": False,
        },
    }


class Unavailable(Exception):
    pass


def _read_token(token_file: str) -> str:
    """This launch's token, read from its private file (never a link), or ``""`` when absent."""
    if not token_file.startswith("/"):
        return ""
    try:
        fd = os.open(token_file, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except (FileNotFoundError, NotADirectoryError):
        return ""
    except OSError:
        raise Unavailable from None
    try:
        raw = os.read(fd, TOKEN_MAX + 1)
    except OSError:
        raise Unavailable from None
    finally:
        os.close(fd)
    if len(raw) > TOKEN_MAX:
        return ""
    try:
        return raw.decode("ascii").strip()
    except UnicodeDecodeError:
        return ""


def absolute(args: dict, cwd: str | None = None) -> dict:
    """The arguments with a relative ``path`` made absolute against the workspace (no realpath:
    the server resolves and judges it)."""
    out = dict(args)
    p = out.get("path")
    if isinstance(p, str) and p and not os.path.isabs(p):
        out["path"] = os.path.normpath(os.path.join(cwd or os.getcwd(), p))
    return out


def request(item: object, *, op: str = "add", env: dict | None = None) -> dict:
    """One request to the broker over its socket; the broker's reply object."""
    env = os.environ if env is None else env
    path, token = env.get(ENV_SOCKET, ""), _read_token(env.get(ENV_TOKEN_FILE, ""))
    if not path.startswith("/") or not token:
        return {"ok": False, "error": "unknown_capability"}
    payload = {"token": token, "op": op, "item": item}
    try:
        line = json.dumps(payload, ensure_ascii=False).encode("utf-8") + b"\n"
    except (TypeError, ValueError, UnicodeEncodeError):
        return {"ok": False, "error": "bad_request"}
    if len(line) > REQUEST_MAX:
        return {"ok": False, "error": "too_long"}
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(TIMEOUT_S)
            sock.connect(path)
            sock.sendall(line)
            data = b""
            while not data.endswith(b"\n") and len(data) <= REPLY_MAX:
                chunk = sock.recv(65536)
                if not chunk:
                    break
                data += chunk
    except OSError:
        raise Unavailable from None
    try:
        reply = json.loads(data)
    except ValueError:
        raise Unavailable from None
    if not isinstance(reply, dict):
        raise Unavailable
    return reply


class Server:
    def shelf_add(self, args: object) -> str:
        if not isinstance(args, dict):
            raise ToolError(MEANING["bad_request"])
        try:
            reply = request(absolute(args))
        except Unavailable:
            raise ToolError(MEANING["unavailable"]) from None
        if reply.get("ok") is not True:
            code = reply.get("error")
            raise ToolError(
                MEANING.get(code if isinstance(code, str) else "", MEANING["unavailable"])
            )
        kind = reply.get("kind") if isinstance(reply.get("kind"), str) else "item"
        return f"On the shelf ({kind}). The operator will review it."

    def tools(self) -> list[dict]:
        """``shelf_add``, and ``hand_over`` when this launch's step hands something over. Asked at
        each listing; a broker that does not answer leaves the shelf alone listed."""
        try:
            reply = request(None, op="values")
            gives = reply.get("gives") if reply.get("ok") is True else None
            return [*TOOLS, hand_over_tool(gives)] if gives else TOOLS
        except (Unavailable, KeyError, TypeError):
            return TOOLS

    def hand_over(self, args: object) -> str:
        if not isinstance(args, dict) or set(args) != {"values"}:
            raise ToolError(HAND_OVER_MEANING["bad_request"])
        try:
            reply = request(args["values"], op="hand_over")
        except Unavailable:
            raise ToolError(HAND_OVER_MEANING["store_unavailable"]) from None
        if reply.get("ok") is not True:
            code = reply.get("error")
            text = HAND_OVER_MEANING.get(
                code if isinstance(code, str) else "", HAND_OVER_MEANING["store_unavailable"]
            )
            lines = [
                f"- {r.get('name') or 'one value'} {VALUE_MEANING.get(r.get('code'), 'is refused')}"
                for r in reply.get("refused") or []
                if isinstance(r, dict)
            ]
            raise ToolError("\n".join([text, *lines]))
        missing = [m for m in reply.get("missing") or [] if isinstance(m, str)]
        if missing:
            return "Kept. Still to hand over: " + ", ".join(missing) + "."
        return "Handed over. Every value this step owes is there."

    def handle(self, msg: object) -> dict | None:
        if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
            return _error(None, -32600, "invalid request")
        method, rid = msg.get("method"), msg.get("id")
        is_request = "id" in msg
        if is_request and (isinstance(rid, bool) or not isinstance(rid, str | int)):
            return _error(None, -32600, "invalid request id")
        if not isinstance(method, str):
            return None if not is_request else _error(rid, -32600, "invalid request")
        if not is_request:
            return None
        params = msg.get("params")
        params = {} if params is None else params
        if not isinstance(params, dict):
            return _error(rid, -32602, "params must be an object")
        if method == "initialize":
            asked = params.get("protocolVersion")
            version = asked if asked in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0]
            return _result(
                rid,
                {
                    "protocolVersion": version,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
                    "instructions": INSTRUCTIONS,
                },
            )
        if method == "ping":
            return _result(rid, {})
        if method == "tools/list":
            return _result(rid, {"tools": self.tools()})
        if method == "tools/call":
            return _result(rid, self.call(params.get("name"), params.get("arguments")))
        return _error(rid, -32601, "method not found")

    def call(self, name: object, args: object) -> dict:
        if name not in ("shelf_add", HAND_OVER):
            return _text("unknown tool", error=True)
        try:
            return _text(self.shelf_add(args) if name == "shelf_add" else self.hand_over(args))
        except ToolError as exc:
            return _text(str(exc), error=True)
        except (UnicodeError, ValueError, OSError):
            return _text(MEANING["unavailable"], error=True)


def main() -> int:
    """The MCP server (stdio)."""
    if not os.environ.get(ENV_SOCKET, "").startswith("/") or not os.environ.get(ENV_TOKEN_FILE):
        sys.stderr.write(
            f"battlelab shelf tool: {ENV_SOCKET} and {ENV_TOKEN_FILE} must be set; {PRODUCT} sets "
            "them when it starts a mission's session\n"
        )
        return 2
    try:
        serve(sys.stdin.buffer, sys.stdout.buffer, Server())
    except (BrokenPipeError, KeyboardInterrupt):
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
