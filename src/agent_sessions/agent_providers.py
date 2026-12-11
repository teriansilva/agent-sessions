"""An agent's own provider configuration (#2591): its integrations, credentials and default model.

Selected by the manifest's ``providers.kind``; nothing here names an engine. The one kind,
``opencode2-serve``, drives the vendor's local server:

* **Transport.** ``<entrypoint> serve --stdio --port 0`` runs as a direct child under the agent's
  forced environment (`plugins.provider.forced_env`: its isolated XDG tree). It prints
  ``{"url": "http://127.0.0.1:<port>"}`` and listens on loopback only. Every request needs HTTP
  basic auth with a password minted per process and handed over in the child's ENVIRONMENT
  (``execve``'s envp, readable by its owner only), never in argv. A key travels only in a request
  body on that socket. Measured on 2.4.5: no credentials → 401.
* **Lifetime.** A plain call (read, connect a key, make active, remove, set the default model)
  owns one server for the request and kills its process group in ``finally``. An OAuth sign-in
  owns one server for the attempt: an in-memory record bound to (agent, integration, the
  vendor's attempt id, a BattleLab token). A new attempt on the same agent supersedes it; the
  record is torn down on completion, cancel, failure, the vendor's expiry (capped) and app
  shutdown. Measured on 2.4.5 the only OAuth is GitHub's device flow (``mode: auto``): the vendor
  polls GitHub itself, so nothing is delivered to a loopback callback.
* **Secret surface.** Every answer is projected to an allowlist; the vendor returns key values
  in plaintext from its credential list, so it is never passed through. Errors are fixed
  messages chosen here; vendor error text and stderr are never forwarded. The one vendor string
  shown is a device sign-in's ``instructions`` ("Enter code: XXXX-XXXX"), bounded.
* **Validation.** The vendor accepts an unknown model or credential id silently (204), so every
  id is checked against its own live list first.

The only outbound call site is `_send`, inventoried in `tests/test_prompts_registry.py`.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import math
import os
import re
import secrets
import signal
import time
from dataclasses import dataclass
from pathlib import Path

import httpx

from .engine_errors import EngineError
from .plugins import storage
from .plugins.provider import forced_env

log = logging.getLogger(__name__)

SERVE_KIND = "opencode2-serve"
#: The default model lives in the vendor's GLOBAL config file under the agent's isolated
#: `XDG_CONFIG_HOME` — its server API cannot set it (2.4.5: `Config.Patch` is `shell` and the title
#: agent only) and `GET /api/model/default` does not report it, while `opencode run` honours it.
CONFIG_VENDOR_DIR = "opencode"  # kind-data: the vendor's config dir name
CONFIG_FILES = ("opencode.jsonc", "opencode.json")
MAX_CONFIG_BYTES = 1024 * 1024
PASSWORD_ENV = "OPENCODE_SERVER_PASSWORD"  # noqa: S105 — a variable NAME, not a password
USERNAME = "opencode"  # kind-data: the server's fixed basic-auth user

START_SECONDS = 15.0  # until the server prints its address
READY_SECONDS = 20.0  # its integration catalog and model list load (measured ~2.5 s and +0.8 s)
CALL_SECONDS = 15.0  # one request
POLL_SECONDS = 0.25
MODELS_AFTER_CONNECT_SECONDS = 8.0  # a connected provider's models appear in the list
STOP_SECONDS = 3.0
ATTEMPT_MAX_SECONDS = 900.0  # an OAuth attempt's server, whatever the vendor's expiry says
MAX_SERVERS = 2  # request-owned servers per agent at once; a third request waits
MAX_RESPONSE_BYTES = 16 * 1024 * 1024
MAX_INTEGRATIONS = 2000
MAX_MODELS = 5000
MAX_FIELDS = 16
MAX_OPTIONS = 64

_INTEGRATION_ID = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
_METHOD_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_CREDENTIAL_ID = re.compile(r"^cred_[A-Za-z0-9]{1,64}$")
_ATTEMPT_ID = re.compile(r"^[A-Za-z0-9_-]{1,96}$")
_FIELD_KEY = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]{0,63}$")
_MODEL_PROVIDER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
# A model id may itself hold slashes (`openrouter` serves `anthropic/claude-…`); it only ever
# travels in a JSON body, never in a URL path.
_MODEL_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:@+/-]{0,191}$")
_URL = re.compile(r"^http://127\.0\.0\.1:(\d{1,5})$")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")


class ProvidersError(Exception):
    """A refusal with an HTTP status and a fixed message chosen here (never vendor text)."""

    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status = status
        self.detail = detail


# --- projections ---------------------------------------------------------------------------------


def _text(value: object, limit: int) -> str | None:
    """A display string from the vendor: str, control characters removed, bounded."""
    if not isinstance(value, str):
        return None
    value = _CONTROL.sub("", value).strip()
    return value[:limit] if value else None


def _field(raw: object) -> dict | None:
    """One `Form.Field` the SPA can draw: a string field, optional fixed options, `eq` conditions.
    Anything else makes the whole method unsupported (None)."""
    if not isinstance(raw, dict) or raw.get("type", "string") != "string":
        return None
    key = raw.get("key")
    if not isinstance(key, str) or not _FIELD_KEY.match(key):
        return None
    options = []
    for o in raw.get("options") or []:
        if not isinstance(o, dict) or not isinstance(o.get("value"), str):
            return None
        options.append(
            {
                "value": o["value"][:200],
                "label": _text(o.get("label"), 120) or o["value"][:120],
                "description": _text(o.get("description"), 200),
            }
        )
    when = []
    for w in raw.get("when") or []:
        if (
            not isinstance(w, dict)
            or w.get("op") != "eq"
            or not isinstance(w.get("key"), str)
            or not isinstance(w.get("value"), str)
        ):
            return None
        when.append({"key": w["key"][:64], "value": w["value"][:200]})
    if len(options) > MAX_OPTIONS:
        return None
    return {
        "key": key,
        "title": _text(raw.get("title"), 200) or key,
        "required": raw.get("required") is True,
        "placeholder": _text(raw.get("placeholder"), 200),
        "options": options,
        "when": when,
    }


def _fields(raw: object) -> list[dict] | None:
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_FIELDS:
        return None
    out = [_field(f) for f in raw]
    return None if any(f is None for f in out) else out


def _method(raw: object) -> dict | None:
    """A connect method BattleLab can drive: a key, or an OAuth flow. `env` and `command` are not
    offered here (one needs BattleLab's own environment, the other runs a vendor command)."""
    if not isinstance(raw, dict):
        return None
    fields = _fields(raw.get("form"))
    if fields is None:
        return None
    if raw.get("type") == "key":
        return {"type": "key", "label": _text(raw.get("label"), 120), "fields": fields}
    if raw.get("type") == "oauth":
        mid = raw.get("id")
        if not isinstance(mid, str) or not _METHOD_ID.match(mid):
            return None
        return {
            "type": "oauth",
            "id": mid,
            "label": _text(raw.get("label"), 120) or mid,
            "fields": fields,
        }
    return None


def _integration(raw: object) -> dict | None:
    if not isinstance(raw, dict):
        return None
    iid = raw.get("id")
    if not isinstance(iid, str) or not _INTEGRATION_ID.match(iid):
        return None
    return {"id": iid, "name": _text(raw.get("name"), 120) or iid}


def _model(raw: object) -> dict | None:
    if not isinstance(raw, dict) or raw.get("enabled") is False:
        return None
    provider, model = raw.get("providerID"), raw.get("id")
    if not (isinstance(provider, str) and isinstance(model, str)):
        return None
    if not (_MODEL_PROVIDER.match(provider) and _MODEL_NAME.match(model)):
        return None
    costs = raw.get("cost") if isinstance(raw.get("cost"), list) else []
    free = bool(costs) and all(
        isinstance(c, dict) and c.get("input") == 0 and c.get("output") == 0 for c in costs
    )
    return {
        "id": f"{provider}/{model}",
        "name": _text(raw.get("name"), 120) or model,
        "provider": provider,
        "free": free,
    }


def _credential(raw: object) -> dict | None:
    """Id, provider, label and whether it is active. NEVER `value`: the vendor sends the key."""
    if not isinstance(raw, dict):
        return None
    cid, iid = raw.get("id"), raw.get("integrationID")
    if not (isinstance(cid, str) and _CREDENTIAL_ID.match(cid)):
        return None
    if not (isinstance(iid, str) and _INTEGRATION_ID.match(iid)):
        return None
    value = raw.get("value")
    kind = value.get("type") if isinstance(value, dict) else None
    return {
        "id": cid,
        "integration": iid,
        "label": _text(raw.get("label"), 120),
        "active": raw.get("active") is True,
        "method": kind if kind in ("key", "oauth") else None,
    }


def _data(payload: object) -> object:
    return payload.get("data") if isinstance(payload, dict) else None


# --- the vendor's server --------------------------------------------------------------------------


async def _send(
    client: httpx.AsyncClient, method: str, path: str, body: dict | None
) -> httpx.Response:
    """THE outbound call (inventoried): one request to the agent's own loopback server, which this
    module started and whose password only this module holds. No redirects, no ambient proxy."""
    return await client.request(method, path, json=body)


def _workdir(engine: str) -> Path:
    path = storage.root() / "workspaces" / "providers" / engine
    with storage.directory(path):
        pass
    return path


class _Server:
    """One running ``serve --stdio`` and an authenticated client for it."""

    def __init__(
        self,
        proc: asyncio.subprocess.Process,
        client: httpx.AsyncClient,
        drain,
        config_dir: Path | None,
    ):
        self._proc = proc
        self._client = client
        self._drain = drain
        self.closed = False
        #: The vendor's global config dir in the agent's isolated tree (holds the default model).
        self.config_dir = config_dir

    @classmethod
    async def start(cls, prov) -> _Server:
        if getattr(prov.manifest, "providers_kind", "none") != SERVE_KIND:
            raise ProvidersError(404, "this agent has no provider settings")
        if _SHUT:
            raise ProvidersError(503, "BattleLab is shutting down")
        try:
            entry = prov.entrypoint_path()
            agent_env = forced_env(prov)
        except EngineError:
            raise ProvidersError(409, "the agent is not installed or cannot be isolated") from None
        workdir = await asyncio.to_thread(_workdir, prov.engine_id)
        password = secrets.token_urlsafe(32)
        env = {
            "HOME": str(Path.home()),
            "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
            "LANG": "C.UTF-8",
            **agent_env,
            PASSWORD_ENV: password,  # the environment, never argv
        }
        argv = [entry, "serve", "--stdio", "--port", "0"]
        try:
            proc = await asyncio.create_subprocess_exec(
                *argv,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
                env=env,
                cwd=str(workdir),
                start_new_session=True,
            )
        except OSError:
            raise ProvidersError(502, "the agent's provider service did not start") from None
        # Owned from this line on: shutdown can reach it, and every way out of startup below
        # (a bad answer, a timeout, the request being cancelled) ends it.
        _PROCS.add(proc)
        try:
            line = await asyncio.wait_for(proc.stdout.readline(), START_SECONDS)
            url = json.loads(line).get("url")
            if not isinstance(url, str) or not _URL.match(url):
                raise ValueError("not a loopback address")
        except (TimeoutError, ValueError, AttributeError):
            await _stop(proc)
            raise ProvidersError(502, "the agent's provider service did not start") from None
        except BaseException:
            _kill_now(proc)  # cancelled mid-startup: no await may run before the kill
            raise
        if _SHUT:  # shutdown swept while this one was starting
            _kill_now(proc)
            raise ProvidersError(503, "BattleLab is shutting down")

        async def drain():
            # Whatever it prints later is read and dropped, so a full pipe never blocks it.
            with contextlib.suppress(Exception):
                while await proc.stdout.read(65536):
                    pass

        client = httpx.AsyncClient(
            base_url=url,
            auth=httpx.BasicAuth(USERNAME, password),
            timeout=CALL_SECONDS,
            follow_redirects=False,
            trust_env=False,
        )
        xdg_config = agent_env.get("XDG_CONFIG_HOME")
        config_dir = Path(xdg_config) / CONFIG_VENDOR_DIR if xdg_config else None
        return cls(proc, client, asyncio.create_task(drain()), config_dir)

    async def call(self, method: str, path: str, body: dict | None = None) -> object:
        """The decoded answer of a 2xx (None for 204); a fixed `ProvidersError` otherwise."""
        try:
            resp = await _send(self._client, method, path, body)
        except httpx.HTTPError:
            raise ProvidersError(504, "the agent's provider service did not answer") from None
        if len(resp.content) > MAX_RESPONSE_BYTES:
            raise ProvidersError(502, "the agent's provider service answered too much")
        if resp.status_code == 204 or (resp.is_success and not resp.content):
            return None
        try:
            payload = resp.json()
        except ValueError:
            payload = None
        if resp.is_success:
            return payload
        raise _refusal(resp.status_code, payload)

    async def ready(self, *, models: bool = True) -> None:
        """Wait until the integration catalog (and the model list) have loaded, bounded. Until
        then the vendor answers an empty list, and 404 for a provider it does offer."""
        deadline = time.monotonic() + READY_SECONDS
        for path in ("/api/integration", "/api/model") if models else ("/api/integration",):
            while True:
                if _data(await self.call("GET", path)):
                    break
                if time.monotonic() >= deadline:
                    raise ProvidersError(504, "the agent's provider list did not load in time")
                await asyncio.sleep(POLL_SECONDS)

    async def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            with contextlib.suppress(Exception):
                await self._client.aclose()
        finally:
            try:
                await _stop(self._proc)
            finally:
                self._drain.cancel()
        with contextlib.suppress(BaseException):
            await self._drain


#: Every `serve` child from the moment it exists until it is stopped (#2591 review): whatever
#: owns it (a request, a sign-in, nothing yet), shutdown reaches it through this set.
_PROCS: set[asyncio.subprocess.Process] = set()
#: Set by `shutdown`; no server starts after it.
_SHUT = False


def _kill_now(proc: asyncio.subprocess.Process) -> None:
    """SIGKILL the group without awaiting: the one stop that a cancellation cannot interrupt."""
    _PROCS.discard(proc)
    if proc.returncode is None and proc.pid > 1:  # never killpg(1) or (0): that is kill(-1)
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(proc.pid, signal.SIGKILL)
    with contextlib.suppress(Exception):
        if proc.stdin is not None:
            proc.stdin.close()


async def _stop(proc: asyncio.subprocess.Process) -> None:
    """End the server's whole process group (its own session: `start_new_session`): SIGTERM,
    then SIGKILL; cancelled while waiting, it kills at once."""
    try:
        if proc.returncode is None and proc.pid > 1:  # never killpg(1) or (0): that is kill(-1)
            for sig, wait in ((signal.SIGTERM, STOP_SECONDS), (signal.SIGKILL, STOP_SECONDS)):
                with contextlib.suppress(ProcessLookupError, PermissionError):
                    os.killpg(proc.pid, sig)
                try:
                    await asyncio.wait_for(proc.wait(), wait)
                    break
                except TimeoutError:
                    continue
    except BaseException:
        _kill_now(proc)
        raise
    _kill_now(proc)  # deregisters; a no-op signal for a group already gone


_REFUSALS = {
    "IntegrationNotFoundError": (404, "the agent does not offer that provider"),
    "IntegrationMethodNotFoundError": (422, "the provider does not offer that sign-in method"),
    "IntegrationAttemptNotFoundError": (410, "this sign-in has ended; start again"),
    "InvalidRequestError": (422, "the agent refused the request"),
}


def _refusal(status: int, payload: object) -> ProvidersError:
    tag = payload.get("_tag") if isinstance(payload, dict) else None
    if tag in _REFUSALS:
        return ProvidersError(*_REFUSALS[tag])
    if status == 401:
        return ProvidersError(502, "the agent's provider service refused BattleLab")
    return ProvidersError(502, f"the agent's provider service failed (HTTP {int(status)})")


_SLOTS: dict[str, asyncio.Semaphore] = {}
_LOCKS: dict[str, asyncio.Lock] = {}


def _slot(engine: str) -> asyncio.Semaphore:
    return _SLOTS.setdefault(engine, asyncio.Semaphore(MAX_SERVERS))


def _lock(engine: str) -> asyncio.Lock:
    return _LOCKS.setdefault(engine, asyncio.Lock())


_BEGINS: dict[str, asyncio.Lock] = {}


def _begin_lock(engine: str) -> asyncio.Lock:
    """One sign-in begin per agent at a time: superseding the previous attempt, starting the
    server and registering the new attempt happen as one step, so no begin's server is lost."""
    return _BEGINS.setdefault(engine, asyncio.Lock())


@contextlib.asynccontextmanager
async def _server(prov):
    async with _slot(prov.engine_id):
        server = await _Server.start(prov)
        try:
            yield server
        finally:
            await server.close()


# --- the default model (the vendor's own config file) ------------------------------------------


def _config_file(config_dir: Path | None) -> tuple[Path | None, bool]:
    """``(file, editable)``: the one config file there is (or where it will be created), and
    whether BattleLab may rewrite it. Two files at once are ambiguous: not editable."""
    if config_dir is None:
        return None, False
    present = [config_dir / n for n in CONFIG_FILES if (config_dir / n).is_file()]
    if len(present) > 1:
        return present[0], False
    return (present[0] if present else config_dir / CONFIG_FILES[0]), True


def _load_config(path: Path) -> dict | None:
    """The file as STRICT JSON (an object), {} when absent, None when it can't be rewritten
    without loss (comments, trailing commas, not an object, too large, unreadable)."""
    try:
        if path.is_symlink():
            return None
        if not path.exists():
            return {}
        data = path.read_bytes()
        if len(data) > MAX_CONFIG_BYTES:
            return None
        value = json.loads(data or b"{}")
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def _model_name(value: object) -> str | None:
    if isinstance(value, str) and "/" in value:
        return _text(value.split("#", 1)[0], 256)
    if (
        isinstance(value, dict)
        and isinstance(value.get("providerID"), str)
        and isinstance(value.get("model"), str)
    ):
        return _text(f"{value['providerID']}/{value['model']}", 256)
    return None


def _read_default(config_dir: Path | None) -> tuple[str | None, bool]:
    path, editable = _config_file(config_dir)
    if path is None:
        return None, False
    doc = _load_config(path)
    if doc is None:
        return None, False
    return _model_name(doc.get("model")), editable


def _write_default(config_dir: Path | None, model: str) -> None:
    """Set ``model`` in the vendor's config file, keeping every other key. Atomic, owner-only.
    Refuses (409) a file it cannot rewrite without loss."""
    path, editable = _config_file(config_dir)
    doc = _load_config(path) if path is not None and editable else None
    if path is None or doc is None:
        raise ProvidersError(
            409,
            "OpenCode's configuration file has comments or is ambiguous; set the default model "
            "there yourself",
        )
    doc["model"] = model
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{secrets.token_hex(6)}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(doc, f, indent=2, ensure_ascii=False)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


# --- reads ---------------------------------------------------------------------------------------


async def _models(server: _Server, providers: set[str]) -> list[dict]:
    """The models on offer once every provider in ``providers`` has its models in the list. The
    vendor loads its free models first and a connected provider's a moment later (and again after
    a connect), so wait for those, bounded: a provider with no models runs out the bound."""
    await server.ready()
    deadline = time.monotonic() + MODELS_AFTER_CONNECT_SECONDS
    while True:
        raw = _list(await server.call("GET", "/api/model"))
        have = {m.get("providerID") for m in raw if isinstance(m, dict)}
        if providers <= have or time.monotonic() >= deadline:
            return [m for m in map(_model, raw) if m][:MAX_MODELS]
        await asyncio.sleep(POLL_SECONDS)


async def _overview(server: _Server) -> dict:
    await server.ready(models=False)
    integrations = [
        i for i in map(_integration, _list(await server.call("GET", "/api/integration"))) if i
    ][:MAX_INTEGRATIONS]
    names = {i["id"]: i["name"] for i in integrations}
    credentials = [
        c for c in map(_credential, _list(await server.call("GET", "/api/credential"))) if c
    ]
    models = await _models(server, {c["integration"] for c in credentials})
    default, editable = await asyncio.to_thread(_read_default, server.config_dir)
    providers: dict[str, dict] = {}
    for c in credentials:
        p = providers.setdefault(
            c["integration"],
            {
                "id": c["integration"],
                "name": names.get(c["integration"], c["integration"]),
                "credentials": [],
            },
        )
        p["credentials"].append({k: c[k] for k in ("id", "label", "active", "method")})
    return {
        "providers": sorted(providers.values(), key=lambda p: p["name"].lower()),
        "integrations": sorted(integrations, key=lambda i: i["name"].lower()),
        "models": models,
        # None: none set, OpenCode picks (a free model on a fresh store).
        "default_model": default,
        # False: its config file has comments or there are two of them; BattleLab won't rewrite it.
        "default_model_editable": editable,
    }


def _list(payload: object) -> list:
    data = _data(payload)
    return data if isinstance(data, list) else []


async def overview(prov) -> dict:
    async with _server(prov) as server:
        return await _overview(server)


async def integration(prov, integration_id: str) -> dict:
    """One provider's connect methods, with the fields each one asks for."""
    _check(_INTEGRATION_ID, integration_id, "provider")
    async with _server(prov) as server:
        await server.ready(models=False)
        raw = _data(await server.call("GET", f"/api/integration/{integration_id}"))
        base = _integration(raw)
        if base is None:
            raise ProvidersError(404, "the agent does not offer that provider")
        methods = [m for m in map(_method, raw.get("methods") or []) if m]
        return {**base, "methods": methods}


# --- writes --------------------------------------------------------------------------------------


def _check(pattern: re.Pattern, value: object, what: str) -> str:
    if not isinstance(value, str) or not pattern.match(value):
        raise ProvidersError(422, f"invalid {what}")
    return value


def _label(value: object) -> str | None:
    if value is None or value == "":
        return None
    if not isinstance(value, str) or len(value) > 80 or _CONTROL.search(value):
        raise ProvidersError(422, "invalid label")
    return value.strip() or None


def _answers(value: object, method: dict) -> dict[str, str] | None:
    """Answers to a method's own fields only: known keys, string values, required ones given."""
    if value is None:
        value = {}
    if not isinstance(value, dict):
        raise ProvidersError(422, "invalid answers")
    fields = {f["key"]: f for f in method["fields"]}
    out: dict[str, str] = {}
    for k, v in value.items():
        if k not in fields or not isinstance(v, str) or len(v) > 500 or _CONTROL.search(v):
            raise ProvidersError(422, "invalid answers")
        if fields[k]["options"] and v not in {o["value"] for o in fields[k]["options"]}:
            raise ProvidersError(422, "invalid answers")
        out[k] = v
    for f in method["fields"]:
        applies = all(out.get(w["key"]) == w["value"] for w in f["when"])
        if f["required"] and applies and not out.get(f["key"]):
            raise ProvidersError(422, f"{f['title']} is required")
        if not applies:
            out.pop(f["key"], None)
    return out or None


async def _methods(server: _Server, integration_id: str) -> list[dict]:
    await server.ready(models=False)
    raw = _data(await server.call("GET", f"/api/integration/{integration_id}"))
    if _integration(raw) is None:
        raise ProvidersError(404, "the agent does not offer that provider")
    return [m for m in map(_method, raw.get("methods") or []) if m]


async def connect_key(prov, integration_id: str, key: object, label: object, answers: object):
    _check(_INTEGRATION_ID, integration_id, "provider")
    if not isinstance(key, str) or not key.strip() or len(key) > 4096 or _CONTROL.search(key):
        raise ProvidersError(422, "invalid key")
    label = _label(label)
    async with _lock(prov.engine_id), _server(prov) as server:
        method = next(
            (m for m in await _methods(server, integration_id) if m["type"] == "key"), None
        )
        if method is None:
            raise ProvidersError(422, "the provider does not take a key")
        body = {"key": key.strip(), "label": label, "answer": _answers(answers, method)}
        await server.call("POST", f"/api/integration/{integration_id}/connect/key", body)
        log.info(
            "agent providers: key connected engine=%s provider=%s", prov.engine_id, integration_id
        )
        return await _overview(server)


async def _credential_ids(server: _Server) -> dict[str, dict]:
    return {
        c["id"]: c
        for c in map(_credential, _list(await server.call("GET", "/api/credential")))
        if c
    }


async def activate(prov, credential_id: str) -> dict:
    _check(_CREDENTIAL_ID, credential_id, "credential")
    async with _lock(prov.engine_id), _server(prov) as server:
        if credential_id not in await _credential_ids(server):
            raise ProvidersError(404, "no such key")
        await server.call("POST", f"/api/credential/{credential_id}/activate")
        return await _overview(server)


async def remove(prov, credential_id: str) -> dict:
    _check(_CREDENTIAL_ID, credential_id, "credential")
    async with _lock(prov.engine_id), _server(prov) as server:
        if credential_id not in await _credential_ids(server):
            raise ProvidersError(404, "no such key")
        await server.call("DELETE", f"/api/credential/{credential_id}")
        log.info("agent providers: key removed engine=%s", prov.engine_id)
        return await _overview(server)


async def set_default_model(prov, model: object) -> dict:
    if not isinstance(model, str) or model.count("/") < 1:
        raise ProvidersError(422, "invalid model")
    provider, _, name = model.partition("/")
    _check(_MODEL_PROVIDER, provider, "model")
    _check(_MODEL_NAME, name, "model")
    async with _lock(prov.engine_id), _server(prov) as server:
        connected = {c["integration"] for c in (await _credential_ids(server)).values()}
        offered = {m["id"] for m in await _models(server, connected)}
        if model not in offered:
            raise ProvidersError(422, "the agent does not offer that model")
        await asyncio.to_thread(_write_default, server.config_dir, model)
        log.info("agent providers: default model set engine=%s", prov.engine_id)
        return await _overview(server)


# --- OAuth attempts ------------------------------------------------------------------------------


@dataclass
class _Attempt:
    token: str
    engine: str
    integration: str
    vendor_id: str
    mode: str
    server: _Server
    deadline: float  # time.monotonic()
    reaper: asyncio.Task | None = None
    #: The agent's server slot this attempt holds for its whole life (released once, in `_end`).
    slot: asyncio.Semaphore | None = None
    ended: bool = False


_ATTEMPTS: dict[str, _Attempt] = {}  # by engine: one sign-in per agent at a time


async def _end(attempt: _Attempt, *, cancel_vendor: bool) -> None:
    if attempt.ended:  # the reaper, a cancel and a status read can race to end it
        return
    attempt.ended = True
    if _ATTEMPTS.get(attempt.engine) is attempt:
        del _ATTEMPTS[attempt.engine]
    task = attempt.reaper
    if task is not None and task is not asyncio.current_task():
        task.cancel()
    try:
        if cancel_vendor and not attempt.server.closed:
            with contextlib.suppress(ProvidersError):
                await attempt.server.call(
                    "DELETE",
                    f"/api/integration/{attempt.integration}/connect/oauth/{attempt.vendor_id}",
                )
    finally:
        try:
            await attempt.server.close()
        finally:
            if attempt.slot is not None:
                attempt.slot.release()


async def _reap(attempt: _Attempt) -> None:
    await asyncio.sleep(max(0.0, attempt.deadline - time.monotonic()))
    await _end(attempt, cancel_vendor=True)


def _attempt(engine: str, token: object) -> _Attempt:
    a = _ATTEMPTS.get(engine)
    if a is None or not isinstance(token, str) or not secrets.compare_digest(a.token, token):
        raise ProvidersError(410, "this sign-in has ended; start again")
    if time.monotonic() >= a.deadline:
        raise ProvidersError(410, "this sign-in has expired; start again")
    return a


async def begin_oauth(
    prov, integration_id: str, method_id: object, answers: object, label: object
) -> dict:
    """Start a sign-in. Supersedes the agent's previous attempt; its server lives as long as this
    attempt does (bounded), and only the returned token can reach it."""
    _check(_INTEGRATION_ID, integration_id, "provider")
    _check(_METHOD_ID, method_id, "sign-in method")
    label = _label(label)
    engine = prov.engine_id
    async with _begin_lock(engine):
        previous = _ATTEMPTS.get(engine)
        if previous is not None:
            await _end(previous, cancel_vendor=True)
        # A sign-in's server counts against the agent's server budget for its whole life.
        slot = _slot(engine)
        await slot.acquire()
        try:
            server = await _Server.start(prov)
        except BaseException:
            slot.release()
            raise
        return await _register(server, slot, engine, integration_id, method_id, answers, label)


async def _register(server, slot, engine, integration_id, method_id, answers, label) -> dict:
    """Ask the vendor for the sign-in and register it; the server and the slot are this
    function's to release until the attempt owns them."""
    try:
        method = next(
            (
                m
                for m in await _methods(server, integration_id)
                if m["type"] == "oauth" and m["id"] == method_id
            ),
            None,
        )
        if method is None:
            raise ProvidersError(422, "the provider does not offer that sign-in method")
        body = {"methodID": method_id, "answer": _answers(answers, method), "label": label}
        raw = _data(
            await server.call("POST", f"/api/integration/{integration_id}/connect/oauth", body)
        )
        if not isinstance(raw, dict):
            raise ProvidersError(502, "the agent's provider service answered unexpectedly")
        vendor_id, url, mode = raw.get("attemptID"), raw.get("url"), raw.get("mode")
        if not (isinstance(vendor_id, str) and _ATTEMPT_ID.match(vendor_id)):
            raise ProvidersError(502, "the agent's provider service answered unexpectedly")
        if not (
            isinstance(url, str)
            and url.startswith("https://")
            and len(url) <= 2048
            and not _CONTROL.search(url)
        ):
            raise ProvidersError(502, "the sign-in page address is not https")
        if mode not in ("auto", "code"):
            raise ProvidersError(502, "the agent's provider service answered unexpectedly")
        expires_ms = (
            (raw.get("time") or {}).get("expires") if isinstance(raw.get("time"), dict) else None
        )
        now = time.time()
        lifetime = ATTEMPT_MAX_SECONDS
        if isinstance(expires_ms, int | float) and math.isfinite(expires_ms):
            lifetime = max(1.0, min(ATTEMPT_MAX_SECONDS, expires_ms / 1000 - now))
    except BaseException:
        try:
            await server.close()
        finally:
            slot.release()
        raise
    attempt = _Attempt(
        token=secrets.token_urlsafe(24),
        engine=engine,
        integration=integration_id,
        vendor_id=vendor_id,
        mode=mode,
        server=server,
        deadline=time.monotonic() + lifetime,
        slot=slot,
    )
    _ATTEMPTS[engine] = attempt
    attempt.reaper = asyncio.create_task(_reap(attempt))
    log.info("agent providers: sign-in started engine=%s provider=%s", engine, integration_id)
    return {
        "attempt": attempt.token,
        "url": url,
        "instructions": _text(raw.get("instructions"), 300),
        "mode": mode,
        "expires_at": int(now + lifetime),
    }


async def oauth_status(prov, token: object) -> dict:
    """``pending`` | ``complete`` | ``failed``. A finished attempt is torn down here."""
    attempt = _attempt(prov.engine_id, token)
    raw = _data(
        await attempt.server.call(
            "GET", f"/api/integration/{attempt.integration}/connect/oauth/{attempt.vendor_id}"
        )
    )
    status = raw.get("status") if isinstance(raw, dict) else None
    if status == "pending":
        return {"status": "pending"}
    await _end(attempt, cancel_vendor=False)
    if status == "complete":
        log.info(
            "agent providers: sign-in complete engine=%s provider=%s",
            attempt.engine,
            attempt.integration,
        )
        return {"status": "complete"}
    return {"status": "failed"}


async def complete_oauth(prov, token: object, code: object) -> dict:
    """Hand a pasted code to a ``mode: code`` attempt, then report its status."""
    attempt = _attempt(prov.engine_id, token)
    if attempt.mode != "code":
        raise ProvidersError(409, "this sign-in finishes on its own; no code is needed")
    if not isinstance(code, str) or not code.strip() or len(code) > 4096 or _CONTROL.search(code):
        raise ProvidersError(422, "invalid code")
    async with _lock(prov.engine_id):
        await attempt.server.call(
            "POST",
            f"/api/integration/{attempt.integration}/connect/oauth/{attempt.vendor_id}/complete",
            {"code": code.strip()},
        )
    return await oauth_status(prov, token)


async def cancel_oauth(prov, token: object) -> None:
    a = _ATTEMPTS.get(prov.engine_id)
    if a is not None and isinstance(token, str) and secrets.compare_digest(a.token, token):
        await _end(a, cancel_vendor=True)


async def shutdown() -> None:
    """App shutdown: no server starts after this; end every attempt, then every child still
    running, whoever owns it (a request in flight, a begin still starting)."""
    global _SHUT
    _SHUT = True
    for a in list(_ATTEMPTS.values()):
        with contextlib.suppress(Exception):
            await _end(a, cancel_vendor=False)
    for proc in list(_PROCS):
        with contextlib.suppress(Exception):
            await _stop(proc)
