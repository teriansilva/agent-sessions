"""Third-party MCP servers in the Library (#2163): registered once, checked, delivered per project.

The operator registers a server once — a remote (streamable HTTP) URL, or an installed package
(P1b) — with its plain settings and the NAMES of the variables that hold its credentials. Every
new agent launch in a project the server is enabled for gets it through the per-launch tool
channel (`agent_tools`), as ``python -I -m agent_sessions.mcp_launch <id>``: only an id and the
secrets capability's PATHS ride argv. The launcher asks the secrets broker (op ``mcp``) for the
resolved settings, which this module computes. See ``docs/invariants/mcp-servers.md``.

**Credentials resolve per project with the variables store's own rule**: the project's own
record of that name, else the library record it binds by ``ref: global``, else missing — never
another project's value, never an unbound library value. The ``shared`` scope (a check of the
library values themselves) reads the library record directly.

**Staleness is derived, never stored.** A check result counts only while its ``(revision,
digest)`` equals the digest computed NOW from a strict read of both stores (`resolve`). Every
decision — settlement, enable, delivery — takes the broker's ``access_fence`` first, then this
store's lock (`fence`), and computes the digest inside them.
"""

from __future__ import annotations

import collections
import contextlib
import functools
import hashlib
import json
import logging
import os
import re
import secrets
import time
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import TypeVar
from urllib.parse import urlsplit

from . import brand, error_text, parsed_file, variable_names
from .atomicjson import atomic_write_json, json_write_lock
from .error_text import said

log = logging.getLogger(__name__)

STORE_VERSION = 1
#: Servers one project may have turned on. Claude Code takes them all in ONE argument
#: (`--mcp-config`), at about 0.7 KB each, and Linux refuses an argument over 128 KiB: past that no
#: agent starts in the project. How many servers there are in the Library has no limit (#3008).
PROJECT_SERVERS_MAX = 100
SETTINGS_MAX = 32
ARGS_MAX = 32
CHECKS_PER_SERVER = 20
VALUE_MAX = 2000
URL_MAX = 2048
TOOLS_MAX = 512

SHARED = "shared"
TRANSPORTS = ("stdio", "http")
SOURCE_KINDS = ("remote", "npm", "pypi", "go")
DELIVER = ("env", "header")
SETTING_KINDS = ("plain", "credential", "sign_in")
#: The file name a sign-in grant is stored under in its Variables secret file (#2472).
GRANT_FILE_NAME = "sign-in.json"
OUTCOMES = ("passed", "failed", "superseded")

ID_RE = re.compile(r"^[0-9a-f]{16}$")
NAME_RE = re.compile(r"^[a-z][a-z0-9_-]{1,31}$")
RESERVED_PREFIX = "battlelab_"
ENV_KEY_RE = re.compile(r"^[A-Z_][A-Z0-9_]{0,63}$")
HEADER_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,63}$")
VARIABLE_RE = variable_names.VARIABLE_NAME_RE  # #2511
_UUID_RE = re.compile(r"^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
PID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
TOOL_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")

#: Env names a server may never set: they steer the interpreter, the loader or BattleLab itself.
ENV_FORBIDDEN = frozenset({"PATH", "HOME", "LANG", "SHELL", "USER", "LOGNAME", "NODE_OPTIONS"})
ENV_FORBIDDEN_PREFIXES = ("LD_", "PYTHON", "BATTLELAB_", "AGENT_SESSIONS_", "DYLD_", "UV_")
#: Headers the relay owns.
HEADER_FORBIDDEN = frozenset(
    {
        "host",
        "content-length",
        "content-type",
        "accept",
        "connection",
        "transfer-encoding",
        "mcp-session-id",
        "mcp-protocol-version",
        "last-event-id",
    }
)

#: Test hook: admit ``http://`` to a loopback host (the fixture HTTP server). Never set in the app.
_ALLOW_LOOPBACK_HTTP = False


class RegistryError(ValueError):
    """A request the registry refuses; the message is safe to show (it never echoes a value)."""

    #: What was refused as a fixed name a page acts on (#2933: the duplicate dialog places it,
    #: the link page offers a hint), never its words; ``None`` for a refusal no page acts on.
    refusal: str | None = None
    #: The one value that page needs beside it (the secret a duplicate row names), else ``None``.
    concerns: str | None = None


_E = TypeVar("_E", bound=RegistryError)


def refused(exc: _E, refusal: str, concerns: str | None = None) -> _E:
    """``exc`` carrying ``refusal`` (and ``concerns``) for the page that acts on it."""
    exc.refusal, exc.concerns = refusal, concerns
    return exc


class NotFound(RegistryError):
    pass


class GrantStoreBusy(RegistryError):
    """A new sign-in's grant could not be written: the stores stayed busy for
    `GRANT_STORE_BUDGET_S`. Nothing was kept."""


#: How long `store_grant` keeps retrying a write the stores refused as busy. The
#: provider's code is single-use, so the operator cannot simply retry: the callback waits instead.
GRANT_STORE_BUDGET_S = 20.0


def _while_busy(write):
    """Run ``write`` again while a store answers busy (a memory render holding the secret fence,
    a terminal write holding the authorization fence). Every busy refusal wrote nothing, so a
    retry is the same write. Raises `GrantStoreBusy` once the budget is spent."""
    from . import secretfence, session_input

    deadline = time.monotonic() + GRANT_STORE_BUDGET_S
    pause = 0.1
    while True:
        try:
            return write()
        except (secretfence.SecretWriteBusy, session_input.AuthorityFenceBusy):
            if time.monotonic() + pause > deadline:
                raise GrantStoreBusy(
                    said(
                        "the stores stayed busy; nothing was kept, sign in again",
                        "errorsMcp.registry.storesBusy",
                    )
                ) from None
            time.sleep(pause)
            pause = min(pause * 2, 2.0)


class Conflict(RegistryError):
    """The record changed since the caller read it (``expected`` revision mismatch)."""


def store_path() -> Path:
    return Path(
        os.environ.get(
            "AGENT_SESSIONS_MCP_SERVERS",
            str(Path.home() / ".config" / "agent-sessions" / "mcp-servers.json"),
        )
    )


# ---- validation --------------------------------------------------------------------------------


#: The fields `_text` names, as the key of their words in each language (#2614 L2 F).
_FIELDS = {
    "the server URL": "url",
    "the credential prefix": "prefix",
    "an argument": "argument",
    "the origin": "origin",
    "the label": "label",
}
_VALUE_OF = "the value of "


def _field(what: str) -> str:
    return "value" if what.startswith(_VALUE_OF) else _FIELDS.get(what, what)


def _field_key(what: str) -> str:
    return what[len(_VALUE_OF) :] if what.startswith(_VALUE_OF) else ""


def _text(raw: object, what: str, *, cap: int = VALUE_MAX, line: bool = True) -> str:
    if not isinstance(raw, str):
        raise RegistryError(
            said(
                f"{what} is text",
                "errorsMcp.registry.fieldText",
                what=_field(what),
                key=_field_key(what),
            )
        )
    if len(raw) > cap:
        raise RegistryError(
            said(
                f"{what} is at most {cap} characters",
                "errorsMcp.registry.fieldTooLong",
                what=_field(what),
                key=_field_key(what),
                cap=cap,
            )
        )
    if "\0" in raw or (line and ("\n" in raw or "\r" in raw)):
        raise RegistryError(
            said(
                f"{what} is one line of text",
                "errorsMcp.registry.fieldOneLine",
                what=_field(what),
                key=_field_key(what),
            )
        )
    return raw


def validate_url(raw: object) -> str:
    url = _text(raw, "the server URL", cap=URL_MAX).strip()
    try:
        parts = urlsplit(url)
    except ValueError:
        raise RegistryError(
            said("the server URL is not a URL", "errorsMcp.registry.serverUrlNotUrl")
        ) from None
    loopback = parts.hostname in ("127.0.0.1", "localhost", "::1")
    if parts.scheme != "https" and not (
        _ALLOW_LOOPBACK_HTTP and parts.scheme == "http" and loopback
    ):
        raise RegistryError(
            said("the server URL must be https", "errorsMcp.registry.serverUrlHttps")
        )
    if not parts.hostname:
        raise RegistryError(
            said("the server URL has no host", "errorsMcp.registry.serverUrlNoHost")
        )
    if parts.username is not None or parts.password is not None:
        raise RegistryError(
            said(
                "put credentials in a setting, never in the URL",
                "errorsMcp.registry.credentialsInUrl",
            )
        )
    if parts.fragment:
        raise RegistryError(
            said("the server URL has no #fragment", "errorsMcp.registry.serverUrlNoFragment")
        )
    return url


def _source(raw: object, *, resolved: bool = False) -> dict:
    """A server's source. A Go module (#2427) is BUILT from a repository's code, so it is taken
    only from a link's server-held resolution (``resolved``), never typed in."""
    if not isinstance(raw, dict):
        raise RegistryError(said("source is an object", "errorsMcp.registry.sourceObject"))
    kind = raw.get("kind")
    if kind == "remote":
        unknown = set(raw) - {"kind", "url"}
        if unknown:
            raise RegistryError(
                said("unknown source field", "errorsMcp.registry.unknownSourceField")
            )
        return {"kind": "remote", "url": validate_url(raw.get("url"))}
    if kind == "go" and not resolved:
        raise RegistryError(
            said(
                "a Go module is added only from its repository link (Add MCP server → Repository "
                "link), which proves the code at its commit",
                "errorsMcp.registry.goFromLinkOnly",
            )
        )
    if kind in ("npm", "pypi", "go"):
        from . import mcp_install

        return mcp_install.validate_source(raw)
    raise RegistryError(
        said(
            f"source kind is one of {', '.join(SOURCE_KINDS)}",
            "errorsMcp.registry.sourceKindOne",
            list=str(", ".join(SOURCE_KINDS)),
        )
    )


def _transport(source: dict) -> str:
    return "http" if source["kind"] == "remote" else "stdio"


def _setting(raw: object, transport: str) -> dict:
    if not isinstance(raw, dict):
        raise RegistryError(said("a setting is an object", "errorsMcp.registry.settingObject"))
    unknown = set(raw) - {"key", "deliver", "kind", "value", "variable", "prefix"}
    if unknown:
        raise RegistryError(said("unknown setting field", "errorsMcp.registry.unknownSettingField"))
    deliver = raw.get("deliver") or ("header" if transport == "http" else "env")
    if deliver not in DELIVER:
        raise RegistryError(
            said(
                "a setting is delivered as env or header",
                "errorsMcp.registry.settingDelivery",
            )
        )
    if (deliver == "header") != (transport == "http"):
        raise RegistryError(
            said(
                "a remote server takes HTTP headers; a package server takes environment variables",
                "errorsMcp.registry.remoteHeaders",
            )
        )
    key = raw.get("key")
    if deliver == "env":
        if not isinstance(key, str) or not ENV_KEY_RE.fullmatch(key):
            raise RegistryError(
                said(
                    "an environment variable name is A-Z, 0-9 and _",
                    "errorsMcp.registry.envName",
                )
            )
        if key in ENV_FORBIDDEN or key.startswith(ENV_FORBIDDEN_PREFIXES):
            raise RegistryError(
                said(
                    f"{key} is reserved and cannot be set for a server",
                    "errorsMcp.registry.reservedKey",
                    key=str(key),
                )
            )
    else:
        if not isinstance(key, str) or not HEADER_KEY_RE.fullmatch(key):
            raise RegistryError(
                said(
                    "a header name is letters, digits and -",
                    "errorsMcp.registry.headerName",
                )
            )
        if key.lower() in HEADER_FORBIDDEN:
            raise RegistryError(
                said(
                    f"the {key} header is set by {brand.current().name}",
                    "errorsMcp.registry.headerOurs",
                    key=str(key),
                    product=str(brand.current().name),
                )
            )
    kind = raw.get("kind", "plain")
    if kind not in SETTING_KINDS:
        raise RegistryError(
            said(
                "a setting is plain, a credential or a sign-in",
                "errorsMcp.registry.settingKind",
            )
        )
    out: dict = {"key": key, "deliver": deliver, "kind": kind}
    if kind == "sign_in":
        # #2472: the Authorization header of a remote server, supplied by a sign-in. The record
        # names the Variables secret file that keeps the grant and holds nothing else about it.
        if transport != "http" or key.lower() != "authorization":
            raise RegistryError(
                said(
                    "a sign-in supplies the Authorization header of a remote server",
                    "errorsMcp.registry.signInAuthorizationOnly",
                )
            )
        if "value" in raw or "prefix" in raw:
            raise RegistryError(
                said(
                    brand.named("a sign-in names a variable; {product} fills in the header"),
                    "errorsMcp.registry.signInFillsHeader",
                    product=brand.current().name,
                )
            )
        var = raw.get("variable")
        if not isinstance(var, str) or not VARIABLE_RE.fullmatch(var):
            raise RegistryError(
                said(
                    "a sign-in names a variable (lowercase, digits, _)",
                    "errorsMcp.registry.signInVariableName",
                )
            )
        out["variable"] = var
    elif kind == "plain":
        if "variable" in raw or "prefix" in raw:
            raise RegistryError(
                said("a plain setting holds its value", "errorsMcp.registry.plainHoldsValue")
            )
        out["value"] = _text(raw.get("value", ""), f"the value of {key}")
    else:
        if "value" in raw:
            # A credential's value is never part of a server record: it lives in Variables.
            raise RegistryError(
                said(
                    "a credential names a variable; its value is stored in Variables",
                    "errorsMcp.registry.credentialNoValue",
                )
            )
        var = raw.get("variable")
        if not isinstance(var, str) or not VARIABLE_RE.fullmatch(var):
            raise RegistryError(
                said(
                    "a credential names a variable (lowercase, digits, _)",
                    "errorsMcp.registry.credentialVariableName",
                )
            )
        out["variable"] = var
        prefix = raw.get("prefix", "")
        out["prefix"] = _text(prefix, "the credential prefix", cap=32)
    return out


def _settings(raw: object, transport: str) -> list[dict]:
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > SETTINGS_MAX:
        raise RegistryError(
            said(
                f"settings is a list of at most {SETTINGS_MAX}",
                "errorsMcp.registry.settingsTooMany",
                settingsMax=SETTINGS_MAX,
            )
        )
    out = [_setting(s, transport) for s in raw]
    keys = [s["key"].lower() if s["deliver"] == "header" else s["key"] for s in out]
    if len(set(keys)) != len(keys):
        raise RegistryError(
            said("each setting key appears once", "errorsMcp.registry.settingKeyTwice")
        )
    names = [s["variable"] for s in out if s["kind"] != "plain"]
    if any(s["kind"] == "sign_in" and names.count(s["variable"]) > 1 for s in out):
        raise RegistryError(
            said(
                "a sign-in's variable holds the sign-in and nothing else",
                "errorsMcp.registry.signInVariableOnly",
            )
        )
    return out


def sign_in_setting(rec: dict) -> dict | None:
    """The server's sign-in setting, or None (at most one: the Authorization key appears once)."""
    return next((s for s in rec["settings"] if s["kind"] == "sign_in"), None)


def _check_grant_variable(settings: list[dict], servers: list[dict], own_id: str | None) -> None:
    """A grant belongs to ONE server: no other server may name its variable, as a sign-in or as a
    credential. Two servers on one grant would share a sign-in that Duplicate promises is its
    own, and a sign-out of one would sign the other out."""
    mine = {s["variable"] for s in settings if s["kind"] == "sign_in"}
    named = {s["variable"] for s in settings if s["kind"] == "credential"}
    for other in servers:
        if other["id"] == own_id:
            continue
        for s in other["settings"]:
            if s["kind"] == "plain":
                continue
            if s["variable"] in mine or (s["kind"] == "sign_in" and s["variable"] in named):
                raise RegistryError(
                    said(
                        f"{s['variable']} holds the sign-in of {other['name']}; choose another "
                        "variable",
                        "errorsMcp.registry.holdsOtherSignIn",
                        variable=str(s["variable"]),
                        name=str(other["name"]),
                    )
                )


def _args(raw: object, transport: str) -> list[str]:
    if raw is None:
        return []
    if transport != "stdio" and raw:
        raise RegistryError(
            said(
                "a remote server takes no arguments",
                "errorsMcp.registry.remoteNoArguments",
            )
        )
    if not isinstance(raw, list) or len(raw) > ARGS_MAX:
        raise RegistryError(
            said(
                f"args is a list of at most {ARGS_MAX}",
                "errorsMcp.registry.argsTooMany",
                argsMax=ARGS_MAX,
            )
        )
    return [_text(a, "an argument", cap=256) for a in raw]


def _probe(raw: object) -> dict | None:
    if raw is None:
        return None
    if not isinstance(raw, dict) or set(raw) - {"tool", "arguments", "confirmed_write"}:
        raise RegistryError(said("probe is {tool, arguments}", "errorsMcp.registry.probeShape"))
    tool = raw.get("tool")
    if not isinstance(tool, str) or not TOOL_NAME_RE.fullmatch(tool):
        raise RegistryError(said("probe names a tool", "errorsMcp.registry.probeNamesTool"))
    arguments = raw.get("arguments") or {}
    if not isinstance(arguments, dict) or len(json.dumps(arguments)) > 2000:
        raise RegistryError(
            said(
                "probe arguments are an object of at most 2000 characters",
                "errorsMcp.registry.probeArguments",
            )
        )
    return {
        "tool": tool,
        "arguments": arguments,
        "confirmed_write": raw.get("confirmed_write") is True,
    }


def _projects(raw: object) -> str | list[str]:
    if raw == "all":
        return "all"
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > 512:
        raise RegistryError(
            said(
                'projects is "all" or a list of project ids',
                "errorsMcp.registry.projectsShape",
            )
        )
    out = []
    for p in raw:
        if not isinstance(p, str) or not PID_RE.fullmatch(p):
            raise RegistryError(
                said(
                    "a project id is letters, digits, - and _",
                    "errorsMcp.registry.projectId",
                )
            )
        if p not in out:
            out.append(p)
    return out


def _project_settings(raw: object, settings: list[dict]) -> dict[str, dict[str, str]]:
    if raw is None:
        return {}
    if not isinstance(raw, dict) or len(raw) > 512:
        raise RegistryError(
            said(
                "project_settings maps a project id to its plain values",
                "errorsMcp.registry.projectSettingsShape",
            )
        )
    plain = {s["key"] for s in settings if s["kind"] == "plain"}
    out: dict[str, dict[str, str]] = {}
    for pid, values in raw.items():
        if not isinstance(pid, str) or not PID_RE.fullmatch(pid):
            raise RegistryError(
                said(
                    "a project id is letters, digits, - and _",
                    "errorsMcp.registry.projectId",
                )
            )
        if not isinstance(values, dict):
            raise RegistryError(
                said(
                    "a project's settings are an object", "errorsMcp.registry.projectSettingsObject"
                )
            )
        row = {}
        for key, value in values.items():
            if key not in plain:
                raise RegistryError(
                    said(
                        "a project overrides only the server's plain settings",
                        "errorsMcp.registry.projectOverridesPlainOnly",
                    )
                )
            row[key] = _text(value, f"the value of {key}")
        if row:
            out[pid] = row
    return out


def _check_name(name: object, servers: list[dict], own_id: str | None) -> str:
    if not isinstance(name, str) or not NAME_RE.fullmatch(name):
        raise refused(
            RegistryError(
                said(
                    "a name is lowercase letters, digits, - and _ (2–32, letter first)",
                    "errorsMcp.registry.nameShape",
                )
            ),
            "name_invalid",
        )
    if name.startswith(RESERVED_PREFIX):
        raise refused(
            RegistryError(
                said(
                    f"names starting with {RESERVED_PREFIX} are {brand.current().name}'s own",
                    "errorsMcp.registry.nameReserved",
                    prefix=RESERVED_PREFIX,
                    product=brand.current().name,
                )
            ),
            "name_reserved",
        )
    if any(s["name"] == name and s["id"] != own_id for s in servers):
        raise refused(
            RegistryError(
                said(f"a server named {name} exists", "errorsMcp.registry.nameTaken", name=name)
            ),
            "name_taken",
        )
    return name


# ---- the store ---------------------------------------------------------------------------------


def _empty() -> dict:
    return {"version": STORE_VERSION, "servers": [], "checks": []}


def _shared() -> dict:
    """``{doc, checks}``: the document every reader gets, never changed, and its checks by server,
    oldest first. Strict: a damaged or newer store raises `RegistryError`."""
    path = store_path()
    try:
        return parsed_file.load("mcp servers", path, _parse, shared=True)
    except FileNotFoundError:
        return {"doc": _empty(), "checks": {}}
    except UnicodeDecodeError:
        raise RegistryError(
            said("the MCP server store is damaged", "errorsMcp.registry.storeDamaged")
        ) from None


def _parse(raw: str) -> dict:
    try:
        doc = json.loads(raw)
    except ValueError:
        raise RegistryError(
            said("the MCP server store is damaged", "errorsMcp.registry.storeDamaged")
        ) from None
    if not isinstance(doc, dict) or doc.get("version") != STORE_VERSION:
        raise RegistryError(
            said(
                brand.named("the MCP server store is damaged or from a newer {product}"),
                "errorsMcp.registry.storeNewer",
                product=brand.current().name,
            )
        )
    if not isinstance(doc.get("servers"), list) or not isinstance(doc.get("checks"), list):
        raise RegistryError(
            said("the MCP server store is damaged", "errorsMcp.registry.storeDamaged")
        )
    checks: dict[str, list[dict]] = {}
    for c in doc["checks"]:
        checks.setdefault(c["server"], []).append(c)
    return {"doc": doc, "checks": checks}


def read() -> dict:
    """The whole document as the caller's own copy, for whoever changes it."""
    return parsed_file.copied(_shared()["doc"])


@dataclass(frozen=True)
class Reading:
    """One read of the stores for many questions (a list asks per server and project). Shared:
    read it, never change it."""

    servers: list[dict]
    checks: dict[str, list[dict]]
    records: Records


def reading() -> Reading:
    kept = _shared()
    return Reading(kept["doc"]["servers"], kept["checks"], _variables_records())


@contextlib.contextmanager
def fence() -> Iterator[None]:
    """This store's lock. Callers that also need the broker's ``access_fence`` take it FIRST."""
    with json_write_lock(store_path()):
        yield


def _write(doc: dict) -> None:
    atomic_write_json(store_path(), doc)


def _find(doc: dict, sid: str) -> dict:
    for s in doc["servers"]:
        if s["id"] == sid:
            return s
    raise NotFound(said("no such MCP server", "errorsMcp.registry.noSuchServer"))


def get(sid: str) -> dict:
    if not isinstance(sid, str) or not ID_RE.fullmatch(sid):
        raise NotFound(said("no such MCP server", "errorsMcp.registry.noSuchServer"))
    return parsed_file.copied(_find(_shared()["doc"], sid))


def list_servers() -> list[dict]:
    return parsed_file.copied(_shared()["doc"]["servers"])


def _bump(previous: float) -> float:
    now = time.time()
    return now if now > previous else previous + 1e-6


def _origin(raw: dict) -> dict:
    """A resolution's display-only provenance (#2353): the repository link and its commit. Set by
    the SERVER from a resolution (`mcp_jobs.resolution`), never from a client field."""
    url, commit = raw.get("url"), raw.get("commit")
    if (
        not isinstance(url, str)
        or not isinstance(commit, str)
        or not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", commit)
    ):
        raise RegistryError(
            said(
                "a resolution's origin is malformed", "errorsMcp.registry.resolutionOriginMalformed"
            )
        )
    return {"url": _text(url, "the origin", cap=URL_MAX), "commit": commit}


def create(payload: object, *, resolution: dict | None = None) -> dict:
    """Register a server. With ``resolution`` (a link's server-held ``{id, source, origin}``,
    #2353) the record takes that source, that origin and the id its review was staged under, in
    the same write; a ``source`` in the payload that differs from it is refused (Conflict)."""
    if not isinstance(payload, dict):
        raise RegistryError(said("a server is an object", "errorsMcp.registry.serverObject"))
    unknown = set(payload) - {
        "name",
        "label",
        "source",
        "args",
        "settings",
        "project_settings",
        "projects",
        "probe",
    }
    if unknown:
        raise RegistryError(said("unknown server field", "errorsMcp.registry.unknownServerField"))
    origin = None
    if resolution is not None:
        if resolution.get("update_of"):
            raise Conflict(
                said(
                    "that resolution updates an existing server; it registers nothing new",
                    "errorsMcp.registry.resolutionIsUpdate",
                )
            )
        bound = _source(resolution["source"], resolved=True)
        if "source" in payload and _source(payload["source"], resolved=True) != bound:
            raise Conflict(
                said(
                    "the source differs from the package the link resolved to; resolve the link "
                    "again",
                    "errorsMcp.registry.sourceDiffersPackageLink",
                )
            )
        source, origin = bound, _origin(resolution["origin"])
        if not ID_RE.fullmatch(str(resolution.get("id") or "")):
            raise RegistryError(
                said(
                    "a resolution's server id is malformed",
                    "errorsMcp.registry.resolutionIdMalformed",
                )
            )
    else:
        source = _source(payload.get("source"))
    transport = _transport(source)
    settings = _settings(payload.get("settings"), transport)
    with fence():
        doc = read()
        sid = secrets.token_hex(8) if resolution is None else resolution["id"]
        if any(s["id"] == sid for s in doc["servers"]):
            raise Conflict(
                said(
                    "a server was already registered from this resolution; resolve again",
                    "errorsMcp.registry.alreadyRegistered",
                )
            )
        now = time.time()
        _check_grant_variable(settings, doc["servers"], None)
        _check_grant_holder(settings, {"source": source})
        rec = {
            "id": sid,
            "name": _check_name(payload.get("name"), doc["servers"], None),
            "label": _text(payload.get("label", ""), "the label", cap=80),
            "source": source,
            "transport": transport,
            "args": _args(payload.get("args"), transport),
            "settings": settings,
            "project_settings": _project_settings(payload.get("project_settings"), settings),
            "projects": _projects(payload.get("projects")),
            "probe": _probe(payload.get("probe")),
            "enabled": True,
            "rev": 1,
            "installed": None,
            "created_at": now,
            "updated_at": now,
        }
        if origin is not None:
            rec["origin"] = origin
        doc["servers"].append(rec)
        _check_room(doc["servers"], rec)
        _write(doc)
    return rec


def duplicate(sid: str, payload: object, expected: float) -> dict:
    """A copy of server ``sid`` under a new name (#2430): two logins for one service in one
    project. Copied SERVER-SIDE from the stored record: source and origin (any kind, a Go module
    included), the install (shared: install directories are frozen and never removed while named),
    args, settings and probe. NOT copied: enabled projects, per-project overrides, checks. Each
    credential's variable may be remapped (``variables``, keyed by the original's variable name)
    to another existing Variables SECRET. Metadata only: nothing is resolved, downloaded or built.
    The copy needs its own passing check (its own server id, its own credentials)."""
    from . import template_vars as store

    if not isinstance(payload, dict):
        raise RegistryError(said("a duplicate is an object", "errorsMcp.registry.duplicateObject"))
    if set(payload) - {"name", "label", "variables", "request_id"}:
        raise RegistryError(
            said("unknown duplicate field", "errorsMcp.registry.unknownDuplicateField")
        )
    request = payload.get("request_id")
    if request is not None and (not isinstance(request, str) or not _UUID_RE.fullmatch(request)):
        raise RegistryError(said("request_id must be a UUID", "errorsMcp.registry.requestIdUuid"))
    variables = payload.get("variables") or {}
    if not isinstance(variables, dict) or not all(
        isinstance(k, str) and isinstance(v, str) for k, v in variables.items()
    ):
        raise RegistryError(
            said(
                "variables maps a credential's variable to another variable's name",
                "errorsMcp.registry.variablesMapsCredential",
            )
        )
    secrets_by_name = {r["name"]: r for r in _variables_records() if store._is_global(r)}
    with fence():
        doc = read()
        rec = _find(doc, sid)
        if request is not None:
            # A retry after a lost response (Hermes on #2430): the copy this request already made
            # is the answer, never a second copy and never a name clash mistaken for success.
            for s in doc["servers"]:
                if s.get("duplicate_request") == request:
                    if s.get("duplicated_from") != sid:
                        raise Conflict(
                            said(
                                "that request_id made a copy of another server",
                                "errorsMcp.registry.requestIdMadeCopy",
                            )
                        )
                    return s
        if rec["updated_at"] != expected:
            raise refused(
                Conflict(
                    said(
                        "the server changed since you loaded it", "errorsMcp.registry.serverChanged"
                    )
                ),
                "server_changed",
            )
        named = {s["variable"] for s in rec["settings"] if s["kind"] == "credential"}
        grant_var = next((s["variable"] for s in rec["settings"] if s["kind"] == "sign_in"), None)
        foreign = sorted(set(variables) - named - ({grant_var} if grant_var else set()))
        if foreign:
            raise RegistryError(
                said(
                    f"this server names no credential variable {foreign[0]}",
                    "errorsMcp.registry.noSuchCredential",
                    variable=str(foreign[0]),
                )
            )
        new_grant_var = None
        if grant_var is not None:
            # #2472: a copy never shares or copies a sign-in. It names a NEW grant variable and
            # starts signed out; nothing of the original's grant is read here.
            new_grant_var = variables.get(grant_var) or _grant_variable_for(
                str(payload.get("name") or "")
            )
            if not VARIABLE_RE.fullmatch(new_grant_var):
                raise RegistryError(
                    said(
                        f"{new_grant_var!r} is not a variable name",
                        "errorsMcp.registry.notVariableName",
                        name=repr(new_grant_var),
                    )
                )
            if new_grant_var == grant_var:
                raise RegistryError(
                    said(
                        "a copy gets its own sign-in; choose another variable for it",
                        "errorsMcp.registry.copyOwnSignIn",
                    )
                )
            held = secrets_by_name.get(new_grant_var)
            if held is not None and (held["kind"] != "secret_file" or not held.get("unset")):
                raise RegistryError(
                    said(
                        f"{new_grant_var} in Variables is already in use",
                        "errorsMcp.registry.variablesAlreadyUse",
                        name=str(new_grant_var),
                    )
                )
        for original, target in variables.items():
            if original == grant_var:
                continue
            if not VARIABLE_RE.fullmatch(target):
                raise RegistryError(
                    said(
                        f"{target!r} is not a variable name",
                        "errorsMcp.registry.notVariableName",
                        name=repr(target),
                    )
                )
            held = secrets_by_name.get(target)
            if held is None:
                raise refused(
                    RegistryError(
                        said(
                            f"no secret named {target} in Variables",
                            "errorsMcp.registry.secretUnknown",
                            name=target,
                        )
                    ),
                    "secret_unknown",
                    target,
                )
            if held["kind"] != "secret":
                raise refused(
                    RegistryError(
                        said(
                            f"{target} in Variables is not a secret",
                            "errorsMcp.registry.secretNotSecret",
                            name=target,
                        )
                    ),
                    "secret_not_secret",
                    target,
                )
        settings = [
            {**s, "variable": variables.get(s["variable"], s["variable"])}
            if s["kind"] == "credential"
            else {**s, "variable": new_grant_var}
            if s["kind"] == "sign_in"
            else dict(s)
            for s in rec["settings"]
        ]
        _check_grant_variable(_settings(settings, rec["transport"]), doc["servers"], None)
        now = time.time()
        copy = {
            "id": secrets.token_hex(8),
            "name": _check_name(payload.get("name"), doc["servers"], None),
            "label": _text(payload.get("label", ""), "the label", cap=80),
            "source": dict(rec["source"]),
            "transport": rec["transport"],
            "args": list(rec["args"]),
            "settings": _settings(settings, rec["transport"]),
            "project_settings": {},
            "projects": [],
            "probe": rec.get("probe"),
            "enabled": True,
            "rev": 1,
            "installed": dict(rec["installed"]) if rec.get("installed") else None,
            "created_at": now,
            "updated_at": now,
        }
        if rec.get("origin"):
            copy["origin"] = dict(rec["origin"])
        copy["duplicated_from"] = sid
        if request is not None:
            copy["duplicate_request"] = request
        doc["servers"].append(copy)
        _write(doc)
    return copy


def _global_named(name: str) -> dict | None:
    from . import template_vars as store

    return next(
        (r for r in _variables_records() if store._is_global(r) and r["name"] == name), None
    )


def grant_basis(rec: dict) -> tuple:
    """What a sign-in that starts NOW must find unchanged at its end:
    ``(sign-out generation, holder record id or None, holder revision or None)``.

    The generation is the server's own count of sign-outs (`sign_out` bumps it every time, also
    when there was nothing stored to clear), so a sign-out is seen by a callback already past
    `mcp_oauth.take` even if the holder looked the same before and after: absent, or empty."""
    setting = sign_in_setting(rec)
    holder = _global_named(setting["variable"]) if setting else None
    gen = int(rec.get("sign_out_gen", 0))
    return (gen, holder["id"], holder["updated_at"]) if holder is not None else (gen, None, None)


def _grant_holder_usable(holder: dict | None, rec: dict) -> str | None:
    """Why the Variables record ``holder`` may NOT keep ``rec``'s grant, in words, or None. A
    sign-in writes only into a record that is its own: none yet (it is created), an unset secret
    file, or one already holding THIS server's grant. Never an unrelated secret (its content would
    be destroyed) and never one agents may read (the grant would reach them)."""
    from . import mcp_oauth
    from . import template_vars as store

    if holder is None:
        return None
    name = holder["name"]
    if holder["kind"] != "secret_file":
        return said(
            f"{name} in Variables is not a secret file; choose another name for the sign-in",
            "errorsMcp.registry.holderNotSecretFile",
            name=name,
        )
    if holder.get("agent_access"):
        return said(
            f"{name} in Variables is readable by agents; turn its agent access off first",
            "errorsMcp.registry.holderAgentReadable",
            name=name,
        )
    if "file" not in holder:
        return None
    try:
        grant = mcp_oauth.parse_grant(store.file_bytes(holder))
    except Exception:  # noqa: BLE001 - unreadable is not provably ours
        grant = None
    if grant is None or grant["resource"] != rec["source"].get("url"):
        return said(
            f"{name} in Variables is already in use; choose another name for the sign-in",
            "errorsMcp.registry.holderInUse",
            name=name,
        )
    return None


def _check_grant_holder(settings: list[dict], rec: dict) -> None:
    """At create and update: a sign-in may not name a Variables record that is not its own (the
    pages cannot see secret files, so this is where the name is refused)."""
    setting = next((s for s in settings if s["kind"] == "sign_in"), None)
    if setting is None:
        return
    words = _grant_holder_usable(_global_named(setting["variable"]), rec)
    if words:
        raise RegistryError(words)


def store_grant(sid: str, rev: int, grant: dict, basis: tuple) -> None:
    """Keep a new sign-in's grant for server ``sid`` (#2472) in the Variables secret file its
    setting names (created on first use).

    **It writes only over what it started from.** ``basis`` is `grant_basis` as read when the
    sign-in STARTED: the server's sign-out generation and the holder's identity and revision. If
    there was no record then, one is created now (and a record that appeared meanwhile refuses
    this write); if there was one, the write carries its revision (`variables.put_file(...,
    expected)`). So a callback that arrives after a newer sign-in stores nothing. A sign-out in
    between is caught by its generation, whatever the holder looked like, and the generation is
    read again AFTER the write: the registry and Variables are two stores, so a sign-out (or a
    change of the server, ``rev``) that lands during the write takes the grant out again.
    Refused as well when the grant is for another address."""
    from . import mcp_oauth, variables, vault_files
    from . import template_vars as store

    changed = Conflict(
        said(
            "the server or its sign-in changed while you were signing in; sign in again",
            "errorsMcp.registry.signInChanged",
        )
    )
    rec = get(sid)
    setting = sign_in_setting(rec)
    if setting is None or rec["rev"] != rev or grant["resource"] != rec["source"].get("url"):
        raise changed
    data = mcp_oauth.dump_grant(grant)
    if len(data) > vault_files.MAX_BYTES:
        raise RegistryError(
            said(
                brand.named("this sign-in is too large for {product} to keep"),
                "errorsMcp.registry.grantTooLarge",
                product=brand.current().name,
            )
        )
    name = setting["variable"]
    holder = _global_named(name)
    if len(basis) != 3 or grant_basis(rec) != tuple(basis):
        raise changed
    words = _grant_holder_usable(holder, rec)
    if words:
        raise RegistryError(words)
    old = _grant_of(holder, rec)
    try:
        if holder is None:
            # Create-if-absent: the store refuses a name that appeared since the read above.
            made = _while_busy(lambda: variables.create({"name": name, "kind": "secret_file"}))
            vid, expected = made["id"], made["updated_at"]
        else:
            vid, expected = holder["id"], holder["updated_at"]
        _while_busy(lambda: variables.put_file(vid, data, GRANT_FILE_NAME, expected))
    except store.VariableConflict:
        raise changed from None
    except (store.VariableError, variables.LibraryNotFound) as e:
        raise RegistryError(error_text.of(e)) from None
    if old is not None and old["grant_id"] != grant["grant_id"]:
        mcp_oauth.purge(old["grant_id"])
    # The registry and Variables are two stores: if the server moved while the grant was being
    # written, the grant is taken out again rather than left for a server it was not issued for.
    now = get(sid)
    if (
        now["rev"] != rev
        or sign_in_setting(now) != setting
        or int(now.get("sign_out_gen", 0)) != basis[0]
    ):
        with contextlib.suppress(Exception):
            # Only THIS grant: a newer sign-in may already have written over it.
            fresh = _global_named(name)
            mine = _grant_of(fresh, now) if fresh is not None else None
            if mine is not None and mine["grant_id"] == grant["grant_id"]:
                variables.update(fresh["id"], {"clear_value": True}, fresh["updated_at"])
        mcp_oauth.purge(grant["grant_id"])
        raise changed


def sign_out(sid: str) -> dict:
    """End server ``sid``'s sign-in: the grant is cleared HERE first (delivery stops with it), its
    cached token forgotten, and only then revoked at the provider, best effort. Returns
    ``{"signed_out": True, "revoked": <whether the provider confirmed>}``."""
    from . import mcp_oauth, variables
    from . import template_vars as store

    rec = get(sid)
    setting = sign_in_setting(rec)
    if setting is None:
        raise RegistryError(said("this server has no sign-in", "errorsMcp.registry.noSignIn"))
    # FIRST, and every time: the tombstone. A callback that already took its pending state is no
    # longer cancellable, and with no grant stored there is nothing else for it to collide with.
    with fence():
        doc = read()
        live = _find(doc, sid)
        live["sign_out_gen"] = int(live.get("sign_out_gen", 0)) + 1
        _write(doc)
    mcp_oauth.cancel_pending(sid)  # a sign-in still on its way to the provider ends here too
    holder = _global_named(setting["variable"])
    if holder is None or holder["kind"] != "secret_file" or "file" not in holder:
        return {"signed_out": True, "revoked": False}
    try:
        grant = mcp_oauth.parse_grant(store.file_bytes(holder))
    except Exception:  # noqa: BLE001 - an unreadable grant is still cleared
        grant = None
    try:
        variables.update(holder["id"], {"clear_value": True}, holder["updated_at"])
    except store.VariableConflict:
        raise Conflict(
            said(
                "the sign-in changed in Variables meanwhile; try again",
                "errorsMcp.registry.signInChangedMeanwhile",
            )
        ) from None
    except (store.VariableError, variables.LibraryNotFound) as e:
        raise RegistryError(error_text.of(e)) from None
    revoked = False
    if grant is not None:
        mcp_oauth.purge(grant["grant_id"])
        revoked = mcp_oauth.revoke(grant)
    return {"signed_out": True, "revoked": revoked}


def sign_in_state(rec: dict, records: list[dict] | None = None) -> dict | None:
    """What the pages show about a server's sign-in, or None when it has none: the variable's
    name, whether a grant is held, since when and at which host, and whether the provider refused
    its last renewal (this process's memory). Never a token."""
    from . import mcp_oauth

    setting = sign_in_setting(rec)
    if setting is None:
        return None
    if records is None:
        records = _variables_records()
    holder, _src = _holder(records, setting["variable"], SHARED, "secret_file")
    grant = _grant_of(holder, rec)
    out: dict = {"variable": setting["variable"], "signed_in": grant is not None}
    if grant is not None:
        refused = mcp_oauth.refused_at(grant["grant_id"])
        out["signed_in_at"] = grant["signed_in_at"]
        out["issuer_host"] = urlsplit(grant["issuer"]).hostname or ""
        out["needs_sign_in"] = refused is not None
        if refused is not None:
            out["refused_at"] = refused
    return out


def _grant_variable_for(name: str) -> str:
    """The suggested Variables name for server ``name``'s sign-in: ``<name>_sign_in``, cut to
    what a variable name may be."""
    stem = re.sub(r"[^a-z0-9_]", "_", name.lower()).strip("_") or "mcp"
    if not stem[0].isalpha():
        stem = "m" + stem
    return stem[: 32 - len("_sign_in")] + "_sign_in"


#: Fields whose change alters what a launch receives: they move ``rev`` (and so stale every check).
_DELIVERY_FIELDS = ("source", "args", "settings", "probe")


def update(sid: str, payload: object, expected: float, *, resolution: dict | None = None) -> dict:
    """Change a server. With ``resolution`` (Update from source, #2427: the server-held ``{id,
    source, origin, update_of}`` of re-reading this server's own link) the source and origin are
    replaced together; the install then follows the new source (a new install, a new check)."""
    if not isinstance(payload, dict):
        raise RegistryError(said("an update is an object", "errorsMcp.registry.updateObject"))
    if resolution is not None and "source" in payload:
        raise RegistryError(
            said(
                "an update from source takes its source from the link, not from a field",
                "errorsMcp.registry.updateFromLink",
            )
        )
    unknown = set(payload) - {
        "name",
        "label",
        "source",
        "args",
        "settings",
        "project_settings",
        "projects",
        "probe",
        "enabled",
    }
    if unknown:
        raise RegistryError(
            said("unknown or read-only server field", "errorsMcp.registry.unknownOrReadOnlyField")
        )
    from . import secrets_broker

    # The broker's fence FIRST, then this store's: the enable gate and every rev change are
    # decided in the same order delivery and settlement use.
    with secrets_broker.access_fence(), fence():
        doc = read()
        rec = _find(doc, sid)
        if rec["updated_at"] != expected:
            raise Conflict(
                said("the server changed since you loaded it", "errorsMcp.registry.serverChanged")
            )
        new = dict(rec)
        if resolution is not None:
            if resolution.get("update_of") != sid or resolution.get("id") != sid:
                raise Conflict(
                    said(
                        "that resolution is not this server's update; read its link again",
                        "errorsMcp.registry.notThisUpdate",
                    )
                )
            previous = resolution.get("previous") or {}
            if (rec["source"], rec.get("origin")) != (
                previous.get("source"),
                previous.get("origin"),
            ):
                raise Conflict(
                    said(
                        "the server changed since its link was read; update it again",
                        "errorsMcp.registry.serverChangedSinceLink",
                    )
                )
            if not rec.get("origin"):
                raise RegistryError(
                    said(
                        "this server was not added from a repository link",
                        "errorsMcp.registry.notFromLink",
                    )
                )
            source = _source(resolution["source"], resolved=True)
            if _transport(source) != rec["transport"]:
                raise RegistryError(
                    said(
                        "a server keeps its kind: a package stays a package",
                        "errorsMcp.registry.serverKeepsKindPackage",
                    )
                )
            new["source"], new["origin"] = source, _origin(resolution["origin"])
        if "name" in payload:
            new["name"] = _check_name(payload["name"], doc["servers"], sid)
        if "label" in payload:
            new["label"] = _text(payload["label"], "the label", cap=80)
        if "source" in payload:
            # A Go module's source is never typed in (#2427): resending its own source unchanged
            # is not a change; a new version is a new repository-link resolution.
            same = payload["source"] == rec["source"]
            source = _source(payload["source"], resolved=same and rec["source"]["kind"] == "go")
            if _transport(source) != rec["transport"]:
                raise RegistryError(
                    said(
                        "a server keeps its kind: remote stays remote, a package stays a package",
                        "errorsMcp.registry.serverKeepsKindRemote",
                    )
                )
            new["source"] = source
            if source != rec["source"]:
                # Provenance belongs to the source it was resolved for (#2353): it comes back only
                # through a new resolution, never by keeping a link beside another package.
                new.pop("origin", None)
        if "args" in payload:
            new["args"] = _args(payload["args"], rec["transport"])
        if "settings" in payload:
            new["settings"] = _settings(payload["settings"], rec["transport"])
            _check_grant_variable(new["settings"], doc["servers"], sid)
            if sign_in_setting(new) != sign_in_setting(rec):
                _check_grant_holder(new["settings"], new)
        if "project_settings" in payload or "settings" in payload:
            new["project_settings"] = _project_settings(
                payload.get("project_settings", rec["project_settings"]), new["settings"]
            )
        if "probe" in payload:
            new["probe"] = _probe(payload["probe"])
        if "enabled" in payload:
            if not isinstance(payload["enabled"], bool):
                raise RegistryError(
                    said("enabled is true or false", "errorsMcp.registry.enabledBool")
                )
            new["enabled"] = payload["enabled"]
        if "projects" in payload:
            new["projects"] = _projects(payload["projects"])
            _enable_gate(new, new["projects"], rec)
        if any(new[f] != rec[f] for f in _DELIVERY_FIELDS):
            new["rev"] = rec["rev"] + 1
        new["updated_at"] = _bump(rec["updated_at"])
        doc["servers"] = [new if s["id"] == sid else s for s in doc["servers"]]
        if (new["enabled"], new["projects"]) != (rec["enabled"], rec["projects"]):
            _check_room(doc["servers"], new)
        _write(doc)
    return new


def delete(sid: str, expected: float) -> None:
    with fence():
        doc = read()
        rec = _find(doc, sid)
        if rec["updated_at"] != expected:
            raise Conflict(
                said("the server changed since you loaded it", "errorsMcp.registry.serverChanged")
            )
        doc["servers"] = [s for s in doc["servers"] if s["id"] != sid]
        doc["checks"] = [c for c in doc["checks"] if c["server"] != sid]
        _write(doc)


def set_installed(sid: str, installed: dict) -> dict:
    """Record a completed install (P1b). It belongs to a SOURCE, not a revision: editing a
    setting keeps the install; a changed source makes it not installed (`mcp_install.command`)."""
    from . import secrets_broker

    with secrets_broker.access_fence(), fence():
        doc = read()
        rec = _find(doc, sid)
        if rec["source"] != installed.get("source"):
            raise Conflict(
                said(
                    "the server's source changed while it was being installed",
                    "errorsMcp.registry.serverSourceChanged",
                )
            )
        rec["installed"] = installed
        rec["updated_at"] = _bump(rec["updated_at"])
        _write(doc)
    return rec


# ---- resolution --------------------------------------------------------------------------------


@dataclass(frozen=True)
class Resolved:
    """What one scope resolves a server to NOW. ``values`` hold credential VALUES only when asked
    for (`resolve(..., with_values=True)`, the broker's delivery and the check); ``missing`` names
    the credential variables that resolve to nothing; ``digest`` identifies the resolved set
    (revision, source, plain values, each credential's record id + value revision) — never a
    value."""

    digest: str
    missing: tuple[str, ...]
    env: Mapping[str, str]
    headers: Mapping[str, str]
    sources: Mapping[str, str]  # variable → "own" | "shared" | "delivered" | "missing"
    #: The raw credential values (``with_values`` only) — for withholding server output.
    secret_values: tuple[str, ...] = ()
    #: When a signed-in server's access token ends (``with_values`` only), else None (#2472),
    #: and when the relay should ask for the next one (its end minus a margin from its lifetime).
    expires_at: float | None = None
    renew_at: float | None = None
    #: What `mint` needs to renew that token (``with_values`` only): built here, raised by the
    #: broker when the launcher asks again for a token it already holds.
    renewal: TokenNeeded | None = None


class TokenNeeded(Exception):
    """A signed-in server resolved, but no current access token is held for its grant (#2472).

    Raised by `resolve(..., with_values=True)` and never caught under a fence: the caller leaves
    every fence, calls `mint`, and resolves again. Carries the grant as it was read, the Variables
    record that holds it and that record's revision, which the renewal's write must still find."""

    def __init__(self, grant: dict, vid: str, expected: float) -> None:
        super().__init__("an access token is needed")
        self.grant = grant
        self.vid = vid
        self.expected = expected


class SignInRefused(RegistryError):
    """A sign-in that cannot supply a token. ``code`` is the broker's refusal code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _grant_of(holder: dict | None, rec: dict) -> dict | None:
    """The grant document a sign-in's holder keeps, for THIS server's URL — else None (the
    setting then counts as missing: never a token for another address)."""
    from . import mcp_oauth
    from . import template_vars as store

    if holder is None or "file" not in holder:
        return None
    if holder.get("agent_access"):
        # A grant an agent could read through the secret's own agent-access switch is not a grant
        # BattleLab delivers: the sign-in counts as missing until that switch is off again.
        return None
    try:
        grant = mcp_oauth.parse_grant(store.file_bytes(holder))
    except Exception:  # noqa: BLE001 - an unreadable vault decides nothing
        return None
    # Exact comparison on purpose: `validate_url` normalised the registered URL and the grant
    # copied it verbatim at sign-in (discovery's trailing-slash tolerance is for the PROVIDER's
    # document, not for this record).
    if grant is None or grant["resource"] != rec["source"].get("url"):
        return None
    return grant


def mint(need: TokenNeeded) -> None:
    """Get an access token for ``need``'s grant into the cache. Call with NO fence held: this
    talks to the provider (single-flight per grant, capped; `mcp_oauth.renew`). A rotated refresh
    token is written with the revision the grant was read at, so a renewal that lost to a
    sign-out or a newer sign-in writes nothing."""
    from . import mcp_oauth

    try:
        mcp_oauth.renew(need.grant, lambda new: _commit_grant(need, new))
    except mcp_oauth.NeedsSignIn as e:
        raise SignInRefused("sign_in_required", error_text.of(e)) from None
    except mcp_oauth.Refused as e:
        raise SignInRefused("sign_in_unavailable", error_text.of(e)) from None


def _commit_grant(need: TokenNeeded, new: dict) -> bool:
    from . import mcp_oauth, variables
    from . import template_vars as store

    if new["refresh_token"] == need.grant["refresh_token"]:
        # Nothing to write: only confirm the grant is still the one that was read.
        try:
            now = next(
                (
                    r
                    for r in _variables_records()
                    if r.get("id") == need.vid and store._is_global(r)
                ),
                None,
            )
        except RegistryError:
            return False
        return now is not None and now["updated_at"] == need.expected
    data = mcp_oauth.dump_grant(new)
    try:
        variables.put_file(need.vid, data, GRANT_FILE_NAME, need.expected)
    except Exception:  # noqa: BLE001 - conflict, gone, refused or unwritable: nothing was stored
        return False
    return True


class Records(list):
    """The variables store's records, with the two lookups `_holder` makes per setting."""

    @functools.cached_property
    def shared(self) -> dict[str, dict]:
        from . import template_vars as store

        return {r["name"]: r for r in self if store._is_global(r)}

    @functools.cached_property
    def own(self) -> dict[tuple[str, str], dict]:
        """By project and name; the first record of a name is the one that counts."""
        from . import template_vars as store

        out: dict[tuple[str, str], dict] = {}
        for r in self:
            if r["scope"] == store.SCOPE_PROJECT:
                out.setdefault((r["project_id"], r["name"]), r)
        return out


def _indexed(records: list[dict]) -> Records:
    return records if isinstance(records, Records) else Records(records)


def _variables_records() -> Records:
    from . import template_vars as store

    try:
        records, damaged = store._read(store.store_path())
    except Exception:  # noqa: BLE001 — unreadable or newer store: decide nothing
        raise RegistryError(
            said("the variables store cannot be read", "errorsMcp.registry.variablesUnreadable")
        ) from None
    if damaged:
        raise RegistryError(
            said("the variables store cannot be read", "errorsMcp.registry.variablesUnreadable")
        )
    return Records(records)


def _holder(
    records: list[dict], name: str, scope: str, kind: str = "secret"
) -> tuple[dict | None, str]:
    """The record that holds variable ``name`` for ``scope``. ``kind`` is ``secret`` for a
    credential and ``secret_file`` for a sign-in's grant (library-wide: a project reaches it only
    through its ``ref: global`` binding, so there is no project-own grant)."""
    from . import template_vars as store

    records = _indexed(records)
    globals_ = records.shared
    if scope == SHARED:
        rec = globals_.get(name)
        if rec is None or rec["kind"] != kind or rec.get("unset"):
            return None, "missing"
        return rec, "shared"
    rec = records.own.get((scope, name))
    if rec is not None:
        if rec.get("ref") == store.REF_GLOBAL:
            holder = globals_.get(name)
            if holder is None or holder["kind"] != kind or holder.get("unset"):
                return None, "missing"
            return holder, "shared"
        if rec["kind"] != kind or kind != "secret" or rec.get("unset"):
            return None, "missing"
        return rec, "own"
    return None, "missing"


def _project_names(records: list[dict], pid: str, name: str) -> bool:
    """Whether project ``pid`` holds a record of ``name`` of any kind in the variables store."""
    return (pid, name) in _indexed(records).own


def resolve(
    rec: dict, scope: str, *, records: list[dict] | None = None, with_values: bool = False
) -> Resolved:
    """Resolve server ``rec`` for ``scope`` (`SHARED` or a project id) from a strict read of the
    variables store (or the ``records`` the caller already read)."""
    from . import secrets_broker
    from . import template_vars as store

    records = _variables_records() if records is None else _indexed(records)
    plain_over = rec["project_settings"].get(scope, {}) if scope != SHARED else {}
    parts: list = [rec["rev"], rec["source"], rec["args"]]
    if rec["transport"] == "stdio":
        # The installed artifact is part of what a check vouches for: a new install of the same
        # version can resolve a different closure, so it needs its own passing check. The same
        # review installed again (a retry) keeps the identity, and so the check.
        inst = rec.get("installed") or {}
        parts.append(["installed", inst.get("review_id"), inst.get("lock_digest")])
    env: dict[str, str] = {}
    headers: dict[str, str] = {}
    missing: list[str] = []
    sources: dict[str, str] = {}
    secret_values: list[str] = []
    expires_at: float | None = None
    renew_at: float | None = None
    renewal: TokenNeeded | None = None
    delivered: dict[str, dict] | None = None  # read once, only when a credential needs it
    for s in rec["settings"]:
        target = env if s["deliver"] == "env" else headers
        if s["kind"] == "sign_in":
            from . import mcp_oauth

            holder, src = _holder(records, s["variable"], scope, "secret_file")
            grant = _grant_of(holder, rec)
            sources[s["variable"]] = src if grant is not None else "missing"
            if holder is None or grant is None:
                missing.append(s["variable"])
                parts.append(["missing", s["key"], s["variable"]])
                continue
            # #2472: the GRANT's identity, never its bytes. A rotated refresh token rewrites the
            # file and keeps the grant id, so a renewal does not stale the check; a new sign-in
            # is a new grant id and needs its own.
            parts.append(["sign_in", s["key"], holder["id"], grant["grant_id"]])
            if with_values:
                renewal = TokenNeeded(grant, holder["id"], holder["updated_at"])
                held = mcp_oauth.cached_token(grant["grant_id"])
                if held is None:
                    raise renewal
                target[s["key"]] = "Bearer " + held[0]
                expires_at = held[1]
                renew_at = mcp_oauth.renew_at(grant["grant_id"])
                secret_values.extend([held[0], grant["refresh_token"]])
            continue
        if s["kind"] == "plain":
            value = plain_over.get(s["key"], s["value"])
            parts.append(["plain", s["key"], value])
            target[s["key"]] = value
            continue
        holder, src = _holder(records, s["variable"], scope)
        if holder is None and scope != SHARED and not _project_names(records, scope, s["variable"]):
            # #2500: a secret a paired instance delivered here, bound into THIS project under
            # this name by this instance's operator. Only where the project holds no record of
            # the name: a project's own record (or its `ref`) is always the project's.
            if delivered is None:
                from .federation import secret_delivery

                delivered = secret_delivery.bound_or_none(scope, need_access=False)
            holder = delivered.get(s["variable"])
            if holder is not None and holder.get("kind") != "secret":
                holder = None  # a delivered secret FILE is never a credential setting
            src = "delivered" if holder is not None else src
        sources[s["variable"]] = src
        if holder is None:
            missing.append(s["variable"])
            parts.append(["missing", s["key"], s["variable"]])
            continue
        parts.append(["credential", s["key"], s["prefix"], secrets_broker._marker(holder)])
        if with_values and holder.get("federated"):
            from .federation import secret_delivery

            # Re-checked NOW against the marker the digest carries: a rotation, revoke or lapse
            # since the read above is missing, never a value of another revision.
            value = secret_delivery.text_for(
                secret_delivery.default_store(), holder, need_access=False
            )
            if value is None or not secret_delivery.holds_local_rules(value, single_line=True):
                # A value a local secret could not hold (a control character, a CR, too long),
                # or any line feed (it would split a header; an env value stays one line too),
                # is never delivered to a server: missing.
                missing.append(s["variable"])
                sources[s["variable"]] = "missing"
                continue
            target[s["key"]] = s["prefix"] + value
            secret_values.append(value)
        elif with_values:
            value = store._decrypt(holder)
            if value is None:
                missing.append(s["variable"])
                sources[s["variable"]] = "missing"
                continue
            target[s["key"]] = s["prefix"] + value
            secret_values.append(value)
    digest = hashlib.sha256(
        json.dumps(parts, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()[:32]
    return Resolved(
        digest=digest,
        missing=tuple(missing),
        env=env,
        headers=headers,
        sources=sources,
        secret_values=tuple(secret_values),
        expires_at=expires_at,
        renew_at=renew_at,
        renewal=renewal,
    )


def _passing(checks: list[dict], rev: int, digest: str) -> dict | None:
    """The newest passing one of a server's ``checks`` for exactly this revision and resolved
    set."""
    for c in reversed(checks):
        if c["rev"] == rev and c["digest"] == digest and c["outcome"] == "passed":
            return c
    return None


def enabled_for(rec: dict, pid: str) -> bool:
    if not rec["enabled"]:
        return False
    return rec["projects"] == "all" or pid in rec["projects"]


def _enable_gate(new: dict, projects: str | list[str], old: dict) -> None:
    """Turning a project ON needs a passing check for its current resolved set. ``all`` is the
    operator's standing choice: each project then receives the server once its own check passes
    (delivery re-checks per launch)."""
    if projects == "all":
        return
    before = set(old["projects"]) if old["projects"] != "all" else set()
    added = [p for p in projects if p not in before]
    if not added:
        return
    now = reading()
    for pid in added:
        r = resolve(new, pid, records=now.records)
        if r.missing:
            raise RegistryError(
                said(
                    f"{pid}: add the credentials first ({', '.join(r.missing)})",
                    "errorsMcp.registry.addCredentialsFirst",
                    pid=str(pid),
                    list=str(", ".join(r.missing)),
                )
            )
        if _passing(now.checks.get(new["id"], []), new["rev"], r.digest) is None:
            raise RegistryError(
                said(
                    f"{pid}: run a check that passes before enabling it",
                    "errorsMcp.registry.checkFirst",
                    pid=str(pid),
                )
            )


def _check_room(servers: list[dict], changed: dict) -> None:
    """No project may end up with more servers than an agent can be started with
    (`PROJECT_SERVERS_MAX`), counting the ones turned on for all projects."""
    on = [s for s in servers if s["enabled"]]
    if not changed["enabled"] or not changed["projects"]:
        return
    everywhere = sum(s["projects"] == "all" for s in on)
    each = collections.Counter(p for s in on if s["projects"] != "all" for p in s["projects"])
    mine = each if changed["projects"] == "all" else changed["projects"]
    if everywhere + max((each[p] for p in mine), default=0) > PROJECT_SERVERS_MAX:
        raise RegistryError(
            said(
                f"a project can have at most {PROJECT_SERVERS_MAX} MCP servers turned on: with "
                "more, Linux does not start the agent",
                "errorsMcp.registry.projectServersFull",
                max=PROJECT_SERVERS_MAX,
            )
        )


def set_projects(sid: str, projects: object, expected: float) -> dict:
    """Enable the server for exactly these projects (or ``"all"``); `update` takes the broker's
    ``access_fence`` then this store's lock, so the gate reads the same state delivery does."""
    return update(sid, {"projects": projects}, expected)


# ---- check results -----------------------------------------------------------------------------


SUPERSEDED_DETAIL = "the server or its settings changed during the check"


def record_check(
    sid: str,
    scope: str,
    started: tuple[int, str],
    outcome: str,
    *,
    steps: list[dict],
    tools: list[str],
) -> dict:
    """Settle a check under ``access_fence`` → this lock. ``started`` is ``(rev, digest)`` read
    when the check began; if either moved, the result is ``superseded``, never ``passed``."""
    from . import secrets_broker

    if outcome not in ("passed", "failed"):
        raise ValueError(outcome)
    with secrets_broker.access_fence(), fence():
        doc = read()
        rec = _find(doc, sid)
        try:
            now_digest = resolve(rec, scope).digest
        except RegistryError:
            now_digest = None
        if (rec["rev"], now_digest) != started:
            # A superseded row keeps which steps ran, never what the server said: its output was
            # read against a set that is no longer current (withholding stays the first guard).
            outcome = "superseded"
            steps = [
                {"step": s.get("step", "?"), "ok": bool(s.get("ok")), "detail": SUPERSEDED_DETAIL}
                for s in steps
            ]
            tools = []
        row = {
            "server": sid,
            "scope": scope,
            "rev": started[0],
            "digest": started[1],
            "outcome": outcome,
            "at": time.time(),
            "steps": steps,
            "tools": [t for t in tools if TOOL_NAME_RE.fullmatch(t)][:TOOLS_MAX],
        }
        doc["checks"].append(row)
        mine = [c for c in doc["checks"] if c["server"] == sid]
        if len(mine) > CHECKS_PER_SERVER:
            drop = {id(c) for c in mine[: len(mine) - CHECKS_PER_SERVER]}
            doc["checks"] = [c for c in doc["checks"] if id(c) not in drop]
        _write(doc)
    return row


def checks(sid: str) -> list[dict]:
    return parsed_file.copied(_shared()["checks"].get(sid, []))


# ---- delivery ----------------------------------------------------------------------------------


@dataclass(frozen=True)
class Delivery:
    """What the broker hands one launcher (as a private file): never logged, never returned."""

    payload: bytes
    digest: str
    #: A signed-in server (#2472): when the token in the payload ends, and how to renew it.
    expires_at: float | None = None
    renewal: TokenNeeded | None = None


def _command(rec: dict) -> tuple[str, list[str]]:
    """The installed server's command line (P1b). A stdio server that is not installed has none."""
    from . import mcp_install

    return mcp_install.command(rec)


def deliver(sid: str, pid: str, *, check: tuple[int, str] | None = None) -> Delivery:
    """The resolved settings for a launch in project ``pid`` (or, for a check-only capability,
    the scope it was minted for: ``check = (rev, digest)``, the revision and resolved set the check
    started with — a set that changed since is refused, so a check is only ever delivered the
    credentials its withholding knows about). Called by the broker
    INSIDE its ``access_fence``. Raises ``secrets_broker.Refused`` with a fixed code."""
    from . import secrets_broker

    Refused = secrets_broker.Refused
    try:
        kept = _shared()
        rec = _find(kept["doc"], sid)
    except NotFound:
        raise Refused("server_unknown") from None
    except RegistryError:
        raise Refused("store_unavailable") from None
    if check is None:
        if not rec["enabled"]:
            raise Refused("server_disabled")
        if not enabled_for(rec, pid):
            raise Refused("not_enabled")
    elif rec["rev"] != check[0]:
        raise Refused("server_changed")
    try:
        r = resolve(rec, pid, with_values=True)
    except RegistryError:
        raise Refused("store_unavailable") from None
    if r.missing:
        raise Refused("credentials_missing")
    if check is not None and r.digest != check[1]:
        raise Refused("server_changed")
    if check is None and _passing(kept["checks"].get(sid, []), rec["rev"], r.digest) is None:
        raise Refused("check_required")
    body: dict = {"name": rec["name"], "transport": rec["transport"]}
    if rec["transport"] == "http":
        body["url"] = rec["source"]["url"]
        body["headers"] = dict(r.headers)
        if r.expires_at is not None:
            # A signed-in server (#2472): the relay asks the broker again shortly before this.
            body["expires_at"] = r.expires_at
            body["renew_at"] = r.renew_at if r.renew_at is not None else r.expires_at
    else:
        try:
            exe, args = _command(rec)
        except RegistryError:
            raise Refused("not_installed") from None
        body["command"] = exe
        body["args"] = [*args, *rec["args"]]
        body["env"] = dict(r.env)
    return Delivery(
        payload=json.dumps(body).encode(),
        digest=r.digest,
        expires_at=r.expires_at,
        renewal=r.renewal,
    )


def still_current(sid: str, pid: str, digest: str) -> bool:
    """Whether a delivered copy for ``pid`` is still what delivery would hand out now (the broker's
    reconcile pass). Unknowable → False: the copy goes."""
    try:
        kept = _shared()
        rec = _find(kept["doc"], sid)
        if not enabled_for(rec, pid):
            return False
        r = resolve(rec, pid)
        passed = _passing(kept["checks"].get(sid, []), rec["rev"], digest)
        return not r.missing and r.digest == digest and passed is not None
    except Exception:  # noqa: BLE001 — fail closed
        return False


def launch_servers(pid: str | None, secrets_env: Mapping[str, str] | None) -> list:
    """The `agent_tools.Server` entries for a new launch in project ``pid`` (`launch_specs`)."""
    from . import agent_tools

    out = []
    for spec in launch_specs(pid, secrets_env):
        server = agent_tools.project_server(spec["id"], spec["name"], secrets_env, spec["tools"])
        if server is not None:
            out.append(server)
    return out


def launch_specs(pid: str | None, secrets_env: Mapping[str, str] | None) -> list[dict]:
    """``{id, name, tools}`` for every server enabled in project ``pid`` whose check passed for
    the project's CURRENT resolved set, with that check's tool-name snapshot (Copilot's named
    list). Nothing without a secrets capability. Best-effort: never raises."""
    if not pid or not secrets_env:
        return []
    try:
        if not _shared()["doc"]["servers"]:
            return []
        now = reading()
    except RegistryError:
        log.warning("MCP servers: the stores cannot be read; none added to this launch")
        return []
    out = []
    for rec in now.servers:
        try:
            if not enabled_for(rec, pid):
                continue
            r = resolve(rec, pid, records=now.records)
            if r.missing:
                continue
            passed = _passing(now.checks.get(rec["id"], []), rec["rev"], r.digest)
            if passed is None:
                continue
            out.append({"id": rec["id"], "name": rec["name"], "tools": list(passed["tools"])})
        except Exception:  # noqa: BLE001 — one server's trouble never costs the launch
            log.warning("MCP servers: %s not added to this launch", rec.get("name"), exc_info=True)
    return out


def project_tools(pid: str) -> list[dict]:
    """``{id, name, state, tools}`` for every server switched on for project ``pid``: the flow
    catalog's read (#3010). ``state`` is ``ready`` under exactly the rule `launch_specs` delivers
    by; otherwise why not: ``off`` (the server's own switch), ``needs_credentials``,
    ``check_required`` or ``unreadable``. A server that is not ready keeps the names its last
    passing check in this project recorded, so its parts keep their place. Raises `RegistryError`
    when a store can't be read. The names are the server's own words: outside text."""
    if not _shared()["doc"]["servers"]:
        return []
    now = reading()
    out = []
    for rec in now.servers:
        if rec["projects"] != "all" and pid not in rec["projects"]:
            continue
        passed, checks = None, now.checks.get(rec["id"], [])
        try:
            r = resolve(rec, pid, records=now.records)
            passed = _passing(checks, rec["rev"], r.digest)
            if not rec["enabled"]:
                state = "off"
            elif r.missing:
                state = "needs_credentials"
            else:
                state = "ready" if passed is not None else "check_required"
        except Exception:  # noqa: BLE001 — one server's trouble never costs the others
            log.warning("MCP servers: %s could not be described", rec.get("id"), exc_info=True)
            state = "unreadable"
        if passed is None:
            passed = next(
                (c for c in reversed(checks) if c["scope"] == pid and c["outcome"] == "passed"),
                None,
            )
        tools = list(passed["tools"]) if passed is not None else []
        out.append({"id": rec["id"], "name": rec["name"], "state": state, "tools": tools})
    return out


# ---- what the operator sees --------------------------------------------------------------------


def public(rec: dict) -> dict:
    """A server as the API returns it: no value of any credential (there is none in the record)."""
    return {k: rec[k] for k in rec}


def status(rec: dict, project_ids: list[str], *, now: Reading | None = None) -> dict:
    """Per-project state for the server page: credential sources, check state, enabled. A list
    passes one ``now`` for all its servers."""
    now = now or reading()
    records, checks = now.records, now.checks.get(rec["id"], [])
    rows = []
    for pid in project_ids:
        r = resolve(rec, pid, records=records)
        newest = next((c for c in reversed(checks) if c["scope"] == pid), None)
        passing = _passing(checks, rec["rev"], r.digest)
        if r.missing:
            state = "needs_credentials"
        elif passing is not None:
            state = "passed"
        elif newest is not None and newest["outcome"] == "failed" and newest["digest"] == r.digest:
            state = "failed"
        elif newest is not None:
            state = "stale"
        else:
            state = "not_run"
        own = [v for v, src in r.sources.items() if src == "own"]
        delivered = [v for v, src in r.sources.items() if src == "delivered"]
        credentials = (
            "none_needed"
            if not r.sources
            else "missing"
            if r.missing
            else "own"
            if own
            else "delivered"
            if delivered
            else "shared"
        )
        rows.append(
            {
                "project_id": pid,
                "enabled": enabled_for(rec, pid),
                "credentials": credentials,
                "missing": list(r.missing),
                "check": state,
                "checked_at": (passing or newest or {}).get("at"),
                "delivered": enabled_for(rec, pid) and state == "passed",
            }
        )
    shared = resolve(rec, SHARED, records=records)
    signed = sign_in_state(rec, records)
    return {
        **({"sign_in": signed} if signed is not None else {}),
        "projects": rows,
        "shared": {
            "missing": list(shared.missing),
            "check": "passed" if _passing(checks, rec["rev"], shared.digest) else "not_run",
        },
    }
