"""HQ writes to the Commander's connected Forgejo or GitHub (#2998, epic #2494): open an issue,
comment on an issue or a pull request.

**Switched by** ``kinds.FORGE_WRITE_APPROVED``. Off, the tool is not offered and refuses, and no
write gets the credential.

**Model output picks, the server resolves.** HQ names a connector by its index and the repository,
issue or pull request by a ref a connector tool returned in this conversation. It writes only the
title and the text, which the card shows in full: they are kept as the card's draft, bound to it by
their sha256. Anywhere the token may write will do, while the connector is on
(``store.forge_writable``), asked when the card is staged, when it runs, at the token fetch and
right before the request.

**One request, never repeated** (``connector_http._forge_write``). A lost answer, or anything that
goes wrong after the request may have left, is ``unconfirmed``: a forge has no key that would make a
second try harmless. BattleLab stopping meanwhile leaves the entry ``interrupted``, never run again.

**Bounded per connector:** one write at a time, and :data:`WRITES_MAX` in :data:`WRITES_WINDOW_S`,
counted in this process.

**Only for the Commander.** A turn HQ started itself writes nothing to a forge.

**The account is named** on every card and outcome: what HQ writes appears under it.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import time
from dataclasses import replace
from functools import partial
from typing import TYPE_CHECKING

from . import asgi_call, ask_store, card_text, connector_http, prompts, template_secrets
from .connectors import hq as connector_hq
from .connectors import kinds, service, store
from .connectors.adapters import github

if TYPE_CHECKING:
    from .ask_operations import Operation

log = logging.getLogger(__name__)

GROUP = "forge"
TOOL = "propose_forge"
ISSUE, COMMENT = "forge.issue", "forge.comment"
ACTIONS = {"open_issue": ISSUE, "comment": COMMENT}
#: Which row of `connector_http.FORGE_WRITES` each one is.
WRITES = {ISSUE: "issue", COMMENT: "comment"}
TITLE_MAX = 250
#: GitHub's own limit is 65,536 characters.
TEXT_MAX = 60_000
#: The model's call carries the whole text, JSON-escaped (up to 6 bytes a character).
ARGS_MAX = TEXT_MAX * 6 + 4096
WRITES_MAX = store.SEND_RATE_MAX
WRITES_WINDOW_S = store.SEND_RATE_WINDOW_S

NOT_YET = "refused: HQ can't write to {user}'s forge on this installation"
NOT_OWN = "refused: HQ writes to a forge only when {user} asks for it; suggest it to them instead"
NOT_CLEAN = "refused: the title or text looks like it holds a secret; leave it out"
#: Why nothing was written: the codes with words of their own (`cards.forge.failed`). Any other
#: reads as "refused".
FAILED_CODES = frozenset(
    {
        "forbidden", "rejected", "not_found", "issues_off", "archived", "invalid", "too_large",
        "rate_limited", "moved", "unreachable", "write_disabled", "stale", "secret_now",
    }
)  # fmt: skip


class Refused(Exception):
    def __init__(self, message: str, code: str = "bad_arguments"):
        super().__init__(message)
        self.code = code


def offered() -> bool:
    return kinds.FORGE_WRITE_APPROVED


_c = card_text.msg


# ---- the connector, as it is now ----------------------------------------------------------------


def _instance(iid: str) -> dict | None:
    return next((i for i in store.read()["instances"] if i["id"] == iid), None)


def _connection(inst: dict) -> int:
    """Which account on which forge this is: another one since makes a card out of date."""
    from .ask_operations import _digest

    login = (inst["tested"] or {}).get("login", "")
    return _digest([f"origin {inst['origin']}", f"id {login}"])


def _web(inst: dict) -> str:
    """Where the forge's own pages are: github.com for its API's origin, else the same origin."""
    origin = inst["origin"].rstrip("/")
    return github.WEB_ORIGIN if origin.lower() == github.API_ORIGIN else origin


async def facts(op: Operation, target: str, fields: dict) -> dict | None:
    """Where a card would write, read from the store now: the account, the forge, and whether HQ
    may write through it. No request is made. None when the connector is gone."""

    def read() -> dict | None:
        inst = _instance(target)
        if inst is None:
            return None
        return {
            "account": store.account_shown(inst),
            "host": connector_hq._host(_web(inst)),
            "web": _web(inst),
            "connection": _connection(inst),
            "writes": store.forge_writable(inst),
        }

    return await asyncio.to_thread(read)


def link(row: dict) -> str:
    """The page of what a settled card wrote, from its own record, or "": the number and id the
    forge confirmed, on the origin the card was bound to."""
    made, at = row.get("made"), row.get("facts") or {}
    web, repo = str(at.get("web") or ""), str((row.get("fields") or {}).get("repo") or "")
    if row.get("op") not in WRITES or not isinstance(made, dict) or not web or not repo:
        return ""
    tail = f"#issuecomment-{made['comment']}" if made["comment"] else ""
    return f"{web}/{repo}/issues/{made['number']}{tail}"


# ---- what HQ asks for ---------------------------------------------------------------------------


def _clean(*texts: str) -> bool:
    """Whether none of it holds a stored secret or looks like a credential. Blocking."""
    try:
        return all(ask_store.guard_text(t, max(len(t), 1)) == t for t in texts)
    except ask_store.StoreRefused:
        return False


def _title(value: object) -> str:
    title = value.strip() if isinstance(value, str) else ""
    if not title or len(title) > TITLE_MAX or re.search(r"[\x00-\x1f\x7f]", title):
        raise Refused(f"refused: title is one line of 1–{TITLE_MAX} characters")
    return title


def _text(value: object, *, needed: bool) -> str:
    text = value.strip() if isinstance(value, str) else ""
    if (needed and not text) or len(text) > TEXT_MAX or "\x00" in text:
        raise Refused(f"refused: text is 1–{TEXT_MAX} characters")
    return text


async def prepare(turn: connector_hq.TurnConnectors, args: dict, *, own: bool) -> dict:
    """What `propose_forge` stages: ``{op, target, title, fields, draft, index}``. ``own``: HQ
    started this turn itself. Raises ``Refused``."""
    if not offered():
        raise Refused(prompts.for_model(NOT_YET), "not_available")
    if own:
        raise Refused(prompts.for_model(NOT_OWN), "not_available")
    op_id = ACTIONS.get(args.get("action"))  # type: ignore[arg-type]
    if op_id is None:
        raise Refused(f"refused: action is one of {', '.join(ACTIONS)}")
    idx, listed = connector_hq._listed(turn, args)
    if listed["category"] != "versioning":
        raise Refused("refused: that connector is not a forge")
    _kind, at = connector_hq._ref(turn, idx, args, ("repo",) if op_id == ISSUE else ("issue",))
    repo = f"{at['o']}/{at['r']}"
    if op_id == ISSUE:
        title = _title(args.get("title"))
        fields: dict = {"repo": repo, "title": title}
        text = _text(args.get("text"), needed=False)
    else:
        title = f"{repo}#{at['n']}"
        fields = {"repo": repo, "number": int(at["n"])}
        text = _text(args.get("text"), needed=True)

    def allowed() -> bool:
        inst = _instance(listed["id"])
        return inst is not None and store.forge_writable(inst)

    if not await asyncio.to_thread(allowed):
        raise Refused(
            "refused: HQ can't write through that connector now; list again", "not_available"
        )
    if not await asyncio.to_thread(_clean, title, text):
        raise Refused(NOT_CLEAN, "credential")
    return {
        "op": op_id,
        "target": listed["id"],
        "title": title,
        "fields": fields,
        "draft": {"text": text},
        "index": idx,
    }


# ---- running it ---------------------------------------------------------------------------------

#: Per connector: the lock of its one write at a time, and when it wrote in the last window.
_BUSY: dict[str, asyncio.Lock] = {}
_WROTE: dict[str, list[float]] = {}


def _take_slot(iid: str) -> bool:
    """Count one write now, or False once the connector had its share for this window."""
    now = time.monotonic()
    recent = [t for t in _WROTE.get(iid, []) if now - t < WRITES_WINDOW_S]
    free = len(recent) < WRITES_MAX
    _WROTE[iid] = [*recent, now] if free else recent
    return free


class _NotAdmitted(Exception):
    """HQ's act is no longer allowed right before its request; nothing was sent."""


def _final_check(iid: str, bound: connector_http.Bound, connection: int, texts: tuple[str, ...]):
    """Asked at the outbound boundary, twice (`connector_http._send_once`): HQ's grant and the
    pause as they are then (none on a tap of the Commander's), the connector still on and still
    the same account, and no secret in the text by now. A refusal means nothing was sent."""
    admit = asgi_call.RUNNER_ADMIT.get()

    def check(fenced: bool) -> None:
        why = admit() if admit is not None else ""
        if why:
            raise _NotAdmitted(why)
        fence = template_secrets.registration_fence() if fenced else contextlib.nullcontext()
        with fence:
            try:
                inst = _instance(iid)
            except store.StoreUnreadable:
                inst = None
            if inst is None or not store.forge_writable(inst):
                raise connector_http.ConnectorError("write_disabled", "the connector is off")
            if inst["generation"] != bound.generation or _connection(inst) != connection:
                raise connector_http.ConnectorError("stale", "the connector changed")
            if not _clean(*texts):
                raise connector_http.ConnectorError("secret_now", "the text now holds a secret")

    return check


def _bound(iid: str, connection: int) -> connector_http.Bound:
    inst = _instance(iid)
    if inst is None or _connection(inst) != connection:
        raise connector_http.ConnectorError("stale", "the connector changed")
    return replace(service._bound(inst), for_forge=True)


def _at(facts: dict) -> dict:
    return {"account": str(facts.get("account")), "host": str(facts.get("host"))}


async def _run(op_id: str, cid, target, fields, facts, app, operator) -> dict:
    """Write it once and say how it ended."""
    from . import ask_operations as ops

    issue = op_id == ISSUE
    text = str((fields.get("_content") or {}).get("text") or "")
    body = {"title": fields["title"], "body": text} if issue else {"body": text}
    o, _, r = fields["repo"].partition("/")
    at = {"o": o, "r": r, **({} if issue else {"n": str(fields["number"])})}
    began = False
    try:
        async with _BUSY.setdefault(target, asyncio.Lock()):
            bound = await asyncio.to_thread(_bound, target, facts["connection"])
            check = _final_check(target, bound, facts["connection"], tuple(body.values()))
            if not _take_slot(target):
                return {"state": ops.PENDING, "reason": _c("cards.forge.tooMany", n=WRITES_MAX)}
            began = True
            got = await connector_http._forge_write(bound, WRITES[op_id], at, body, check)
    except _NotAdmitted as e:
        return {"state": ops.PENDING, "reason": str(e)}
    except connector_http.ConnectorError as e:  # before the request: `_bound`
        got = {"outcome": "failed", "code": e.code}
    except Exception as e:  # noqa: BLE001 — it may have left: never called "failed"
        if not began:
            raise
        log.warning("a forge write ended without an answer (%s)", type(e).__name__)
        got = {"outcome": "unconfirmed", "code": "no_answer"}
    said = {"repo": fields["repo"], **_at(facts)}
    if got["outcome"] == "failed":
        why = got["code"] if got["code"] in FAILED_CODES else "refused"
        return {"state": ops.FAILED, "outcome": _c("cards.forge.failed", why=why, **_at(facts))}
    if got["outcome"] != "sent":
        return {"state": ops.UNCONFIRMED, "outcome": _c("cards.forge.unconfirmed", **said)}
    made = int(got["message_id"])
    number = made if issue else fields["number"]
    key = "cards.forge.opened" if issue else "cards.forge.commented"
    return {
        "state": ops.DONE,
        "outcome": _c(key, number=str(number), **said),
        "made": {"number": number, "comment": 0 if issue else made},
    }


# ---- the catalog --------------------------------------------------------------------------------


def content_view(draft: dict) -> dict:
    """The text a card writes, exactly as it is sent."""
    return {"kind": "text", "text": str(draft.get("text") or "")}


def _describe(op_id: str, fields: dict, facts: dict) -> str:
    said = {"repo": fields["repo"], **_at(facts)}
    if op_id == ISSUE:
        return _c("cards.forge.issueDescribe", title=fields["title"], **said)
    return _c("cards.forge.commentDescribe", number=str(fields["number"]), **said)


def _no_route(*_a):
    raise RuntimeError("a forge operation runs its own step")


def forge_ops() -> tuple[Operation, ...]:
    from .ask_operations import Operation

    rows = (
        (ISSUE, "open_issue", "Open an issue", "Open the issue", ("repo", "title")),
        (COMMENT, "comment", "Comment on the forge", "Post it", ("repo", "number")),
    )
    return tuple(
        Operation(
            op_id, GROUP, action, label, verb, "external", "forge", fields,
            _no_route, partial(_describe, op_id), _no_route, draft=True, run=partial(_run, op_id),
        )
        for op_id, action, label, verb, fields in rows
    )  # fmt: skip
