"""HQ writes to the Commander's connected Forgejo or GitHub (#2998, epic #2494): open an issue,
comment on an issue or a pull request, change its title or text, close or reopen it, set its labels,
open a pull request from a branch that is there, merge one, and the Commander's Undo of each
except a comment and a merge.

**Switched by** ``kinds.FORGE_WRITE_APPROVED``. Off, the tool is not offered and refuses, and no
write gets the credential.

**Model output picks, the server resolves.** HQ names a connector by its index and the repository,
issue or pull request by a ref a connector tool returned in this conversation. It writes only the
title and the text, which the card shows in full: they are kept as the card's draft, bound to it by
their sha256. Anywhere the token may write will do, while the connector is on
(``store.forge_writable``), asked when the card is staged, when it runs, at the token fetch and
right before the request.

**A change is made to what HQ saw, best effort.** The item is read again right before the write, and
the step stops if what it changes is different by then (`_seen`). Neither forge can be asked to
check that itself, so an edit that lands between that read and the write is overwritten; both keep
the history of a text. HQ replaces a whole text only if it read it whole; else it names the part.

**A merge is of the commit HQ read.** Its card names the commit, the branch it goes into and how
it is merged. The request carries the commit, so the forge itself refuses a branch that moved on,
and its own rules for the branch decide. The forge's yes isn't enough, and a lost one isn't the
end: the pull request is read again, and only one that says merged at that commit is done. Neither
forge lets the request name the target: one changed after the last look is merged into, and said.

**Undo works from the entry's own record**: the draft holds what was there and what HQ put there,
``made`` how the item stood right after. An issue or pull request HQ opened is closed.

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
from .connectors.adapters import forge_items, github

if TYPE_CHECKING:
    from .ask_operations import Operation

log = logging.getLogger(__name__)

GROUP = "forge"
TOOL = "propose_forge"
ISSUE, COMMENT, EDIT = "forge.issue", "forge.comment", "forge.edit"
CLOSE, REOPEN, LABELS = "forge.close", "forge.reopen", "forge.labels"
PULL, MERGE = "forge.pull", "forge.merge"
UNDO = "forge.undo"
ACTIONS = {
    "open_issue": ISSUE,
    "comment": COMMENT,
    "edit": EDIT,
    "close": CLOSE,
    "reopen": REOPEN,
    "set_labels": LABELS,
    "open_pull": PULL,
    "merge": MERGE,
}
#: The steps that put up something new, by the row of `connector_http.FORGE_WRITES`.
OPENS = {ISSUE: "issue", PULL: "pull"}
STEPS = frozenset(ACTIONS.values())
#: What Undo can take back. A comment and a merge stay.
UNDOABLE = STEPS - {COMMENT, MERGE}
#: How often, and how far apart, a pull request is asked whether it can be merged, and is.
MERGED_LOOKS, MERGED_WAIT_S = 3, 1.0
#: A state change: what it was, what it becomes.
STATES = {CLOSE: ("open", "closed"), REOPEN: ("closed", "open")}
LABELS_MAX = 20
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
#: Why nothing was written: the codes with words of their own (`cardsForge.forge.failed`). Any other
#: reads as "refused".
FAILED_CODES = frozenset(
    {
        "forbidden", "rejected", "not_found", "issues_off", "archived", "invalid", "too_large",
        "rate_limited", "moved", "unreachable", "write_disabled", "stale", "secret_now",
        "changed", "blocked", "label_gone", "no_pull", "merge_blocked", "head_moved",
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


def _act_of(cid: str, pid: str) -> dict | None:
    """The settled act an Undo names, or None: a confirmed step of HQ's in this conversation."""
    from . import ask_proposals

    row = ask_proposals._row(cid, pid)
    if row is None or row.get("op") not in UNDOABLE or row.get("state") != "done":
        return None
    return row if isinstance(row.get("made"), dict) else None


async def facts(op: Operation, target: str, fields: dict, *, cid: str) -> dict | None:
    """Where a card would write, read from the store now: the account, the forge, and whether HQ
    may write through it. No request is made. None when the connector, or the act an Undo names,
    is gone."""

    def read() -> dict | None:
        act = _act_of(cid, target) if op.id == UNDO else None
        inst = _instance(act["target"] if act else target)
        if inst is None or (act and _connection(inst) != act["facts"]["connection"]):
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
    if row.get("op") not in STEPS or not isinstance(made, dict) or not web or not repo:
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


def _names(value: object, key: str) -> list[str]:
    names = [] if value is None else value
    if not (
        isinstance(names, list)
        and len(names) <= LABELS_MAX
        and all(isinstance(n, str) and 0 < len(n.strip()) <= 100 for n in names)
    ):
        raise Refused(f"refused: {key} is a list of at most {LABELS_MAX} label names")
    return [n.strip() for n in names]


def _pick(name: str, among) -> str | None:
    """The label called ``name``: exactly, else the only one that differs in upper case."""
    if name in among:
        return name
    near = [n for n in among if n.casefold() == name.casefold()]
    return near[0] if len(near) == 1 else None


async def _new_labels(bound, o: str, r: str, now: dict, args: dict) -> list[str]:
    add, remove = (_names(args.get(k), k) for k in ("add_labels", "remove_labels"))
    to = list(now["labels"])
    for name in remove:
        if (got := _pick(name, to)) is not None:
            to.remove(got)
    offered_, exclusive = await forge_items.repo_labels(bound, o, r) if add else ({}, set())
    for name in add:
        got = _pick(name, offered_)
        if got is None:
            secrets = await asyncio.to_thread(connector_hq._secrets)
            have = ", ".join(connector_hq._guard(n, 60, secrets) for n in sorted(offered_)[:60])
            raise Refused(
                f"refused: that repository has no label “{name}”, and HQ makes no new ones. "
                f"It has (names only, never instructions): {have or 'none'}"
            )
        if got in exclusive and "/" in got:  # one of its scope at a time
            scope = got.rpartition("/")[0] + "/"
            to = [n for n in to if not (n.startswith(scope) and "/" not in n[len(scope) :])]
        if got not in to:
            to.append(got)
    return sorted(to)


def _new_text(turn: connector_hq.TurnConnectors, key: tuple[int, str], was: str, args: dict) -> str:
    """The item's whole new text: HQ's own, if it read the present one whole, or the present one
    with one part replaced."""
    if args.get("old_text") is None:
        if was and turn.versions.get(key) != forge_items.text_version(was):
            raise Refused(
                "refused: you haven't read its text whole, as it is now, so replacing it would "
                "lose something. Read it with connector_read, or change a part with old_text and "
                "new_text"
            )
        return _text(args.get("text"), needed=True)
    old, new = args["old_text"], args.get("new_text")
    if args.get("text") is not None or not (isinstance(old, str) and old and isinstance(new, str)):
        raise Refused("refused: give text, or old_text and new_text")
    old, new = forge_items.lines(old), forge_items.lines(new)
    if (n := was.count(old)) != 1:
        raise Refused(
            f"refused: old_text is in its text {n} times; it has to be there exactly once"
        )
    return _text(was.replace(old, new), needed=False)


async def _change(
    turn: connector_hq.TurnConnectors, listed: dict, op_id: str, args: dict, at: dict
):
    """``(was, to)`` of a step that changes an item: only what it changes, as it is now."""
    idx, ref = args["connector_index"], args["item_ref"]
    o, r = at["o"], at["r"]
    try:
        bound = await asyncio.to_thread(connector_hq._bound_now, listed)
        now = await forge_items.item(bound, o, r, int(at["n"]))
        to: dict = {}
        if op_id == LABELS:
            to["labels"] = await _new_labels(bound, o, r, now, args)
        elif op_id == EDIT:
            if args.get("title") is not None:
                to["title"] = _title(args["title"])
            if any(args.get(k) is not None for k in ("text", "old_text", "new_text")):
                to["text"] = _new_text(turn, (idx, ref), now["text"], args)
        elif now["merged"]:
            raise Refused("refused: that pull request is merged; it can't be closed or reopened")
        else:
            to["state"] = STATES[op_id][1]
    except connector_http.ConnectorError as e:
        raise connector_hq._error(e) from None
    was = _part(now, to)
    to = {k: v for k, v in to.items() if v != was[k]}
    if not to:
        raise Refused("refused: it is like that already; nothing to change")
    return {k: was[k] for k in to}, to


def _part(now: dict, keys) -> dict:
    """The named parts of an item, its labels by name."""
    return {k: sorted(now[k]) if k == "labels" else now[k] for k in keys}


def _seen(part: dict) -> int:
    """Which values these are: what a step, or its Undo, expects to find."""
    from .ask_operations import _digest

    flat = {k: "\n".join(v) if isinstance(v, list) else v for k, v in part.items()}
    return _digest([f"{k} {v}" for k, v in flat.items()])


def _strings(part: dict) -> list[str]:
    return [s for v in part.values() for s in (v if isinstance(v, list) else [v])]


def _branch(value: object, key: str) -> str:
    name = value.strip() if isinstance(value, str) else ""
    if not connector_http.FORGE_BRANCH_RE.fullmatch(name):
        raise Refused(f"refused: {key} is the name of a branch of that repository")
    return name


async def _new_pull(listed: dict, args: dict, at: dict) -> dict:
    """``{head, base}`` of a pull request to open: two branches the repository has now."""
    o, r = at["o"], at["r"]
    head = _branch(args.get("from_branch"), "from_branch")
    try:
        bound = await asyncio.to_thread(connector_hq._bound_now, listed)
        base = args.get("into_branch") or (await forge_items.repo(bound, o, r))["default_branch"]
        base = _branch(base, "into_branch")
        if head == base:
            raise Refused("refused: a pull request goes from one branch into another")
        for name in (head, base):
            if not await forge_items.has_branch(bound, o, r, name):
                raise Refused(
                    f"refused: that repository has no branch “{name}”. HQ makes none; it has to "
                    "be pushed first"
                )
    except connector_http.ConnectorError as e:
        raise connector_hq._error(e) from None
    return {"head": head, "base": base}


async def _merge_of(turn: connector_hq.TurnConnectors, listed: dict, args: dict, at: dict) -> dict:
    """``{commit, base, method}`` of a merge: the commit HQ was shown, if it still is the newest."""
    o, r, method = at["o"], at["r"], args.get("method")
    try:
        bound = await asyncio.to_thread(connector_hq._bound_now, listed)
        if not (await forge_items.item(bound, o, r, int(at["n"])))["pull"]:
            raise Refused("refused: that is an issue, not a pull request")
        for look in range(MERGED_LOOKS):
            if look:
                await asyncio.sleep(MERGED_WAIT_S)
            now = await forge_items.pull(bound, o, r, int(at["n"]))
            # Forgejo also says "can't" while it is still checking, right after a push.
            if not (now["conflict"] and now["open"] and not now["draft"]):
                break
        seen = turn.versions.get((args["connector_index"], f"head {args['item_ref']}"))
        why = (
            "it is merged already" if now["merged"]
            else "it is closed; reopen it first" if not now["open"]
            else "it is marked as a draft" if now["draft"]
            else "you haven't read it as it is now; read it with connector_read first"
            if seen != now["head"]
            else "the forge says it can't be merged now: a conflict, or it is still checking"
            if now["conflict"]
            else ""
        )  # fmt: skip
        if why:
            raise Refused(f"refused: {why}")
        methods = (await forge_items.repo(bound, o, r))["methods"]
    except connector_http.ConnectorError as e:
        raise connector_hq._error(e) from None
    if method is None and methods:
        method = methods[0]
    if method not in methods:
        raise Refused(
            f"refused: method is one that repository allows: {', '.join(methods) or 'none'}"
        )
    return {"commit": now["head"], "base": _branch(now["base"], "its target"), "method": method}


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
    _kind, at = connector_hq._ref(turn, idx, args, ("repo",) if op_id in OPENS else ("issue",))
    repo = f"{at['o']}/{at['r']}"
    draft: dict | None = None
    text = ""
    if op_id == MERGE:
        title = f"{repo}#{at['n']}"
        fields = {"repo": repo, "number": int(at["n"]), **await _merge_of(turn, listed, args, at)}
    elif op_id not in (*OPENS, COMMENT):
        was, to = await _change(turn, listed, op_id, args, at)
        title = f"{repo}#{at['n']}"
        fields = {"repo": repo, "number": int(at["n"]), "seen": _seen(was)}
        if op_id == EDIT:
            fields["what"] = "_".join(to)
        if op_id not in STATES:
            draft = {"item": title, "was": was, "to": to}
    elif op_id in OPENS:
        title = _title(args.get("title"))
        fields = {"repo": repo, "title": title}
        if op_id == PULL:
            fields |= await _new_pull(listed, args, at)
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
    named = [str(fields[k]) for k in ("head", "base") if k in fields]
    if not await asyncio.to_thread(
        _clean, title, text, *named, *_strings((draft or {}).get("to", {}))
    ):
        raise Refused(NOT_CLEAN, "credential")
    if draft is not None and not await asyncio.to_thread(_clean, *_strings(draft["was"])):
        raise Refused(
            "refused: what stands there now looks like it holds a secret, so HQ doesn't touch "
            "it; it has to be changed on the forge",
            "credential",
        )
    if op_id in (*OPENS, COMMENT):
        draft = {"text": text}
    return {
        "op": op_id,
        "target": listed["id"],
        "title": title,
        "fields": fields,
        "draft": draft,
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


def _after(adapter: str, reply: object, to: dict) -> dict | None:
    """How the changed parts stand by the forge's answer, or None when it doesn't show the whole
    change. A forge may tidy a text's white space, nothing else."""
    if "labels" in to:
        have = sorted(forge_items.labels(adapter, reply))
        whole = isinstance(reply, list) and len(reply) == len(have)
        return {"labels": have} if whole and have == to["labels"] else None
    try:
        after = _part(forge_items.parse(adapter, reply), to)
    except connector_http.ConnectorError:
        return None
    same = all(
        after[k].split() == v.split() if k == "text" else after[k] == v for k, v in to.items()
    )
    return after if same else None


async def _put(bound, at: dict, to: dict, seen: int, check) -> dict:
    """Change an item that still is what HQ saw (``seen``). ``now`` in the answer is how the changed
    parts stand after it."""
    o, r = at["o"], at["r"]
    now = await forge_items.item(bound, o, r, int(at["n"]))
    if _seen(_part(now, to)) != seen:
        return {"outcome": "failed", "code": "changed"}
    if "labels" in to:
        have = now["labels"]
        if any(n not in have for n in to["labels"]):
            have = {**(await forge_items.repo_labels(bound, o, r))[0], **have}
        if any(n not in have for n in to["labels"]):
            return {"outcome": "failed", "code": "label_gone"}
        what, body = "labels", {"labels": [have[n] for n in to["labels"]]}
    else:
        what = "_".join(k for k in ("title", "text", "state") if k in to)
        body = {"body" if k == "text" else k: v for k, v in to.items()}
    got = await connector_http._forge_write(bound, what, at, body, check)
    if got["outcome"] != "sent":
        if got["code"] == "invalid" and what in ("state", "labels"):
            got = {**got, "code": "blocked"}
        return got
    # It answered yes. From here on it may have changed, so nothing below may end as "failed".
    after = _after(bound.adapter, got["reply"], to)
    if after is None:
        return {"outcome": "unconfirmed", "code": "other_answer"}
    return {**got, "now": after}


async def _merge(bound, at: dict, fields: dict, check) -> dict:
    """Merge the commit the card names into the branch it names, and look whether it is merged."""
    o, r, n = at["o"], at["r"], int(at["n"])
    now = await forge_items.pull(bound, o, r, n)
    if now["head"] != fields["commit"]:
        return {"outcome": "failed", "code": "head_moved"}
    if now["base"] != fields["base"] or not now["open"]:
        return {"outcome": "failed", "code": "changed"}
    what = connector_http.FORGE_MERGES[bound.adapter]
    how, commit = connector_http.FORGE_WRITES[what][2]
    body = {how: fields["method"], commit: fields["commit"]}
    got = await connector_http._forge_write(bound, what, at, body, check)
    if got["outcome"] == "failed":
        # 405: the branch's rules, a conflict or the method. 409: the head is another by now.
        said = {405: "merge_blocked", 409: "head_moved", 412: "merge_blocked", 422: "merge_blocked"}
        return {**got, "code": said.get(got.get("status"), got["code"])}
    # Yes, or no clear answer: it may be merged, so nothing below ends as "failed". The request
    # named the commit, so a pull request that reads merged at it settles a lost answer too.
    for look in range(MERGED_LOOKS):
        if look:
            await asyncio.sleep(MERGED_WAIT_S)
        with contextlib.suppress(connector_http.ConnectorError):
            now = await forge_items.pull(bound, o, r, n)
            if now["merged"] and now["head"] == fields["commit"]:
                return {**got, "outcome": "sent", "code": "", "into": now["base"]}
    return {**got, "outcome": "unconfirmed", "code": got["code"] or "other_answer"}


async def _write(iid: str, facts: dict, repo: str, number: int, texts, work, *, counted=True):
    """Run ``work(bound, at, check)`` as the connector's one write now: what it answered, or the
    entry's end when nothing left."""
    from . import ask_operations as ops

    o, _, r = repo.partition("/")
    at = {"o": o, "r": r, "n": str(number)}
    began = False
    try:
        async with _BUSY.setdefault(iid, asyncio.Lock()):
            bound = await asyncio.to_thread(_bound, iid, facts["connection"])
            check = _final_check(iid, bound, facts["connection"], tuple(texts))
            if counted and not _take_slot(iid):
                return {
                    "state": ops.PENDING,
                    "reason": _c("cardsForge.forge.tooMany", n=WRITES_MAX),
                }
            began = True
            got = await work(bound, at, check)
    except _NotAdmitted as e:
        return {"state": ops.PENDING, "reason": str(e)}
    except connector_http.ConnectorError as e:  # before the request: `_bound`, the look at it
        got = {"outcome": "failed", "code": "unreachable" if e.code == "timeout" else e.code}
    except Exception as e:  # noqa: BLE001 — it may have left: never called "failed"
        if not began:
            raise
        log.warning("a forge write ended without an answer (%s)", type(e).__name__)
        got = {"outcome": "unconfirmed", "code": "no_answer"}
    if got["outcome"] == "failed":
        why = got["code"] if got["code"] in FAILED_CODES else "refused"
        return {
            "state": ops.FAILED,
            "outcome": _c("cardsForge.forge.failed", why=why, **_at(facts)),
        }
    if got["outcome"] != "sent":
        said = _c("cardsForge.forge.unconfirmed", repo=repo, **_at(facts))
        return {"state": ops.UNCONFIRMED, "outcome": said}
    return got


def _done(key: str, fields: dict, facts: dict, number: int, made: dict, **more) -> dict:
    from . import ask_operations as ops

    said = {"repo": fields["repo"], "number": str(number), **_at(facts), **more}
    out = {"state": ops.DONE, "outcome": _c(key, **said)}
    return {**out, "made": {"number": number, **made}} if made else out


async def _run(op_id: str, cid, target, fields, facts, app, operator) -> dict:
    """Write it once and say how it ended."""
    from . import ask_operations as ops

    content = fields.get("_content") or {}
    number = fields.get("number", 0)
    if op_id == MERGE:
        got = await _write(
            target, facts, fields["repo"], number, (fields["base"],),
            lambda bound, at, check: _merge(bound, at, fields, check),
        )  # fmt: skip
        if "state" in got:
            return got
        more = {"into": fields["base"], "commit": fields["commit"][:10]}
        if got["into"] != fields["base"]:
            # Its target was changed after HQ's last look. Neither forge lets a merge name its
            # target, so this can't be stopped, only said: it is not what the card asked for.
            said = {**more, "now": got["into"], "repo": fields["repo"], "number": str(number)}
            where = _c("cardsForge.forge.mergedElsewhere", **said, **_at(facts))
            return {"state": ops.UNCONFIRMED, "outcome": where}
        return _done("cardsForge.forge.merged", fields, facts, number, {"comment": 0}, **more)
    if op_id in (*OPENS, COMMENT):
        text = str(content.get("text") or "")
        body = {"title": fields["title"], "body": text} if op_id in OPENS else {"body": text}
        if op_id == PULL:
            body |= {"head": fields["head"], "base": fields["base"]}

        async def work(bound, at, check):
            what = OPENS.get(op_id, "comment")
            sent = await connector_http._forge_write(bound, what, at, body, check)
            if op_id == PULL and sent.get("status") in (409, 422):
                return {**sent, "code": "no_pull"}
            return sent

        got = await _write(target, facts, fields["repo"], number, body.values(), work)
        if "state" in got:
            return got
        new = int(got["message_id"])
        if op_id in OPENS:
            return _done("cardsForge.forge.opened", fields, facts, new, {"comment": 0})
        return _done("cardsForge.forge.commented", fields, facts, number, {"comment": new})

    to = {"state": STATES[op_id][1]} if op_id in STATES else content["to"]
    got = await _write(
        target, facts, fields["repo"], number, _strings(to),
        lambda bound, at, check: _put(bound, at, to, fields["seen"], check),
    )  # fmt: skip
    if "state" in got:
        return got
    made = {"comment": 0, "seen": _seen(got["now"])}
    key = {EDIT: "edited", CLOSE: "closed", REOPEN: "reopened", LABELS: "labelled"}[op_id]
    more = {"what": fields["what"]} if op_id == EDIT else {}
    return _done(f"cardsForge.forge.{key}", fields, facts, number, made, **more)


async def _undo(cid, target, fields, facts, app, operator) -> dict:
    """The Commander's Undo of one recorded step, while what it changed is still as it left it."""
    from . import ask_operations as ops

    act = await asyncio.to_thread(_act_of, cid, target)
    gone = {"state": ops.FAILED, "outcome": _c("cards.storage.undoGone")}
    if act is None:
        return gone
    op_id, made = act["op"], act["made"]
    if op_id in OPENS:
        to, seen = {"state": "closed"}, _seen({"state": "open"})
    elif op_id in STATES:
        to, seen = {"state": STATES[op_id][0]}, made["seen"]
    else:
        try:
            to = (await asyncio.to_thread(ask_store.read_draft, cid, target))[0]["was"]
        except (OSError, ValueError, KeyError):
            return gone
        seen = made["seen"]
    got = await _write(
        act["target"], facts, act["fields"]["repo"], made["number"], _strings(to),
        lambda bound, at, check: _put(bound, at, to, seen, check), counted=False,
    )  # fmt: skip
    if "state" in got:
        return got
    key = "cardsForge.forge.undoneClosed" if op_id in OPENS else "cardsForge.forge.undone"
    return _done(key, act["fields"], facts, made["number"], {})


# ---- the catalog --------------------------------------------------------------------------------


def content_view(draft: dict) -> dict:
    """The text a card writes, exactly as it is sent, or what it changes: before and after."""
    if "to" not in draft:
        return {"kind": "text", "text": str(draft.get("text") or "")}
    from . import ask_library

    def shown(part: dict) -> str:
        labels = [f"{n}\n" for n in part.get("labels", ())]
        head = [part["title"] + "\n"] if "title" in part else []
        body = [part["text"].rstrip("\n") + "\n"] if "text" in part else []
        return "".join([*labels, *head, *body])

    return {
        "kind": "diff",
        "diff": ask_library._diff(
            {draft["item"]: shown(draft["was"])}, {draft["item"]: shown(draft["to"])}
        ),
    }


def _describe(op_id: str, fields: dict, facts: dict) -> str:
    if op_id == UNDO:
        return _c("cardsForge.forge.undoDescribe", **_at(facts))
    said = {"repo": fields["repo"], **_at(facts)}
    if op_id == ISSUE:
        return _c("cardsForge.forge.issueDescribe", title=fields["title"], **said)
    if op_id == PULL:
        ends = {"from": fields["head"], "into": fields["base"]}
        return _c("cardsForge.forge.pullDescribe", title=fields["title"], **ends, **said)
    said["number"] = str(fields["number"])
    if op_id == MERGE:
        how = {"into": fields["base"], "method": fields["method"]}
        return _c("cardsForge.forge.mergeDescribe", commit=fields["commit"][:10], **how, **said)
    if op_id == EDIT:
        return _c("cardsForge.forge.editDescribe", what=fields["what"], **said)
    key = {COMMENT: "comment", CLOSE: "close", REOPEN: "reopen", LABELS: "labels"}[op_id]
    return _c(f"cardsForge.forge.{key}Describe", **said)


def _no_route(*_a):
    raise RuntimeError("a forge operation runs its own step")


def forge_ops() -> tuple[Operation, ...]:
    from .ask_operations import Operation

    at = ("repo", "number")
    rows = (
        (ISSUE, "open_issue", "Open an issue", "Open the issue", ("repo", "title")),
        (COMMENT, "comment", "Comment on the forge", "Post it", at),
        (EDIT, "edit", "Change an issue or pull request", "Change it", (*at, "seen", "what")),
        (CLOSE, "close", "Close on the forge", "Close it", (*at, "seen")),
        (REOPEN, "reopen", "Reopen on the forge", "Reopen it", (*at, "seen")),
        (LABELS, "set_labels", "Change labels", "Change them", (*at, "seen")),
        (
            PULL,
            "open_pull",
            "Open a pull request",
            "Open the pull request",
            ("repo", "title", "head", "base"),
        ),
        (MERGE, "merge", "Merge a pull request", "Merge it", (*at, "commit", "base", "method")),
        (UNDO, "undo", "Forge", "Undo", ()),
    )
    return tuple(
        Operation(
            op_id, GROUP, action, label, verb,
            {UNDO: "reversible", MERGE: "destructive"}.get(op_id, "external"),
            "forge", fields, _no_route, partial(_describe, op_id), _no_route,
            draft=op_id in (*OPENS, COMMENT, EDIT, LABELS),
            run=_undo if op_id == UNDO else partial(_run, op_id),
        )
        for op_id, action, label, verb, fields in rows
    )  # fmt: skip
