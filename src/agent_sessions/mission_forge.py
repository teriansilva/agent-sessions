"""Which forge a mission check reads, and with which credential (#2534).

Mission checks (`mission_probes`), procedure input choices (`mission_procedures`) and the mission
shelf's PR link (`mission_shelf_git`) all read a forge. They used to read the separate
**Settings → Mission checks → Forge connection** (`prefs.forge`). They now read through the
**connector** (Settings → Connectors → Forgejo / GitHub), the same one HQ reads through: one place
to configure a forge, one token, one read switch. `resolve` is the ONE resolver all three use.

**Where the origin comes from** is operator-controlled data only, never model output:

1. the checkout's ``origin`` remote host (a GitHub web host maps to the GitHub API origin), or,
2. with no checkout (or a remote with no host), the operator's pick in Settings → Mission checks
   (`pick` / `set_pick`), or the only forge connector there is.

**Then, for that origin** (the truth table in #2534):

=================================  ======================  ======================================
Connectors whose origin matches    Legacy ``prefs.forge``  Result
=================================  ======================  ======================================
exactly one, readable              any                     that connector
exactly one, not readable          any                     unknown: "read is off…". NEVER legacy
several                            any                     the pick if among them and readable;
                                                           else unknown ("choose one")
none                               enabled, same host      legacy, labelled legacy
none                               absent / other host     unknown: "no forge connector for …"
=================================  ======================  ======================================

**The credential never leaves the connector transport.** A connector choice builds a
`ConnectorForgeClient`: the existing `forge.ForgeClient` parsing and page limits, with its one
`_get` routed through `connector_http._request`, which fetches the token itself
(`store.token_for`, still called only from there) for exactly the bound generation and refuses
once read is off. So this module holds no token and cannot send one anywhere.

**Fenced on the result, not only the request.** The chosen connector's id, generation, origin and
readability are part of the probe target's digest (`Choice.fence`), and every forge-connector
mutation advances `missions.forge_revision` (the store hook, `connectors.store._mutate`), which the
settling transaction re-reads for itself. A disable, a failed re-test or an off→on cycle while a
probe is reading discards the answer; the next pass asks again.
"""

from __future__ import annotations

import asyncio
import contextlib
import re
import time
from dataclasses import dataclass
from urllib.parse import urlsplit

from . import forge as forge_mod

#: The connector adapter kinds that are forges, and the `forge.ForgeClient` kind each one speaks.
ADAPTER_KINDS: dict[str, str] = {"forgejo-api": "forgejo", "github-rest": "github"}

#: A forge whose web host (what a git remote names) differs from its API origin (what the
#: connector stores). Explicit pairs per adapter kind, never guessed from the name.
WEB_ORIGINS: dict[str, dict[str, str]] = {
    "github-rest": {
        "github.com": "https://api.github.com",
        "www.github.com": "https://api.github.com",
    },
}

#: The aggregate budget of ONE probe across every page it reads (#2534): a slow forge answering
#: each page just inside its per-request timeout must not hold a probe for minutes.
PROBE_DEADLINE_S = 20.0

#: The block in `prefs.json` holding the operator's Mission checks connector pick.
PICK_BLOCK = "mission_checks"
_ID_RE = re.compile(r"c_[0-9a-f]{12}")
#: A scp-style remote, `user@host:path` or `host:path` (no scheme, no slash before the colon).
_SCP_RE = re.compile(r"^(?:[^@/:\s]+@)?([^@/:\s]+):(?!//)")


@dataclass(frozen=True)
class Choice:
    """The forge one check reads, as resolved. Carries NO credential."""

    #: ``connector``, ``legacy`` or ``""`` (none: `reason` says why).
    source: str
    reason: str = ""
    #: The forge client kind (`forge.ForgeClient.KINDS`).
    kind: str = ""
    #: The API origin requests go to (a connector's origin, or the legacy base URL).
    origin: str = ""
    connector_id: str = ""
    generation: int = 0
    label: str = ""
    adapter: str = ""
    auth_scheme: str = ""
    #: Legacy only: the default owner for a bare repository name.
    owner: str = ""
    #: The forge's web host, for links (``git.example``; ``github.com`` for GitHub).
    web_host: str = ""

    @property
    def usable(self) -> bool:
        return self.source in ("connector", "legacy")

    def fence(self) -> str:
        """Everything that decides where a request goes and whether it may, as one string for the
        probe target's digest. A token is never part of it."""
        return "\x00".join(
            [
                self.source,
                self.reason,
                self.kind,
                self.origin,
                self.connector_id,
                str(self.generation),
                self.owner,
            ]
        )


def none(reason: str) -> Choice:
    return Choice(source="", reason=reason)


# ---- hosts ---------------------------------------------------------------------------------------


def remote_host(url: str) -> str:
    """The host a git remote names, lower-cased, or ``""`` (a local path, a file URL, garbage)."""
    url = (url or "").strip()
    if not url:
        return ""
    if "://" in url:
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https", "ssh", "git", "git+ssh", "ssh+git"):
            return ""
        return (parts.hostname or "").lower()
    m = _SCP_RE.match(url)
    return m.group(1).lower() if m else ""


def _host(origin: str) -> str:
    try:
        return (urlsplit(origin).hostname or "").lower()
    except ValueError:
        return ""


def _api_origin(adapter: str, host: str) -> str:
    """The API origin a web ``host`` stands for under ``adapter``, or ``""`` (same host)."""
    return WEB_ORIGINS.get(adapter, {}).get(host, "")


def _matches(adapter: str, origin: str, host: str) -> bool:
    mapped = _api_origin(adapter, host)
    if mapped:
        return origin.rstrip("/") == mapped
    return _host(origin) == host


def _web_host(adapter: str, origin: str) -> str:
    for web, api in WEB_ORIGINS.get(adapter, {}).items():
        if origin.rstrip("/") == api:
            return web
    return _host(origin)


# ---- the operator's pick -------------------------------------------------------------------------


def pick() -> str:
    """The connector the operator chose for Mission checks, or ``""``."""
    from . import prefs

    with contextlib.suppress(Exception):
        raw = prefs.read_block(PICK_BLOCK)
        if isinstance(raw, dict):
            v = raw.get("connector_id")
            if isinstance(v, str) and _ID_RE.fullmatch(v):
                return v
    return ""


def validate_pick_patch(raw: object) -> str | None:
    """`{connector_id}` for `POST /api/prefs` (``""`` clears). An error (→ 422) or None. The id
    must name a FORGE connector that exists now; checked again at use, never trusted."""
    if not isinstance(raw, dict) or set(raw) != {"connector_id"}:
        return "mission_checks is {connector_id}"
    v = raw["connector_id"]
    if not isinstance(v, str) or (v and not _ID_RE.fullmatch(v)):
        return "connector_id must be a connector id, or empty to clear"
    if v:
        from .connectors import manifest as manifest_mod
        from .connectors import store

        try:
            forges = _forge_instances(store.read(), manifest_mod.bundled())
        except Exception:  # noqa: BLE001
            return "the connector store can't be read"
        if not any(i["id"] == v for i, _ in forges):
            return "that is not a forge connector"
    return None


def set_pick(connector_id: str) -> str:
    """Persist the Mission checks connector pick (``""`` clears it). Advances the forge revision
    inside the byte-one fence, like every other change to which forge a check reads."""
    from . import missions, prefs, session_input

    if connector_id and not _ID_RE.fullmatch(connector_id):
        raise ValueError("not a connector id")

    def merge(raw: object) -> dict:
        block = dict(raw) if isinstance(raw, dict) else {}
        block["connector_id"] = connector_id
        return block

    with session_input.fact_transaction():
        missions.bump_forge_revision()
        prefs.mutate_block(PICK_BLOCK, merge)
        missions.bump_forge_revision()
    return connector_id


# ---- the resolver --------------------------------------------------------------------------------


def _forge_instances(doc: dict, bundled: dict) -> list[tuple[dict, object]]:
    out = []
    for inst in doc.get("instances") or []:
        m = bundled.get(inst.get("manifest_id"))
        if m is not None and m.adapter in ADAPTER_KINDS:
            out.append((inst, m))
    return out


def _why_unreadable(inst: dict, bundled: dict) -> str:
    from .connectors import store

    if not inst["enabled"]["read"]:
        return "read is off"
    if "token" not in inst["envelopes"]:
        return "it has no token"
    if not store.tested_current(inst, bundled):
        return "it needs a passing test"
    return "it can't be read now"


def _connector(inst: dict, m, bundled: dict) -> Choice:
    from .connectors import store

    where = _web_host(m.adapter, inst["origin"]) or inst["origin"]
    if not store.readable(inst, bundled):
        return none(
            f"mission checks can't read {where}: {_why_unreadable(inst, bundled)} for the "
            f"{m.label} connector (Settings → Connectors)"
        )
    return Choice(
        source="connector",
        kind=ADAPTER_KINDS[m.adapter],
        origin=inst["origin"],
        connector_id=inst["id"],
        generation=int(inst["generation"]),
        label=m.label,
        adapter=m.adapter,
        auth_scheme=m.auth_scheme,
        web_host=where,
    )


def _legacy(cfg: dict, host: str) -> Choice | None:
    if not cfg.get("enabled") or not str(cfg.get("base_url") or "").strip():
        return None
    base = str(cfg["base_url"])
    kind = str(cfg.get("kind") or "")
    adapter = {"github": "github-rest"}.get(kind, "forgejo-api")
    if host and not _matches(adapter, base, host):
        return None
    return Choice(
        source="legacy",
        kind=kind,
        origin=base,
        owner=str(cfg.get("owner") or ""),
        label="legacy connection",
        web_host=_web_host(adapter, base),
    )


def resolve(remote_url: str = "") -> Choice:
    """The forge a check about a checkout with ``remote_url`` reads (``""``: no checkout).
    Local state only, no network. Never raises: anything unreadable is a `none` with a reason."""
    from . import prefs
    from .connectors import manifest as manifest_mod
    from .connectors import store

    host = remote_host(remote_url)
    try:
        doc = store.read()
        bundled = manifest_mod.bundled()
    except Exception:  # noqa: BLE001 — an unreadable store answers nothing, and never legacy
        return none("the connector store can't be read")
    forges = _forge_instances(doc, bundled)
    cands = (
        [(i, m) for i, m in forges if _matches(m.adapter, i["origin"], host)] if host else forges
    )
    if len(cands) == 1:
        return _connector(*cands[0], bundled)
    if len(cands) > 1:
        chosen = pick()
        hit = next(((i, m) for i, m in cands if i["id"] == chosen), None)
        if hit is None:
            where = host or "your forges"
            return none(
                f"{len(cands)} connectors reach {where}: choose the one mission checks read "
                "with in Settings → Mission checks"
            )
        return _connector(*hit, bundled)
    cfg: dict = {}
    with contextlib.suppress(Exception):
        cfg = prefs.get_forge()
    legacy = _legacy(cfg, host)
    if legacy is not None:
        return legacy
    if host:
        return none(f"no forge connector for {host}: add one in Settings → Connectors")
    return none("no forge connector is set up: add one in Settings → Connectors")


# ---- the client ----------------------------------------------------------------------------------

#: What a connector refusal tells the operator, by `connector_http.ConnectorError` code. Authored
#: literals: never the reply body, never the token.
_CODE_TEXT = {
    "rejected": "forge refused the credential",
    "not_found": "forge path not found",
    "redirect": "the forge redirected — a probe does not follow redirects",
    "rate_limited": "the forge's rate limit for this token is used up for now",
    "timeout": "the forge took too long to answer",
    "unreachable": "forge unreachable",
    "too_large": "the forge answered too much",
    "stale": "the connector changed while it was being asked",
    "connector_disabled": "read is off for the connector",
    "needs_token": "the connector's token needs to be entered again",
    "store_unreadable": "the connector store can't be read",
}


class ConnectorForgeClient(forge_mod.ForgeClient):
    """`forge.ForgeClient`'s reads through a connector. It holds no token: each request goes
    through `connector_http._request`, which fetches the token for the BOUND generation and
    refuses once the connector moved on or read was switched off."""

    def __init__(self, choice: Choice, *, deadline: float) -> None:
        from . import connector_http

        super().__init__(kind=choice.kind, base_url=choice.origin, deadline=deadline)
        self._bound = connector_http.Bound(
            instance_id=choice.connector_id,
            generation=choice.generation,
            origin=choice.origin,
            auth_scheme=choice.auth_scheme,
            label=choice.label,
            adapter=choice.adapter,
        )

    def _repo_path(self, repo: str) -> str:
        if "/" not in (repo or "").strip().strip("/"):
            raise forge_mod.ForgeError("name the repository as owner/name")
        return super()._repo_path(repo)

    def _get(self, path: str, params: dict | None = None) -> object:
        from . import connector_http

        remaining = self._remaining()
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            pass
        else:  # pragma: no cover — every caller runs off the loop; refuse rather than block it
            raise forge_mod.ForgeError("a forge read cannot run on the event loop")

        async def one() -> object:
            async with asyncio.timeout(remaining):
                return await connector_http._request(self._bound, "GET", path, params)

        try:
            return asyncio.run(one())
        except TimeoutError:
            raise forge_mod.ForgeError("the forge took too long to answer") from None
        except connector_http.ConnectorError as e:
            raise forge_mod.ForgeError(
                _CODE_TEXT.get(e.code, "the forge could not be read")
            ) from None


def client_for(choice: Choice, *, deadline: float | None = None) -> forge_mod.ForgeClient | None:
    """The read client for ``choice``, or None (nothing usable). ``deadline`` (monotonic) bounds
    every page it reads together; omitted, `PROBE_DEADLINE_S` from now."""
    from . import prefs

    if deadline is None:
        deadline = time.monotonic() + PROBE_DEADLINE_S
    try:
        if choice.source == "connector":
            return ConnectorForgeClient(choice, deadline=deadline)
        if choice.source == "legacy":
            cfg: dict = {}
            with contextlib.suppress(Exception):
                cfg = prefs.get_forge()
            # The legacy token only while the configured authority is still the chosen one
            # (#897): anything else would send a credential minted for one host to another.
            same = (
                str(cfg.get("kind") or "") == choice.kind
                and str(cfg.get("base_url") or "") == choice.origin
            )
            return forge_mod.ForgeClient(
                kind=choice.kind,
                base_url=choice.origin,
                token=str(cfg.get("token") or "") if same else "",
                owner=choice.owner,
                deadline=deadline,
            )
    except forge_mod.ForgeError:
        return None
    return None


def pr_url(choice: Choice, slug: str, number: int) -> str:
    """The web link to PR ``number`` of ``slug`` on the chosen forge."""
    if choice.kind == "github":
        return f"https://{choice.web_host or 'github.com'}/{slug}/pull/{number}"
    return f"{choice.origin.rstrip('/')}/{slug}/pulls/{number}"


# ---- the Settings view ---------------------------------------------------------------------------


def status() -> dict:
    """What Settings → Mission checks shows: which connector mission checks read through, from
    LOCAL state only. ``state`` is ``ready`` / ``missing`` / ``read_off`` / ``ambiguous`` /
    ``legacy`` / ``unreadable``. Never a token; never a network test."""
    from . import prefs
    from .connectors import manifest as manifest_mod
    from .connectors import store

    try:
        doc = store.read()
        bundled = manifest_mod.bundled()
    except Exception:  # noqa: BLE001
        return {
            "state": "unreadable",
            "connectors": [],
            "pick": "",
            "no_checkout": "",
            "needs_pick": False,
            "legacy": None,
        }
    forges = _forge_instances(doc, bundled)
    chosen = pick()

    def row(inst: dict, m) -> dict:
        tested = inst.get("tested") or {}
        return {
            "id": inst["id"],
            "label": m.label,
            "host": _web_host(m.adapter, inst["origin"]),
            "login": str(tested.get("login") or "") if store.tested_current(inst, bundled) else "",
            "readable": store.readable(inst, bundled),
            "read_on": bool(inst["enabled"]["read"]),
            "tested": store.tested_current(inst, bundled),
        }

    rows = [row(i, m) for i, m in forges]
    cfg: dict = {}
    with contextlib.suppress(Exception):
        cfg = prefs.get_forge()
    legacy = None
    if cfg.get("enabled") and str(cfg.get("base_url") or "").strip():
        legacy = {
            "host": _host(str(cfg["base_url"])),
            "owner": str(cfg.get("owner") or ""),
            "token_set": bool(cfg.get("token")),
            # Shadowed: a connector reaches the same host, so the legacy connection is not read.
            "shadowed": any(
                _matches(m.adapter, i["origin"], _host(str(cfg["base_url"]))) for i, m in forges
            ),
        }
    # Per forge host: one connector is used; several need the operator's pick (the truth table).
    groups: dict[str, list[dict]] = {}
    for r in rows:
        groups.setdefault(r["host"], []).append(r)
    ambiguous = ""
    for host, group in groups.items():
        used = group[0] if len(group) == 1 else next((r for r in group if r["id"] == chosen), None)
        for r in group:
            r["used"] = r is used
        if used is None and not ambiguous:
            ambiguous = host
    # The pick is always changeable once there is more than one connector (Hermes #2537): it
    # settles a host two connectors reach, and it is the ONLY answer for a check with no
    # checkout (`resolve("")`), which has no host to match. ``no_checkout`` is the connector such
    # a check reads, ``needs_pick`` says none does because several exist and none is picked.
    ids = {r["id"] for r in rows}
    if len(rows) == 1:
        no_checkout = rows[0]["id"]
    else:
        no_checkout = chosen if chosen in ids else ""
    needs_pick = len(rows) > 1 and not no_checkout
    if not rows:
        state = "legacy" if legacy else "missing"
    elif ambiguous:
        state = "ambiguous"
    elif all(r["readable"] for r in rows if r["used"]):
        state = "ready"
    else:
        state = "read_off"
    return {
        "state": state,
        "connectors": rows,
        "pick": chosen,
        "ambiguous_host": ambiguous,
        "no_checkout": no_checkout,
        "needs_pick": needs_pick,
        "legacy": legacy,
    }
