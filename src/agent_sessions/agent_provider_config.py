"""The file side of an agent's provider settings (#2591, #2865): the vendor's one global config
file, the custom OpenAI-compatible providers BattleLab writes into it, and their key files.

* **The config file is the only record of a provider.** It is rewritten only when it is the one
  file there is, strict JSON, not a symlink and small; every other key survives. Atomic, 0600.
* **A key is a private file, never config text.** Measured on OpenCode 2.4.5 and 2.5.1: a provider
  defined in the config is no integration, so the vendor's own credential store refuses its key,
  while ``settings.apiKey: "{file:<path>}"`` works. The key lives in ``battlelab-keys/key-<hex>``
  (0700 folder, 0600 file) beside the config. The vendor sends NO key and no error when that file
  is missing, so `listing` reports it.
* **Ownership is recorded, never guessed.** ``battlelab-keys/managed.json`` maps a provider id to
  the digests of the entry as BattleLab wrote it. An entry whose digest is not there (hand-written,
  or edited by hand since) is read-only, whatever its shape. Unreadable record: all read-only.
* **Crash order.** Save: key file, record (old + new digest), config, record (new), unused keys.
  Remove: config, record, unused keys. A crash leaves an unused key file, never a reference to a
  deleted one and never an entry BattleLab wrote but no longer recognises. Each step is on disk,
  its directory included, before the next one starts; a sync that fails stops the sequence.
* **Callers hold the agent's write lock** (`agent_providers._lock`) around every write here.
* **`fetch_models`** is the one outbound call: a bounded GET of ``<base url>/models`` at a vetted,
  pinned address. A key travels over https, or http to loopback only. OpenCode connects to the
  address by itself later; the check here is made when loading and saving, not then.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import os
import re
import secrets
import socket
import stat
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

import httpx

from . import net_vetting
from .error_text import said

CONFIG_FILES = ("opencode.jsonc", "opencode.json")
MAX_CONFIG_BYTES = 1024 * 1024
KEYS_DIR = "battlelab-keys"
RECORD = "managed.json"
PACKAGE = "@opencode/ai/providers/openai-compatible"

MAX_KEY = 4096
MAX_URL = 500
MAX_NAME = 80
MAX_MODELS = 200  # one provider's models
MAX_LIMIT = 10_000_000
LOAD_SECONDS = 10.0  # DNS, connect and read together
LOAD_BYTES = 2 * 1024 * 1024
LOAD_MODELS = 1000
LOADS = 2  # per agent at once; a third is refused

_TRANSPORT = None  # tests only

CUSTOM_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
#: A model id may hold slashes; it is a key in the config and travels in JSON bodies only.
MODEL_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:@+/-]{0,191}$")
_KEY_FILE = re.compile(r"^key-[0-9a-f]{32}$")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_KEY = re.compile(r"^[\x21-\x7e]+$")

UNEDITABLE = (
    "OpenCode's configuration file has comments or is ambiguous; add or change the provider "
    "there yourself"
)


class ProvidersError(Exception):
    """A refusal with an HTTP status and a fixed message chosen here (never vendor text)."""

    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status = status
        self.detail = detail


def text(value: object, limit: int) -> str | None:
    """A display string from outside: str, control characters removed, bounded."""
    if not isinstance(value, str):
        return None
    value = _CONTROL.sub("", value).strip()
    return value[:limit] if value else None


# --- the config file -----------------------------------------------------------------------------


def config_file(config_dir: Path | None) -> tuple[Path | None, bool]:
    """``(file, editable)``: the one config file there is (or where it will be created), and
    whether BattleLab may rewrite it. Two files at once are ambiguous: not editable."""
    if config_dir is None:
        return None, False
    present = [config_dir / n for n in CONFIG_FILES if (config_dir / n).is_file()]
    if len(present) > 1:
        return present[0], False
    return (present[0] if present else config_dir / CONFIG_FILES[0]), True


def load_config(path: Path) -> dict | None:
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


def _editable(config_dir: Path | None) -> tuple[Path, dict] | None:
    path, editable = config_file(config_dir)
    doc = load_config(path) if path is not None and editable else None
    return None if path is None or doc is None else (path, doc)


def _sync_dir(folder: Path) -> None:
    """Make the names in ``folder`` durable: a rename or a new file survives a power cut only once
    its directory is on disk. A failure raises, so nothing that relies on it runs."""
    fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _make_dir(folder: Path) -> None:
    """``folder`` and its missing parents, each one's name durable in the one above.

    A folder that is already there proves nothing: an earlier attempt may have made it and then
    failed to sync its parent. So every parent this user could have made a folder in is synced."""
    missing = []
    new = folder
    while not new.exists():
        missing.append(new)
        new = new.parent
    for new in reversed(missing):
        with contextlib.suppress(FileExistsError):
            new.mkdir(mode=0o700)
    for parent in folder.parents:
        if not os.access(parent, os.W_OK):
            break
        _sync_dir(parent)


def _replace(path: Path, doc: dict) -> None:
    """Atomic, owner-only rewrite in a folder that exists, durable when it returns."""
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
    _sync_dir(path.parent)


def model_name(value: object) -> str | None:
    if isinstance(value, str) and "/" in value:
        return text(value.split("#", 1)[0], 256)
    if (
        isinstance(value, dict)
        and isinstance(value.get("providerID"), str)
        and isinstance(value.get("model"), str)
    ):
        return text(f"{value['providerID']}/{value['model']}", 256)
    return None


def read_default(config_dir: Path | None) -> tuple[str | None, bool]:
    found = _editable(config_dir)
    if found is None:
        # Two files: the first one's default is still worth showing, read-only.
        path, _ = config_file(config_dir)
        doc = load_config(path) if path is not None else None
        return (model_name(doc.get("model")) if doc else None), False
    return model_name(found[1].get("model")), True


def write_default(config_dir: Path | None, model: str) -> None:
    """Set ``model``, keeping every other key. Refuses (409) a file it can't rewrite whole."""
    found = _editable(config_dir)
    if found is None:
        raise ProvidersError(
            409,
            said(
                "OpenCode's configuration file has comments or is ambiguous; set the default model "
                "there yourself",
                "errorsAgents.providers.defaultModelByHand",
            ),
        )
    path, doc = found
    doc["model"] = model
    _make_dir(path.parent)
    _replace(path, doc)


# --- the ownership record and the key files ------------------------------------------------------


def _digest(entry: object) -> str:
    raw = json.dumps(entry, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(raw.encode()).hexdigest()


def _keys_dir(config_dir: Path) -> Path:
    return config_dir / KEYS_DIR


def _read_record(config_dir: Path) -> dict[str, list[str]] | None:
    """``{provider id: [digest, …]}``, {} when absent, None when it can't be trusted."""
    folder = _keys_dir(config_dir)
    if folder.is_symlink():
        return None
    value = load_config(folder / RECORD)
    if value is None or not all(
        isinstance(v, list) and all(isinstance(d, str) for d in v) for v in value.values()
    ):
        return None
    return value


def _make_keys_dir(config_dir: Path) -> Path:
    folder = _keys_dir(config_dir)
    _make_dir(config_dir)
    with contextlib.suppress(FileExistsError):
        folder.mkdir(mode=0o700)
    st = os.lstat(folder)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
        raise ProvidersError(
            409,
            said(
                "the folder for provider keys is not a private folder",
                "errorsAgents.providers.keysFolderNotPrivate",
            ),
        )
    if stat.S_IMODE(st.st_mode) != 0o700:
        os.chmod(folder, 0o700)
    _sync_dir(config_dir)  # also when it was there: the save that made it may have been cut short
    return folder


def _write_key(folder: Path, key: str) -> Path:
    path = folder / f"key-{secrets.token_hex(16)}"
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w", encoding="ascii") as f:
        f.write(key)
        f.flush()
        os.fsync(f.fileno())
    _sync_dir(folder)
    return path


def _key_path(config_dir: Path, entry: dict) -> Path | None:
    """The key file a BattleLab-written entry names, or None. Only ever a file of ours."""
    settings = entry.get("settings")
    ref = settings.get("apiKey") if isinstance(settings, dict) else None
    if not isinstance(ref, str) or not (ref.startswith("{file:") and ref.endswith("}")):
        return None
    path = Path(ref[6:-1])
    if path.parent != _keys_dir(config_dir) or not _KEY_FILE.match(path.name):
        return None
    return path


def _read_key(path: Path) -> str | None:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    with os.fdopen(fd, "rb") as f:
        if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
            return None
        raw = f.read(MAX_KEY + 1)
    try:
        value = raw.decode("ascii").strip()
    except UnicodeError:
        return None
    return value if _KEY.match(value) and len(value) <= MAX_KEY else None


def _sweep_keys(config_dir: Path) -> None:
    """Delete key files nothing in the config names, read-only entries included. When the config
    or the record can't be read strictly, nothing is deleted."""
    found = _editable(config_dir)
    if found is None or _read_record(config_dir) is None:
        return
    named = json.dumps(found[1], ensure_ascii=False)
    with contextlib.suppress(OSError):
        for path in _keys_dir(config_dir).iterdir():
            if _KEY_FILE.match(path.name) and path.name not in named and not path.is_symlink():
                with contextlib.suppress(OSError):
                    path.unlink()


# --- custom providers ----------------------------------------------------------------------------


@dataclass(frozen=True)
class Origin:
    scheme: str
    host: str
    port: int

    @property
    def shown(self) -> str:
        host = f"[{self.host}]" if ":" in self.host else self.host
        default = 443 if self.scheme == "https" else 80
        return host if self.port == default else f"{host}:{self.port}"


def origin(url: object) -> Origin | None:
    if not isinstance(url, str):
        return None
    try:
        parts = urlsplit(url)
        port = parts.port or (443 if parts.scheme == "https" else 80)
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return None
    return Origin(parts.scheme, parts.hostname.lower(), port)


def check_url(value: object) -> str:
    """An address without credentials, query or fragment, and without ``{…}`` (OpenCode would
    substitute an environment variable or a file there)."""
    url = value.strip().rstrip("/") if isinstance(value, str) else ""
    bad = not url or len(url) > MAX_URL or not url.isascii() or re.search(r"[\s{}\\?#]", url)
    if bad or _CONTROL.search(url) or origin(url) is None or urlsplit(url).username is not None:
        raise ProvidersError(
            422,
            said(
                "the base URL must be an http or https address",
                "errorsAgents.providers.baseUrlScheme",
            ),
        )
    return url


def check_key(value: object) -> str:
    key = value.strip() if isinstance(value, str) else ""
    if not _KEY.match(key) or len(key) > MAX_KEY:
        raise ProvidersError(422, said("invalid key", "errorsAgents.providers.invalidKey"))
    return key


def check_name(value: object) -> str:
    name = value.strip() if isinstance(value, str) else ""
    if not name or len(name) > MAX_NAME or re.search(r"[{}]", name) or _CONTROL.search(name):
        raise ProvidersError(422, said("invalid name", "errorsAgents.providers.invalidName"))
    return name


def custom_id(name: str) -> str:
    plain = unicodedata.normalize("NFKD", name.casefold()).encode("ascii", "ignore").decode()
    cid = re.sub(r"[^a-z0-9]+", "-", plain).strip("-")[:63].strip("-")
    if not CUSTOM_ID.match(cid):
        raise ProvidersError(
            422,
            said(
                "the name needs at least one letter or digit (a–z, 0–9)",
                "errorsAgents.providers.nameNeedsLetter",
            ),
        )
    return cid


def check_models(value: object) -> dict[str, dict]:
    """``[{id, context?, output?}]`` as the config's ``models`` map."""
    if not isinstance(value, list) or not value:
        raise ProvidersError(422, said("add at least one model", "errorsAgents.providers.addModel"))
    if len(value) > MAX_MODELS:
        raise ProvidersError(
            422,
            said(
                f"a provider can have at most {MAX_MODELS} models",
                "errorsAgents.providers.tooManyModels",
                maxModels=MAX_MODELS,
            ),
        )
    out: dict[str, dict] = {}
    for m in value:
        if not isinstance(m, dict) or not set(m) <= {"id", "context", "output"}:
            raise ProvidersError(422, said("invalid model", "errorsAgents.providers.invalidModel"))
        mid = m.get("id")
        if not isinstance(mid, str) or not MODEL_NAME.match(mid) or mid in out:
            raise ProvidersError(422, said("invalid model", "errorsAgents.providers.invalidModel"))
        entry: dict = {"name": mid, "modelID": mid}
        context, output = m.get("context"), m.get("output")
        if context is not None or output is not None:
            if not all(type(n) is int and 1 <= n <= MAX_LIMIT for n in (context, output)):
                raise ProvidersError(
                    422,
                    said(
                        f"{mid}: give both limits as whole numbers, or neither",
                        "errorsAgents.providers.bothLimits",
                        model=str(mid),
                    ),
                )
            if output >= context:
                raise ProvidersError(
                    422,
                    said(
                        f"{mid}: the longest answer must be smaller than the context",
                        "errorsAgents.providers.answerBelowContext",
                        model=str(mid),
                    ),
                )
            entry["limit"] = {"context": context, "output": output}
        out[mid] = entry
    return out


def _providers(doc: dict) -> dict | None:
    value = doc.get("providers", {})
    return value if isinstance(value, dict) else None


def _owned(record: dict[str, list[str]] | None, cid: str, entry: object) -> bool:
    return record is not None and isinstance(entry, dict) and _digest(entry) in record.get(cid, [])


def listing(config_dir: Path | None) -> tuple[list[dict], bool]:
    """``(rows, editable)``. A row BattleLab didn't write says only its name and host."""
    found = _editable(config_dir)
    if config_dir is None or found is None:
        return [], False
    entries = _providers(found[1])
    if entries is None:
        return [], False
    record = _read_record(config_dir)
    rows = []
    for cid, entry in entries.items():
        if not isinstance(entry, dict) or not isinstance(cid, str):
            continue
        settings = entry.get("settings")
        url = settings.get("baseURL") if isinstance(settings, dict) else None
        if not isinstance(url, str):
            continue  # settings for a provider OpenCode knows, not a custom one
        where = origin(url)
        row = {
            "id": cid[:64],
            "name": text(entry.get("name"), MAX_NAME) or cid[:64],
            "host": where.shown if where else None,
            "editable": _owned(record, cid, entry),
        }
        if row["editable"]:
            path = _key_path(config_dir, entry)
            row["base_url"] = url
            row["key"] = (
                "none" if path is None else "saved" if _read_key(path) is not None else "missing"
            )
            row["models"] = [
                {
                    "id": mid,
                    "context": (m.get("limit") or {}).get("context"),
                    "output": (m.get("limit") or {}).get("output"),
                }
                for mid, m in entry["models"].items()
            ]
        rows.append(row)
    return sorted(rows, key=lambda r: r["name"].lower()), record is not None


def _open(config_dir: Path | None) -> tuple[Path, Path, dict, dict, dict[str, list[str]]]:
    """Everything a write needs, read strictly, or the one refusal."""
    found = _editable(config_dir)
    entries = _providers(found[1]) if found else None
    record = _read_record(config_dir) if config_dir is not None else None
    if config_dir is None or found is None or entries is None or record is None:
        raise ProvidersError(409, said(UNEDITABLE, "errorsAgents.providers.uneditable"))
    return config_dir, found[0], found[1], entries, record


def _mine(entries: dict, record: dict[str, list[str]], cid: str) -> dict:
    if cid not in entries:
        raise ProvidersError(404, said("no such provider", "errorsAgents.providers.noSuchProvider"))
    if not _owned(record, cid, entries[cid]):
        raise ProvidersError(
            409,
            said(
                "this provider was set up by hand in OpenCode's configuration file; change it "
                "there",
                "errorsAgents.providers.setUpByHand",
            ),
        )
    return entries[cid]


def saved_key(config_dir: Path | None, cid: str, url: str) -> str | None:
    """The key saved for a provider, for use at ``url``: only at the origin it was saved for."""
    folder, _, _, entries, record = _open(config_dir)
    entry = _mine(entries, record, cid)
    path = _key_path(folder, entry)
    if path is None:
        return None
    if origin(url) != origin(entry["settings"]["baseURL"]):
        raise ProvidersError(
            422,
            said(
                "the address points to another server; enter the key for it or remove the key",
                "errorsAgents.providers.otherServer",
            ),
        )
    key = _read_key(path)
    if key is None:
        raise ProvidersError(
            422,
            said(
                "the key file is missing; enter the key again",
                "errorsAgents.providers.keyFileMissing",
            ),
        )
    return key


def _drop_default(doc: dict, cid: str, models: dict) -> None:
    """Clear a default model this provider no longer offers."""
    provider, _, name = (model_name(doc.get("model")) or "").partition("/")
    if provider == cid and name not in models:
        doc.pop("model", None)


def save(
    config_dir: Path | None,
    cid: str,
    *,
    create: bool,
    name: str,
    url: str,
    key: str | None,
    keep_key: bool,
    models: dict[str, dict],
) -> None:
    """Create or replace one provider. ``keep_key`` keeps the saved key file (same origin only)."""
    folder, path, doc, entries, record = _open(config_dir)
    if create and cid in entries:
        raise ProvidersError(
            409,
            said("a provider with this name already exists", "errorsAgents.providers.nameExists"),
        )
    old = None if create else _mine(entries, record, cid)
    settings: dict = {"baseURL": url}
    if key is not None:
        settings["apiKey"] = f"{{file:{_write_key(_make_keys_dir(folder), key)}}}"
    elif keep_key and old is not None and saved_key(folder, cid, url) is not None:
        settings["apiKey"] = old["settings"]["apiKey"]
    entry = {"name": name, "package": PACKAGE, "settings": settings, "models": models}
    new = _digest(entry)
    known = {k: v for k, v in record.items() if k in entries}
    record_path = _make_keys_dir(folder) / RECORD
    _replace(record_path, {**known, cid: [*([_digest(old)] if old else []), new]})
    _drop_default(doc, cid, models)
    doc["providers"] = {**entries, cid: entry}
    _replace(path, doc)
    _replace(record_path, {**known, cid: [new]})
    _sweep_keys(folder)


def delete(config_dir: Path | None, cid: str) -> None:
    folder, path, doc, entries, record = _open(config_dir)
    _mine(entries, record, cid)
    _drop_default(doc, cid, {})
    doc["providers"] = {k: v for k, v in entries.items() if k != cid}
    if not doc["providers"]:
        del doc["providers"]
    _replace(path, doc)
    _replace(
        _make_keys_dir(folder) / RECORD,
        {k: v for k, v in record.items() if k in entries and k != cid},
    )
    _sweep_keys(folder)


# --- the server's model list ---------------------------------------------------------------------


async def _resolve(host: str, port: int) -> list[str]:
    infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return [str(info[4][0]) for info in infos]


class _Vet(Exception):
    def __init__(self, code: str, detail: str):
        super().__init__(detail)
        self.code = code


async def vet(url: str, *, has_key: bool) -> net_vetting.Pinned:
    return await net_vetting.vet(
        url,
        resolve=_resolve,
        error=_Vet,
        policy=net_vetting.TOKEN_HTTPS_OR_LOOPBACK if has_key else net_vetting.ANY_HTTP,
    )


def _refused(exc: _Vet, host: str) -> ProvidersError:
    if exc.code == "https_required":
        return ProvidersError(
            422,
            said(
                f"{host} is another machine: a key is only sent over https (http only to this one)",
                "errorsAgents.providers.keyNeedsHttps",
                host=str(host),
            ),
        )
    if exc.code == "unreachable":
        return ProvidersError(
            502,
            said(
                f"{host} could not be found", "errorsAgents.providers.hostNotFound", host=str(host)
            ),
        )
    return ProvidersError(
        422,
        said(
            f"{host} is not an address a provider may use",
            "errorsAgents.providers.addressRefused",
            host=str(host),
        ),
    )


async def check_address(url: str, *, has_key: bool) -> None:
    """The rule at save time. A name that doesn't resolve right now is accepted unless the rule
    depends on where it leads (http with a key)."""
    where = origin(url)
    try:
        async with asyncio.timeout(LOAD_SECONDS):
            await vet(url, has_key=has_key)
    except (_Vet, TimeoutError) as exc:
        unresolved = isinstance(exc, TimeoutError) or exc.code == "unreachable"
        if unresolved and not (has_key and where.scheme == "http"):
            return
        if isinstance(exc, TimeoutError):
            raise ProvidersError(
                504,
                said(
                    f"{where.shown} could not be found in time",
                    "errorsAgents.providers.notFoundInTime",
                    host=str(where.shown),
                ),
            ) from None
        raise _refused(exc, where.shown) from None


async def _get(dest: net_vetting.Pinned, key: str | None) -> tuple[int, bytes]:
    """THE outbound call (inventoried): one GET to a vetted, pinned address the operator typed. No
    redirects, no ambient proxy, a bounded body, no prompt."""
    headers = {
        "Host": dest.host_header,
        "Accept": "application/json",
        "Accept-Encoding": "identity",
    }
    if key:
        headers["Authorization"] = f"Bearer {key}"
    async with (
        httpx.AsyncClient(
            timeout=LOAD_SECONDS, trust_env=False, follow_redirects=False, transport=_TRANSPORT
        ) as client,
        client.stream(
            "GET",
            dest.url,
            headers=headers,
            extensions={"sni_hostname": dest.sni} if dest.sni else None,
        ) as resp,
    ):
        if resp.status_code != 200:
            return resp.status_code, b""
        if resp.headers.get("content-encoding", "identity").lower() not in ("", "identity"):
            raise ValueError("compressed")
        data = bytearray()
        async for chunk in resp.aiter_bytes():
            data.extend(chunk)
            if len(data) > LOAD_BYTES:
                raise ProvidersError(
                    502,
                    said(
                        "the server's model list is too large",
                        "errorsAgents.providers.listTooLarge",
                    ),
                )
        return 200, bytes(data)


_LOADING: dict[str, int] = {}


async def fetch_models(engine: str, url: str, key: str | None) -> dict:
    """``{models: [id, …], truncated}`` from ``<url>/models``. Nothing the server wrote is
    returned except model ids that match `MODEL_NAME`."""
    if _LOADING.get(engine, 0) >= LOADS:
        raise ProvidersError(
            429,
            said(
                "model lists are already being loaded; try again in a moment",
                "errorsAgents.providers.listsLoading",
            ),
        )
    _LOADING[engine] = _LOADING.get(engine, 0) + 1
    host = origin(url).shown
    try:
        async with asyncio.timeout(LOAD_SECONDS):
            status, data = await _get(await vet(f"{url}/models", has_key=bool(key)), key)
    except _Vet as exc:
        raise _refused(exc, host) from None
    except TimeoutError:
        raise ProvidersError(
            504,
            said(
                f"{host} did not answer in time",
                "errorsAgents.providers.noAnswerInTime",
                host=str(host),
            ),
        ) from None
    except httpx.TimeoutException:
        raise ProvidersError(
            504,
            said(
                f"{host} did not answer in time",
                "errorsAgents.providers.noAnswerInTime",
                host=str(host),
            ),
        ) from None
    except httpx.HTTPError:
        raise ProvidersError(
            502,
            said(
                f"{host} could not be reached", "errorsAgents.providers.unreachable", host=str(host)
            ),
        ) from None
    except ValueError:
        raise ProvidersError(
            502,
            said(
                f"{host} did not answer with a model list",
                "errorsAgents.providers.noModelList",
                host=str(host),
            ),
        ) from None
    finally:
        _LOADING[engine] -= 1
    if status in (401, 403):
        raise ProvidersError(
            502,
            said(
                f"{host} {'refused the key' if key else 'wants a key'} ({status})",
                "errorsAgents.providers.keyRefused",
                host=str(host),
                key="refused" if key else "wants",
                status=str(status),
            ),
        )
    if status == 404:
        raise ProvidersError(
            502,
            said(
                f"{host} has no model list at this address (404)",
                "errorsAgents.providers.noListHere",
                host=str(host),
            ),
        )
    if status != 200:
        raise ProvidersError(
            502,
            said(
                f"{host} answered with an error ({status})",
                "errorsAgents.providers.answeredError",
                host=str(host),
                status=str(status),
            ),
        )
    try:
        rows = json.loads(data)
        rows = rows.get("data") if isinstance(rows, dict) else rows
    except (ValueError, RecursionError):
        rows = None
    if not isinstance(rows, list):
        raise ProvidersError(
            502,
            said(
                f"{host} did not answer with a model list",
                "errorsAgents.providers.noModelList",
                host=str(host),
            ),
        )
    ids = dict.fromkeys(
        r["id"]
        for r in rows
        if isinstance(r, dict) and isinstance(r.get("id"), str) and MODEL_NAME.match(r["id"])
    )
    return {"models": list(ids)[:LOAD_MODELS], "truncated": len(ids) > LOAD_MODELS}
