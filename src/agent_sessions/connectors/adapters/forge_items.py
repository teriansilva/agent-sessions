"""One issue or pull request as it stands on a forge, and its repository's labels (#2998): what HQ
looks at right before it changes one. The same for `forgejo-api` and `github-rest`.

* ``GET …/repos/{o}/{r}/issues/{n}`` — the item alone, never its comments
* ``GET …/repos/{o}/{r}/labels`` and, on Forgejo, ``…/orgs/{o}/labels`` — the labels it may get
"""

from __future__ import annotations

import hashlib

from ... import connector_http
from ...connector_http import FORGE_BASES, Bound, ConnectorError
from .common import seg, valid_name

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
    """``{title, text, state, labels, merged}`` of a forge's answer. Raises ConnectorError."""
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
        "merged": bool(pull.get("merged") or pull.get("merged_at")),
    }


def _repo(bound: Bound, o: str, r: str) -> str:
    if not (valid_name(o) and valid_name(r)):
        raise ConnectorError("refused", "not a repository name")
    return f"{FORGE_BASES[bound.adapter]}/repos/{seg(o)}/{seg(r)}"


async def item(bound: Bound, o: str, r: str, n: int) -> dict:
    raw = await connector_http._request(bound, "GET", f"{_repo(bound, o, r)}/issues/{int(n)}")
    return parse(bound.adapter, raw)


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
