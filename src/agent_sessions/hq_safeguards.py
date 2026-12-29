"""HQ's backstops: Stop, the runaway pause and the "Ask me before …" list (#2740, epic #2494).

The Commander's final direction (#2494 comment 163551, N1–N7): HQ is a console superpower. It does
things directly, with no cards and no confirm taps, and asks in plain words only when it is unsure.
What stays is silent (N6) or optional (N5), and this module is the ONE place it lives. Other lanes
(self-started turns, the messenger, calls) call it and never build a copy:

- **Stop** (:func:`stop`): one tap in the app, or a stop word on a call or in the messenger
  (:func:`is_stop_word`). It ends every running HQ turn and command, runs each lane's stop hook
  (:func:`register_stop_hook`) and pauses HQ's own work until the Commander resumes it.
- **The runaway pause** (:func:`take_act`, :func:`take_model_call`): HQ's own acts and model
  calls are counted in sliding windows (a lane's start takes :func:`take`). A loop (the same act
  again and again) or a volume spike pauses HQ and sends ONE notice. No card: a refused act tells
  HQ why, and HQ tells the Commander in words.
- **Ask me before …** (:func:`ask_before_note`): a list the Commander writes in Settings, empty by
  default. HQ's request carries it as their own words: before any listed thing, ask in plain
  words and wait for the answer. It is never a card.

**HQ's own work.** A turn whose ``via`` is not the Commander's (:data:`COMMANDER_VIAS`: typed in
the app, spoken on a call, or written in their own messenger chat) is HQ's own: a self-started
turn, a proactive pass.
Only those are counted and paused. The Commander's own requests never trip the guard, however big.

**Written only by the Commander.** One document ``<ask store>/safeguards.json`` (0600, atomic
write, one lock, compare-and-set ``revision``) holds the limits and the list. Every write route
refuses in-process requests (`asgi_call.in_process`), so HQ can never change its own backstops,
resume itself or edit the list. An unreadable document is never overwritten, and HQ's own acts are
refused while it can't be read (fail closed).
"""

from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import logging
import time
from pathlib import Path

from . import ask_store, i18n, prompts
from .atomicjson import atomic_write_json, json_write_lock
from .error_text import said

log = logging.getLogger(__name__)

#: The Commander's own turns: typed in the app, spoken on a live call, the server's continuation
#: after a card they confirmed (``card``), or written in their own Telegram chat (``telegram``,
#: #2760) or Matrix room (``matrix``, #2739): only that person in that private chat or two-person
#: room is admitted, under the same Authority as the app. Everything else is HQ's own work (a
#: self-started turn, a proactive pass, …).
COMMANDER_VIAS: frozenset[str | None] = frozenset({None, "call", "card", "telegram", "matrix"})

#: Each limit's default and window (seconds). 0 turns a limit off.
LIMITS = {
    "turns_hour": 10,
    "sends_hour": 20,
    "starts_hour": 10,
    "acts_10min": 30,
    "repeats_hour": 3,
    "model_calls_day": 400,
}
WINDOWS = {
    "turns_hour": 3600.0,
    "sends_hour": 3600.0,
    "starts_hour": 3600.0,
    "acts_10min": 600.0,
    "repeats_hour": 3600.0,
    "model_calls_day": 86400.0,
}
#: The highest limit Settings accepts. The ledger keeps this many entries per window, so every
#: accepted limit is counted exactly (#2776 review: a limit above what is kept never engaged).
LIMIT_MAX = 5_000
#: The "Ask me before …" list: at most this many items of at most this many characters.
ASK_BEFORE_MAX = 20
ASK_BEFORE_CHARS = 200

#: Said in the brand's wording style (`pause_reason()`, #2551 W4); this is the stock English.
PAUSE_REASON = i18n.t(i18n.SOURCE, "server.hq.paused", neutral=False)
UNREADABLE_REASON = "HQ's safeguards could not be read, so it does nothing on its own just now"


def pause_reason() -> str:
    """:data:`PAUSE_REASON` in the brand's wording style (#2551 W4): it is shown on the card."""
    return i18n.t(i18n.SOURCE, "server.hq.paused")


def is_pause_reason(why: str) -> bool:
    """Whether ``why`` is :func:`pause_reason` in either wording style: a reason given before the
    brand changed is still the pause."""
    return why in (PAUSE_REASON, i18n.t(i18n.SOURCE, "server.hq.paused", neutral=True))


#: Stop stopped the running work but could not record the pause (a full disk, a read-only store).
PAUSE_FAILED = (
    "HQ's running work was stopped, but the pause could not be saved, so HQ's own work may start "
    "again; tap Stop HQ again or check the disk"
)
#: What a trip says (the notice and the pause's reason). Fixed words and a number.
TRIPS = {
    "turns_hour": "HQ started {n} turns on its own in an hour",
    "sends_hour": "HQ sent {n} messages on its own in an hour",
    "starts_hour": "HQ started or messaged {n} sessions on its own in an hour",
    "acts_10min": "HQ acted on its own {n} times in 10 minutes",
    "repeats_hour": "HQ did the same thing {n} times in an hour",
    "model_calls_day": "HQ made {n} model calls on its own today",
    # More of HQ's acts in an hour than the loop check keeps (LEDGER_MAX): it can no longer tell
    # whether one repeats, so it fails closed. Only while the repeats limit is on.
    "repeats_full": "HQ acted on its own {n} times in an hour, more than its loop check can follow",
}
STOP_REASONS = {
    "app": "you stopped HQ",
    "call": "you stopped HQ on a call",
    "messenger": "you stopped HQ from a messenger",
}
#: The words that stop HQ when they are a whole message (or utterance) from the Commander.
STOP_WORDS = frozenset({"stop", "stopp", "halt", "stop hq", "cancel all"})


class SafeguardsError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def is_own(via: object) -> bool:
    """Whether a turn that arrived ``via`` is HQ's own work (not the Commander's request)."""
    return via not in COMMANDER_VIAS


def _root() -> Path:
    r = ask_store.root()
    r.mkdir(parents=True, exist_ok=True, mode=0o700)
    return r


# ---- the document --------------------------------------------------------------------------------


def path() -> Path:
    return ask_store.root() / "safeguards.json"


def defaults() -> dict:
    return {"revision": 0, "limits": dict(LIMITS), "ask_before": []}


def _whole(v: object, lo: int, hi: int) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and lo <= v <= hi


def _coerce(raw: object) -> dict:
    out = defaults()
    if not isinstance(raw, dict):
        return out
    if _whole(raw.get("revision"), 0, 2**53):
        out["revision"] = raw["revision"]
    limits = raw.get("limits")
    if isinstance(limits, dict):
        for k in LIMITS:
            v = limits.get(k)
            if _whole(v, 0, 2**53):
                # A stored limit above LIMIT_MAX (an older, wider range) is held to the most
                # this can count: stricter than asked, never off.
                out["limits"][k] = min(v, LIMIT_MAX)
    items = raw.get("ask_before")
    if isinstance(items, list):
        out["ask_before"] = [
            t for t in items if isinstance(t, str) and 0 < len(t) <= ASK_BEFORE_CHARS
        ][:ASK_BEFORE_MAX]
    return out


def _load_strict() -> dict:
    """The document, or the defaults when there is none. Raises :class:`SafeguardsError` (503)
    when it exists and can't be read: a write never replaces what it could not read."""
    try:
        data = path().read_bytes()
    except FileNotFoundError:
        return defaults()
    except OSError:
        raise SafeguardsError(
            503,
            said(
                "HQ's safeguards could not be read",
                "errorsHqSettings.safeguards.hqSafeguardsCouldRead",
            ),
        ) from None
    try:
        raw = json.loads(data)
    except ValueError:
        raise SafeguardsError(
            503,
            said(
                "HQ's safeguards could not be read",
                "errorsHqSettings.safeguards.hqSafeguardsCouldRead",
            ),
        ) from None
    if not isinstance(raw, dict):
        raise SafeguardsError(
            503,
            said(
                "HQ's safeguards could not be read",
                "errorsHqSettings.safeguards.hqSafeguardsCouldRead",
            ),
        )
    return _coerce(raw)


def load() -> dict | None:
    """The settings, or None when they can't be read. Blocking but cheap: one small file."""
    try:
        return _load_strict()
    except SafeguardsError:
        return None


def view() -> dict:
    """What Settings shows. An unreadable document is said so; the defaults are shown."""
    doc = load()
    return {
        **(doc or defaults()),
        "unreadable": doc is None,
        "limit_defaults": dict(LIMITS),
        "limit_max": LIMIT_MAX,
        "ask_before_max": ASK_BEFORE_MAX,
        "ask_before_chars": ASK_BEFORE_CHARS,
        "paused": paused(),
        "usage": usage(),
    }


def _check_item(t: object) -> str:
    if not isinstance(t, str):
        raise SafeguardsError(
            422,
            said("each Ask me before item is text", "errorsHqSettings.safeguards.eachAskMeBefore"),
        )
    t = " ".join(t.split())
    if not t or len(t) > ASK_BEFORE_CHARS:
        raise SafeguardsError(
            422,
            said(
                f"each Ask me before item is 1 to {ASK_BEFORE_CHARS} characters",
                "errorsHqSettings.safeguards.askBeforeItemLength",
                askBeforeChars=ASK_BEFORE_CHARS,
            ),
        )
    try:
        shown = ask_store.shown_text(t, ASK_BEFORE_CHARS)
    except ask_store.StoreRefused:
        raise SafeguardsError(
            503,
            said(
                "the secret check can't run just now; nothing was saved",
                "errorsHqSettings.safeguards.secretCheckRunJust",
            ),
        ) from None
    if shown != t:
        # HQ reads this list on every turn: it never carries a secret (they stay by reference).
        raise SafeguardsError(
            422,
            said(
                "an Ask me before item looks like it holds a secret",
                "errorsHqSettings.safeguards.askMeBeforeItem",
            ),
        )
    return t


def update(body: object) -> dict:
    """The Commander's write: ``{"revision"}`` plus ``limits`` (a partial map) and/or
    ``ask_before`` (the whole list). A compare-and-set on the revision under the document's lock
    (409 when stale). Raises :class:`SafeguardsError`."""
    keys = {"limits", "ask_before"}
    if not isinstance(body, dict) or set(body) - {"revision", *keys} or not set(body) & keys:
        raise SafeguardsError(
            422,
            said(
                "send revision with limits or ask_before",
                "errorsHqSettings.safeguards.sendRevisionLimitsAsk",
            ),
        )
    rev = body.get("revision")
    if not _whole(rev, 0, 2**53):
        raise SafeguardsError(
            422,
            said(
                "revision must be the revision you read",
                "errorsHqSettings.safeguards.revisionRevisionYouRead",
            ),
        )
    limits = body.get("limits")
    if "limits" in body and (
        not isinstance(limits, dict)
        or not limits
        or set(limits) - set(LIMITS)
        or any(not _whole(v, 0, LIMIT_MAX) for v in limits.values())
    ):
        raise SafeguardsError(
            422,
            said(
                f"limits maps {', '.join(LIMITS)} to whole numbers, 0 (off) to {LIMIT_MAX}",
                "errorsHqSettings.safeguards.limitsMapsWholeNumbers",
                limits=", ".join(LIMITS),
                limitMax=LIMIT_MAX,
            ),
        )
    items = None
    if "ask_before" in body:
        raw = body["ask_before"]
        if not isinstance(raw, list) or len(raw) > ASK_BEFORE_MAX:
            raise SafeguardsError(
                422,
                said(
                    f"ask_before is a list of at most {ASK_BEFORE_MAX} items",
                    "errorsHqSettings.safeguards.askBeforeListMost",
                    askBeforeMax=ASK_BEFORE_MAX,
                ),
            )
        items = []
        for t in raw:
            t = _check_item(t)
            if t not in items:
                items.append(t)
    _root()
    with json_write_lock(path()):
        cur = _load_strict()
        if cur["revision"] != rev:
            raise SafeguardsError(
                409,
                said(
                    "the safeguards were changed elsewhere; reload and save again",
                    "errorsHqSettings.safeguards.safeguardsWereChangedElsewhere",
                ),
            )
        nxt = dict(cur)
        if limits is not None:
            nxt["limits"] = {**cur["limits"], **limits}
        if items is not None:
            nxt["ask_before"] = items
        nxt["revision"] = cur["revision"] + 1
        atomic_write_json(path(), nxt, mode=0o600)
    return view()


# ---- Ask me before … (N5) ------------------------------------------------------------------------

ASK_BEFORE_HEAD = (
    "\n\n[ask_me_before — {user} asked you to check with them first before you do any of "
    "these. Before such a step, ask them in plain words, in this conversation (or on the call, or "
    "in the messenger), in one short question, and wait for their answer; then go on as they say. "
    "Never stage a card for it. Everything not on this list you just do.]\n"
)
ASK_BEFORE_UNREADABLE = (
    "\n\n[ask_me_before — {user}'s list could not be read this turn. When a step sends "
    "something to anyone outside or deletes something, ask them first in plain words.]"
)


def ask_before_note() -> str:
    """The note HQ's request carries after the Commander's words: their list as data, or why
    not. Empty when the list is empty (the request is the one it was before). Blocking, cheap."""
    doc = load()
    if doc is None:
        return prompts.for_model(ASK_BEFORE_UNREADABLE)
    if not doc["ask_before"]:
        return ""
    return prompts.for_model(ASK_BEFORE_HEAD) + "\n".join(f"- {t}" for t in doc["ask_before"])


# ---- the pause -----------------------------------------------------------------------------------
#
# One small file. While it says paused, HQ's own work does nothing: its acts are refused at the
# gate and again at the claim and the effect, its turns end at their next model call, and a lane
# that starts turns on its own starts none (it asks `paused()` first). The Commander's own requests
# still run. Only the Commander resumes, in the app. A file that exists and can't be read reads as
# paused (fail closed).


def pause_path() -> Path:
    return ask_store.root() / "safeguards-pause.json"


_UNREADABLE_PAUSE = {"at": 0.0, "reason": "the pause state could not be read", "by": "unreadable"}


def paused() -> dict | None:
    """``{"at", "reason", "by"}`` while paused, else None. Blocking but cheap."""
    try:
        raw = json.loads(pause_path().read_bytes())
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        return dict(_UNREADABLE_PAUSE)
    if not isinstance(raw, dict):
        return dict(_UNREADABLE_PAUSE)
    if raw.get("paused") is not True:
        return None
    return {
        "at": float(raw["at"]) if isinstance(raw.get("at"), int | float) else 0.0,
        "reason": str(raw.get("reason") or "")[:200],
        "by": str(raw.get("by") or "")[:20],
    }


def _pause(reason: str, by: str) -> tuple[dict, bool]:
    """Pause (idempotent). Returns the pause and whether this call started it."""
    _root()
    with json_write_lock(pause_path()):
        cur = paused()
        if cur is not None and cur["by"] != "unreadable":
            return cur, False
        rec = {"paused": True, "at": time.time(), "reason": reason[:200], "by": by}
        atomic_write_json(pause_path(), rec, mode=0o600)
    return {k: rec[k] for k in ("at", "reason", "by")}, True


def resume() -> dict:
    """The Commander resumes HQ (only from the app: the route refuses in-process calls). The
    windows start over, so the guard doesn't trip again at once on the counts that tripped it."""
    _root()
    with json_write_lock(pause_path()):
        atomic_write_json(pause_path(), {"paused": False, "at": time.time()}, mode=0o600)
    with json_write_lock(ledger_path()):
        atomic_write_json(ledger_path(), {}, mode=0o600)
    return view()


def trip(code: str, n: int) -> dict:
    """The runaway guard trips: pause, and ONE notice (only from the call that paused). The notice
    is server facts only: fixed words and a number."""
    pause, started = _pause(TRIPS[code].format(n=n), "guard")
    if started:
        _notify_pause(pause, code, n)
    return pause


#: Each trip's notice, a message of its own (#2614 L2): `TRIPS`' words, then where to resume.
TRIP_NOTICE = {
    "turns_hour": "turnsHour",
    "sends_hour": "sendsHour",
    "starts_hour": "startsHour",
    "acts_10min": "acts10min",
    "repeats_hour": "repeatsHour",
    "model_calls_day": "modelCallsDay",
    "repeats_full": "repeatsFull",
}


def _notify_pause(pause: dict, code: str, n: int) -> None:
    try:
        from . import notifications
        from .notify_text import msg

        rec = notifications.add(
            title=msg("notifications.hqSafeguards.paused"),
            project="",
            session_id="",
            engine="hq",
            reason=msg(f"notifications.hqSafeguards.{TRIP_NOTICE[code]}", n=n),
            action_id=f"hq-pause:{int(pause['at'])}",
            once=True,
            # #2745: HQ stopped acting on its own until the Commander resumes it.
            category="hq",
            priority="problem",
        )
        if rec is not None and notifications.list_subscriptions():
            notifications.fanout(rec)
    except Exception:  # noqa: BLE001 — the pause holds whether or not the notice went out
        log.warning("hq safeguards: the pause notice was not written", exc_info=True)


# ---- Stop (N6) -----------------------------------------------------------------------------------

_STOP_HOOKS: list = []


def is_stop_word(text: object) -> bool:
    """Whether a message or utterance from the Commander is the stop word: the whole of it, case
    and surrounding punctuation ignored. The messenger and call lanes then call ``stop``."""
    if not isinstance(text, str) or len(text) > 40:
        return False
    return " ".join(text.strip().strip("!.").split()).lower() in STOP_WORDS


def register_stop_hook(fn) -> None:
    """A lane's own "stop what you are doing" (a self-started loop, a proactive sweep). Called by
    :func:`stop`; sync or async; its failure never stops the rest."""
    if fn not in _STOP_HOOKS:
        _STOP_HOOKS.append(fn)


async def stop(by: str = "app") -> dict:
    """One tap or the stop word: pause HQ's own work, run every lane's stop hook, and stop every
    HQ turn and command (`ask_orchestrator.stop_all`). Idempotent. Recording the pause can fail
    (a full disk, a read-only store): the running work is stopped all the same, and the answer
    says the pause was not recorded (``paused: None``, ``pause_failed: True``)."""
    try:
        pause, _ = await asyncio.to_thread(_pause, STOP_REASONS.get(by, STOP_REASONS["app"]), by)
    except Exception:  # noqa: BLE001
        log.warning("hq safeguards: Stop could not record the pause", exc_info=True)
        pause = None
    for fn in list(_STOP_HOOKS):
        try:
            out = fn()
            if inspect.isawaitable(out):
                await out
        except Exception:  # noqa: BLE001
            log.warning("hq safeguards: a stop hook failed", exc_info=True)
    from . import ask_orchestrator

    done = await ask_orchestrator.stop_all()
    return {"paused": pause, "pause_failed": pause is None, **done}


# ---- the runaway guard ---------------------------------------------------------------------------
#
# A ledger of what HQ did on its own: timestamps per window and the digests of its acts in the last
# hour. Counted at the gate (an act that then fails to claim still counts: only ever stricter). Its
# own file, so counting never moves the settings' revision. Unreadable reads as empty: the counts
# only ever pause, so starting them over loses no protection beyond one window.

LEDGER_MAX = LIMIT_MAX


def ledger_path() -> Path:
    return ask_store.root() / "safeguards-ledger.json"


def _ledger(now: float) -> dict:
    try:
        raw = json.loads(ledger_path().read_bytes())
    except (OSError, ValueError):
        raw = {}
    raw = raw if isinstance(raw, dict) else {}
    out: dict = {}
    for k, w in WINDOWS.items():
        v = raw.get(k)
        if k == "repeats_hour":
            out[k] = [
                p
                for p in (v if isinstance(v, list) else [])
                if isinstance(p, list)
                and len(p) == 2
                and isinstance(p[0], int | float)
                and isinstance(p[1], str)
                and now - p[0] < w
            ][-LEDGER_MAX:]
        else:
            out[k] = [
                float(t)
                for t in (v if isinstance(v, list) else [])
                if isinstance(t, int | float) and now - t < w
            ][-LEDGER_MAX:]
    return out


#: What makes two acts "the same act" for the loop check: their content, never their card id.
_CONTENT_KEYS = (
    "kind", "op", "target", "fields", "recipient", "instance_id", "text", "action", "command",
    "cwd", "path", "content", "engine", "project_id", "brief", "files",
)  # fmt: skip


def act_digest(row: dict) -> str:
    body = {k: row.get(k) for k in _CONTENT_KEYS if k in row}
    raw = json.dumps(body, sort_keys=True, ensure_ascii=False, default=str)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _window_of(row: dict) -> str | None:
    kind = row.get("kind")
    if kind == "message":
        return "sends_hour"
    if kind == "session" or (kind == "operation" and row.get("op") == "session.send"):
        return "starts_hour"
    return None


def take_act(row: dict, via: object) -> str:
    """Count one of HQ's acts at the gate: empty when it may go on, else why not (said to HQ,
    which tells the Commander; no card is made for it). The Commander's own requests are never
    counted. Over a limit the guard trips: HQ pauses and one notice goes out. Blocking, cheap."""
    if not is_own(via):
        return ""
    if paused() is not None:
        return pause_reason()
    settings = load()
    if settings is None:
        return UNREADABLE_REASON
    limits = settings["limits"]
    now = time.time()
    d = act_digest(row)
    _root()
    with json_write_lock(ledger_path()):
        led = _ledger(now)
        counts = {"acts_10min": len(led["acts_10min"]) + 1}
        counts["repeats_hour"] = 1 + sum(1 for p in led["repeats_hour"] if p[1] == d)
        w = _window_of(row)
        if w is not None:
            counts[w] = len(led[w]) + 1
        over = next((k for k, n in counts.items() if limits[k] and n > limits[k]), None)
        if over is None and limits["repeats_hour"] and len(led["repeats_hour"]) >= LEDGER_MAX:
            # The next entry would push out an act still in its hour: fail closed.
            over, counts["repeats_full"] = "repeats_full", len(led["repeats_hour"]) + 1
        if over is None:
            led["acts_10min"].append(now)
            led["repeats_hour"].append([now, d])
            if w is not None:
                led[w].append(now)
            atomic_write_json(ledger_path(), led, mode=0o600)
    if over is not None:
        return trip(over, counts[over] - 1)["reason"] + ", so it paused itself"
    return ""


#: Budgets a lane takes by kind before it starts something (:func:`take`), and the limit each
#: reads. A self-started turn (#2726) takes ``turn`` before it starts.
KINDS = {"turn": "turns_hour"}
KIND_REASONS = {"turn": "HQ already started {n} turns on its own in the last hour, its limit"}


def take(kind: str, ctx: object | None = None) -> str:
    """A lane's budget before it starts something of HQ's own (``kind`` in :data:`KINDS`): empty
    when it may go ahead (one slot taken), else why not, and nothing is taken. Over the limit it
    HOLDS: the lane says so itself, so this neither pauses nor notifies. Paused, the settings
    unreadable or an unknown kind: held too (fail closed, never an allow stub). Blocking, cheap."""
    window = KINDS.get(kind) if isinstance(kind, str) else None
    if window is None:
        return f"HQ has no limit called {kind!r}, so it holds"
    if paused() is not None:
        return pause_reason()
    settings = load()
    if settings is None:
        return UNREADABLE_REASON
    cap = settings["limits"][window]
    now = time.time()
    _root()
    with json_write_lock(ledger_path()):
        led = _ledger(now)
        if cap and len(led[window]) >= cap:
            return KIND_REASONS[kind].format(n=cap)
        led[window].append(now)
        atomic_write_json(ledger_path(), led, mode=0o600)
    return ""


def take_model_call(via: object, *, spare: bool = False) -> str:
    """One model call of HQ's own turn: empty when it may go on, else why not (paused, the day's
    limit reached, or the settings unreadable). The Commander's own turns are never counted.
    ``spare``: a request the turn can do without (HQ's second model). It counts the same, but at
    the limit it is only not made: HQ pauses when a call it needs is refused. Blocking but
    cheap."""
    if not is_own(via):
        return ""
    if paused() is not None:
        return pause_reason()
    settings = load()
    if settings is None:
        return UNREADABLE_REASON
    cap = settings["limits"]["model_calls_day"]
    now = time.time()
    _root()
    with json_write_lock(ledger_path()):
        led = _ledger(now)
        n = len(led["model_calls_day"])
        if not cap or n < cap:
            led["model_calls_day"].append(now)
            atomic_write_json(ledger_path(), led, mode=0o600)
            return ""
    if spare:
        return "HQ's model calls for today are used up"
    return trip("model_calls_day", n)["reason"] + ", so it paused itself"


def admits(record: dict | None) -> str:
    """At the claim and immediately before every effect (`hq_acts.Act.admits`): empty unless the
    act is HQ's own and HQ is paused now. Synchronous and cheap, no await."""
    if not isinstance(record, dict) or not is_own(record.get("via")):
        return ""
    return pause_reason() if paused() is not None else ""


def usage() -> dict:
    """What Settings shows next to each limit: the count in its window now."""
    led = _ledger(time.time())
    out = {k: len(v) for k, v in led.items() if k != "repeats_hour"}
    digests = [p[1] for p in led["repeats_hour"]]
    out["repeats_hour"] = max((digests.count(x) for x in set(digests)), default=0)
    return out
