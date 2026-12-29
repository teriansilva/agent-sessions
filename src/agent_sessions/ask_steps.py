"""HQ's step lists (#2251), read only: HQ stopped making them (#2876).

Old conversations still hold them, so they stay readable. A list that was open is shown as ended:
nothing takes it up again, and a card of it that still waits is an ordinary card. The sidecar
(`ask_store.read_steps`) holds only the lists' structure; a step's state is derived from its
cards' states in the proposal sidecar, the one source of truth for cards.
"""

from __future__ import annotations

from . import ask_store, card_text

_m = card_text.msg

#: A card state that completes its step: an operation done, a session started (it got its brief;
#: its WORK is not tracked here), a message sent.
SUCCESS = frozenset({"done", "started", "sent"})
#: Card states still in flight: nothing to derive from them yet.
IN_FLIGHT = frozenset({"pending", "deciding", "creating"})

ACTIVE, HELD, FINISHED, ENDED = "active", "held", "finished", "ended"
NOW, NEXT, DONE, STEP_HELD, SKIPPED, STEP_ENDED = "now", "next", "done", "held", "skipped", "ended"


# ---- derivation ---------------------------------------------------------------------------------


#: How many replacements of one card are followed.
CHAIN_MAX = 50


def _live(ids: list[str], rows: dict[str, dict]) -> list[str]:
    """The cards a step holds NOW: each id followed along `replaced_by` to the card that replaced
    it (#2120), so a replacement takes its slot and is never mistaken for a dismissal."""
    out: list[str] = []
    for pid in ids:
        cur, hops = pid, 0
        while hops < CHAIN_MAX:
            nxt = (rows.get(cur) or {}).get("replaced_by")
            if not nxt or (rows.get(cur) or {}).get("state") != "dismissed":
                break
            cur, hops = nxt, hops + 1
        if cur not in out:
            out.append(cur)
    return out


def _state_of(pid: str, rows: dict[str, dict]) -> str:
    row = rows.get(pid)
    return str(row.get("state")) if row is not None else "gone"


def _said(row: dict | None) -> str:
    if not row:
        return ""
    return str(row.get("outcome") or row.get("reason") or "")[: ask_store.DETAIL_MAX]


def _said_msg(row: dict | None) -> dict | None:
    """The message of the card's words `_said` quotes (#2614 L2 C), when it quotes them whole."""
    if not row:
        return None
    key = "outcome_msg" if row.get("outcome") else "reason_msg"
    said = str(row.get("outcome") or row.get("reason") or "")
    m = row.get(key)
    return m if isinstance(m, dict) and len(said) <= ask_store.DETAIL_MAX else None


def _outcome(view: dict, said: str, msg: dict | None = None) -> None:
    """A step's outcome, with the message the SPA's routes render it from (#2614 L2 C)."""
    view["outcome"] = said
    stored = msg if msg is not None else card_text.stored(said)
    if stored is not None:
        view["outcome_msg"] = stored


def derive(lst: dict, rows: dict[str, dict]) -> dict:
    """One list's view: every step's derived state, the current step, the list's status. ``rows``
    is the proposal sidecar by id. Pure."""
    steps_out: list[dict] = []
    skipped: set[str] = set()
    current: str | None = None
    status = ENDED if lst.get("ended") else FINISHED
    for n, st in enumerate(lst["steps"], start=1):
        cards = _live(st.get("cards") or [], rows)
        states = [_state_of(c, rows) for c in cards]
        view = {
            "sid": st["sid"],
            "n": n,
            "title": st["title"],
            "detail": st.get("detail") or "",
            "needs": list(st.get("needs") or []),
            "kind": st.get("kind") or "",
            "cards": cards,
            "state": NEXT,
            "reason": "",
            "outcome": "",
            "settled_at": None,
        }
        settled = [
            (rows.get(c) or {}).get("settled_at")
            for c in cards
            if isinstance((rows.get(c) or {}).get("settled_at"), int | float)
        ]
        if settled:
            view["settled_at"] = max(settled)
        if st.get("skipped"):
            view["state"] = SKIPPED
            done = sum(1 for s in states if s in SUCCESS)
            if done:
                _outcome(view, _m("cardsSteps.step.alreadyRan", done=done, total=len(cards)))
            skipped.add(st["sid"])
        elif cards and all(s in SUCCESS for s in states):
            view["state"] = DONE
            if len(cards) == 1:
                _outcome(view, _said(rows.get(cards[0])), _said_msg(rows.get(cards[0])))
            else:
                _outcome(view, _m("cardsSteps.step.allDone", total=len(cards)))
            view["started"] = all(s == "started" for s in states)
        elif lst.get("ended"):
            view["state"] = STEP_ENDED
        elif current is not None:
            view["state"] = NEXT
        else:
            current = st["sid"]
            missing = [s for s in view["needs"] if s in skipped]
            if missing:
                view["state"] = STEP_HELD
                view["reason"] = "needs_skipped"
                view["needs_skipped"] = missing
                status = HELD
            elif not cards or any(s in IN_FLIGHT or s == "unknown" for s in states):
                view["state"] = NOW
                status = ACTIVE
            else:
                view["state"] = STEP_HELD
                view["reason"] = "card"
                bad = [c for c in cards if _state_of(c, rows) not in SUCCESS]
                good = len(cards) - len(bad)
                if len(cards) > 1:
                    _outcome(
                        view,
                        _m("cardsSteps.step.partlyDone", good=good, total=len(cards), bad=len(bad)),
                    )
                elif said := _said(rows.get(bad[0])):
                    _outcome(view, said, _said_msg(rows.get(bad[0])))
                else:
                    view["outcome"] = _state_of(bad[0], rows)
                status = HELD
        view["card_states"] = {c: _state_of(c, rows) for c in cards}
        steps_out.append(view)
    return {
        "id": lst["id"],
        "revision": lst["revision"],
        "title": lst.get("title") or "",
        "status": status,
        "current": current,
        "drawn_at_turn": lst.get("drawn_at_turn"),
        "created_turn": lst.get("created_turn") or lst.get("drawn_at_turn"),
        "steps": steps_out,
    }


def _rows(cid: str) -> dict[str, dict]:
    return {r["id"]: r for r in ask_store.read_proposals(cid) if isinstance(r.get("id"), str)}


def read(cid: str) -> tuple[list[dict], list[dict]]:
    """``(stored lists, derived views)``, oldest first. Raises SidecarUnreadable. Blocking."""
    lists = ask_store.read_steps(cid)
    if not lists:
        return [], []
    rows = _rows(cid)
    views = [derive(x, rows) for x in lists]
    return lists, [
        derive({**x, "ended": True}, rows) if v["status"] in (ACTIVE, HELD) else v
        for x, v in zip(lists, views, strict=True)
    ]


def public(view: dict | None) -> dict | None:
    """The list as the client draws it. ``owed`` (HQ is about to continue) is always false, and
    no step names its cards."""
    if view is None:
        return None
    keys = ("id", "revision", "title", "status", "current", "drawn_at_turn", "created_turn")
    out = {k: view.get(k) for k in keys}
    out["steps"] = [
        {
            k: s.get(k)
            for k in (
                "sid",
                "n",
                "title",
                "detail",
                "needs",
                "state",
                "reason",
                "outcome",
                "outcome_msg",
                "cards",
                "settled_at",
                "started",
            )
        }  # fmt: skip
        for s in view["steps"]
    ]
    # A list names no card: each is drawn in its own turn, a waiting one included. (A page still
    # running a build from before #2876 hides every card a list names.)
    for step in out["steps"]:
        step["cards"] = []
    out["owed"] = False
    return out
