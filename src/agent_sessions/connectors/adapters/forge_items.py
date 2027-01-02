"""One issue or pull request as it stands on a forge, and its repository's labels (#2998): what HQ
looks at right before it changes one. The same for `forgejo-api` and `github-rest`.

* ``GET …/repos/{o}/{r}/issues/{n}`` — the item alone, never its comments
* ``GET …/repos/{o}/{r}/pulls/{n}`` — a pull request: its head commit, where it goes, its state
* ``GET …/repos/{o}/{r}`` and ``…/branches/{branch}`` — how it merges, and whether a branch is there
* ``GET …/repos/{o}/{r}/labels`` and, on Forgejo, ``…/orgs/{o}/labels`` — the labels it may get
"""

from __future__ import annotations

import hashlib

from ... import connector_http
from ...connector_http import FORGE_BASES, Bound, ConnectorError
from .common import SHA_RE, seg, valid_name

LABEL_PAGES_MAX = 6


def text_version(text: str) -> str:
    """Which text an item had when HQ read it whole (`TurnConnectors.versions`)."""
    return "text " + hashlib.sha256(lines(text).encode()).hexdigest()


def lines(text: object) -> str:
    """A text with plain line ends: a forge's own editor stores ``\\r\\n``."""
    return text.replace("\r\n", "\n") if isinstance(text, str) else ""


def labels(adapter: str, rows: object) -> dict[str, int | str]:
    """``{name: what a write calls it}``: Forgejo takes ids, GitHub names."""
    key = "id" if adapter == "forgejo-api" else "name"
    want = int if key == "id" else str
    return {
        row["name"]: row[key]
        for row in (rows if isinstance(rows, list) else [])
        if isinstance(row, dict)
        and isinstance(row.get("name"), str)
        and row["name"]
        and type(row.get(key)) is want
    }


def parse(adapter: str, raw: object) -> dict:
    """``{title, text, state, labels, pull, merged}`` of a forge's answer. Raises ConnectorError."""
    if not (
        isinstance(raw, dict)
        and isinstance(raw.get("title"), str)
        and raw.get("state") in ("open", "closed")
    ):
        raise ConnectorError("bad_reply", "the forge answered something other than an issue")
    pull = raw.get("pull_request") if isinstance(raw.get("pull_request"), dict) else {}
    return {
        "title": raw["title"],
        "text": lines(raw.get("body")),
        "state": raw["state"],
        "labels": labels(adapter, raw.get("labels")),
        "pull": raw.get("pull_request") is not None,
        "merged": bool(pull.get("merged") or pull.get("merged_at")),
    }


def _repo(bound: Bound, o: str, r: str) -> str:
    if not (valid_name(o) and valid_name(r)):
        raise ConnectorError("refused", "not a repository name")
    return f"{FORGE_BASES[bound.adapter]}/repos/{seg(o)}/{seg(r)}"


async def item(bound: Bound, o: str, r: str, n: int) -> dict:
    raw = await connector_http._request(bound, "GET", f"{_repo(bound, o, r)}/issues/{int(n)}")
    return parse(bound.adapter, raw)


async def pull(bound: Bound, o: str, r: str, n: int) -> dict:
    """``{open, merged, draft, conflict, head, base}`` of a pull request: ``head`` its newest
    commit, ``base`` the branch it goes into."""
    raw = await connector_http._request(bound, "GET", f"{_repo(bound, o, r)}/pulls/{int(n)}")
    got = raw if isinstance(raw, dict) else {}
    ends = [got.get(k) if isinstance(got.get(k), dict) else {} for k in ("head", "base")]
    head, base = ends[0].get("sha"), ends[1].get("ref")
    if not (
        isinstance(head, str)
        and SHA_RE.fullmatch(head)
        and isinstance(base, str)
        and base
        and got.get("state") in ("open", "closed")
    ):
        raise ConnectorError("bad_reply", "the forge answered something other than a pull request")
    return {
        "open": got["state"] == "open",
        "merged": got.get("merged") is True,
        "draft": got.get("draft") is True,
        "conflict": got.get("mergeable") is False,
        "head": head,
        "base": base,
    }


async def repo(bound: Bound, o: str, r: str) -> dict:
    """``{default_branch, methods}``: the ways the repository lets a pull request be merged, its own
    default first. A forge that doesn't say allows them all; its answer to the merge decides."""
    raw = await connector_http._request(bound, "GET", _repo(bound, o, r))
    got = raw if isinstance(raw, dict) else {}
    flags = {
        "merge": ("allow_merge_commits", "allow_merge_commit"),
        "squash": ("allow_squash_merge",),
        "rebase": ("allow_rebase", "allow_rebase_merge"),
    }
    methods = [
        m
        for m in connector_http.FORGE_MERGE_METHODS
        if not any(got.get(flag) is False for flag in flags[m])
    ]
    methods.sort(key=lambda m: m != got.get("default_merge_style"))
    branch = got.get("default_branch")
    return {"default_branch": branch if isinstance(branch, str) else "", "methods": methods}


async def has_branch(bound: Bound, o: str, r: str, name: str) -> bool:
    try:
        await connector_http._request(bound, "GET", f"{_repo(bound, o, r)}/branches/{seg(name)}")
    except ConnectorError as e:
        if e.code == "not_found":
            return False
        raise
    return True


async def repo_labels(bound: Bound, o: str, r: str) -> tuple[dict[str, int | str], set[str]]:
    """``(every label the repository offers, those that push out others of their scope)``."""
    forgejo = bound.adapter == "forgejo-api"
    size = {"limit": 50} if forgejo else {"per_page": 100}
    paths = [f"{_repo(bound, o, r)}/labels"]
    if forgejo:
        paths.append(f"/api/v1/orgs/{seg(o)}/labels")
    out: dict[str, int | str] = {}
    exclusive: set[str] = set()
    for i, path in enumerate(paths):
        for page in range(1, LABEL_PAGES_MAX + 1):
            try:
                rows = await connector_http._request(bound, "GET", path, {**size, "page": page})
            except ConnectorError as e:
                if i and e.code in ("not_found", "rejected"):
                    break  # not an organisation, or the token may not look
                raise
            new = {k: v for k, v in labels(bound.adapter, rows).items() if k not in out}
            if not new:
                break
            out.update(new)
            exclusive |= {row["name"] for row in rows if row.get("exclusive") is True}
    return out, exclusive
