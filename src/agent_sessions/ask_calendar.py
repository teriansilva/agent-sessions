"""HQ writes into the Commander's calendar and address book (#2881, epic #2494 P8): add or change an
appointment, mark one as cancelled, add or change a contact, and the Commander's Undo of each.

**Approved on #2881** (``kinds.CALENDAR_WRITE_APPROVED``). Switched off there, the tool is not
offered and refuses, and no write gets the credential (`store.collection_open`).

**Model output picks, the server resolves.** HQ names a connector by its index, a calendar or an
entry by a ref a tool returned in THIS turn. A change is made to the version HQ was shown, or not
at all, and only to the fields HQ names.

**Never anyone's invitation.** There is no field for guests, an entry with guests or an organiser
is refused, and the transport looks at the final bytes once more (`pim_text.check_outgoing`): the
server would mail those people.

**Undo works from the entry's own record** (``made``) and the kept entry beside the conversation
(`ask_store.keep_entry`), which is on disk before a change leaves. A change is put back; what HQ
added is deleted, the one delete there is, and only in the version HQ made. Nothing HQ says
reaches it.

**After mail**, in a turn HQ started itself, HQ may only add an appointment, to a calendar nobody
else sees (`hq_mail_limit`): read when the step is staged and again right before the write.
"""

from __future__ import annotations

import asyncio
import json
import re
import uuid
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from functools import partial
from typing import TYPE_CHECKING

from . import asgi_call, ask_storage, ask_store, card_text, connector_http, pim_text, prompts
from .ask_storage import _LOST, Refused, _connection, _gate, _instance, _NotAdmitted, _settle
from .connectors import hq as connector_hq
from .connectors import hq_calendar, kinds, store
from .connectors.adapters import caldav

if TYPE_CHECKING:
    from .ask_operations import Operation

GROUP = "calendar"
TOOL = "propose_calendar"
READ_TOOL = "calendar_events"
ADD, CHANGE, CANCEL = "calendar.add", "calendar.change", "calendar.cancel"
CONTACT_ADD, CONTACT_CHANGE = "calendar.contact_add", "calendar.contact_change"
UNDO = "calendar.undo"
ACTIONS = {
    "add_appointment": ADD,
    "change_appointment": CHANGE,
    "cancel_appointment": CANCEL,
    "add_contact": CONTACT_ADD,
    "change_contact": CONTACT_CHANGE,
}
STEPS = frozenset(ACTIONS.values())
#: What a stored entry's title and values hold (`ask_store`); a longer one is refused, never cut.
TITLE_MAX, PLACE_MAX, NOTES_MAX = 100, 200, 400
SHOWN_MAX = 40
ADDRESS = ("street", "postcode", "city", "country")
_c = card_text.msg

NOT_YET = "refused: HQ can't change {user}'s calendar on this installation"
SHARED_SAID = (
    "refused: this conversation has read mail, or appointments or contacts someone else can write, "
    "so in a turn you started yourself you may add an appointment only to a calendar "
    "nobody else sees, and this one is shared or can't be checked. Ask {user}"
)


def offered() -> bool:
    return kinds.CALENDAR_APPROVED and kinds.CALENDAR_WRITE_APPROVED


def reads() -> bool:
    return kinds.CALENDAR_APPROVED


# ---- time ---------------------------------------------------------------------------------------


def _date(value: object, what: str) -> date:
    try:
        if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d\d-\d\d", value):
            raise ValueError
        got = date.fromisoformat(value)
        if not 1970 <= got.year <= 2200:
            raise ValueError
        return got
    except ValueError:
        raise Refused(f"refused: {what} is a day as YYYY-MM-DD") from None


def _clock(value: object, what: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", value):
        raise Refused(f"refused: {what} is a time as HH:MM (24 hours)")
    return value


def _time(args: dict) -> str:
    """The time a step is for, as its entry keeps it: ``<day>/<last day>`` or ``<day>T<HH:MM>/
    <day>T<HH:MM>@<zone>``, in local time as HQ and the Commander say it."""
    first = _date(args.get("date"), "date")
    last = first if args.get("end_date") is None else _date(args["end_date"], "end_date")
    if args.get("start_time") is None and args.get("end_time") is None:
        if args.get("all_day") is not True:
            raise Refused("refused: give start_time and end_time, or all_day: true")
        said = f"{first}/{last}"
    else:
        if args.get("all_day"):
            raise Refused("refused: all_day has no start_time or end_time")
        zone = args.get("time_zone") or hq_calendar.default_zone()
        if not isinstance(zone, str):
            raise Refused("refused: time_zone is a name such as Europe/Berlin")
        start = _clock(args.get("start_time"), "start_time")
        said = f"{first}T{start}/{last}T{_clock(args.get('end_time'), 'end_time')}@{zone}"
    span(said)
    return said


def span(said: str) -> tuple[pim_text.When, pim_text.When]:
    """The start and end :func:`_time` wrote. One the clocks skip or repeat is refused."""
    period, _, zone = said.partition("@")
    a, _, b = period.partition("/")
    if not zone:
        first, last = date.fromisoformat(a), date.fromisoformat(b)
        start, end = pim_text.When(day=first), pim_text.When(day=last + timedelta(days=1))
    else:
        tz = pim_text.zone(zone)

        def at(text: str) -> pim_text.When:
            day, _, clock = text.partition("T")
            hour, minute = clock.split(":")
            return pim_text.When(
                at=pim_text.instant(date.fromisoformat(day), int(hour), int(minute), tz), zone=zone
            )

        start, end = at(a), at(b)
    pim_text._span(start, end)
    return start, end


def said_time(said: str) -> str:
    """``Thu, 24 Dec 2026, 15:00 to 15:30 (Europe/Berlin)``."""
    period, _, zone = said.partition("@")
    a, _, b = period.partition("/")
    (d1, _, t1), (d2, _, t2) = a.partition("T"), b.partition("T")

    def day(text: str) -> str:
        d = date.fromisoformat(text)
        return f"{d:%a}, {d.day} {d:%b %Y}"

    if not zone:
        return f"{day(d1)}, all day" if d1 == d2 else f"{day(d1)} to {day(d2)}, all day"
    if d1 == d2:
        return f"{day(d1)}, {t1} to {t2} ({zone})"
    return f"{day(d1)}, {t1} to {day(d2)}, {t2} ({zone})"


def _as_kept(e: dict) -> str:
    """An entry's present time in :func:`_time`'s form, for "was …"; "" when it has none we know."""
    start, end = e["start"], e["end"]
    if start.day is not None and end is not None and end.day is not None:
        return f"{start.day}/{end.day - timedelta(days=1)}"
    if start.floating or end is None or end.at is None:
        return ""
    zone = hq_calendar.default_zone() if start.zone == "UTC" else start.zone
    tz = pim_text.zone(zone)
    return f"{start.at.astimezone(tz):%Y-%m-%dT%H:%M}/{end.at.astimezone(tz):%Y-%m-%dT%H:%M}@{zone}"


# ---- what HQ asks for ---------------------------------------------------------------------------


def _text(args: dict, key: str, most: int, *, lines: bool = False) -> str:
    value = args.get(key)
    if not isinstance(value, str) or len(value) > most:
        raise Refused(f"refused: {key} is text of at most {most} characters")
    return pim_text.clean(value, most, lines=lines)


def _given(args: dict, *names: str) -> dict:
    return {k: args[k] for k in names if args.get(k) is not None}


def _version(etag: str) -> int:
    from .ask_operations import _digest

    return _digest([f"tag {etag}"])


def _address(args: dict) -> str:
    """An address as the entry keeps it: JSON of its four parts, or ""."""
    parts = {k: _text(args, k, 100) for k in _given(args, *ADDRESS)}
    return json.dumps(parts, ensure_ascii=False) if any(parts.values()) else ""


def _contact_fields(fields: dict) -> list[tuple[str, object]]:
    out: list[tuple[str, object]] = [(k, fields[k]) for k in ("phone", "email") if fields.get(k)]
    if fields.get("address"):
        out.append(("address", json.loads(fields["address"])))
    if fields.get("note"):
        out.append(("note", fields["note"]))
    return out


def _edit(op_id: str, fields: dict, now: datetime):
    """The change ``fields`` ask for, as a function of the entry's bytes."""

    def edit(raw: bytes) -> bytes:
        if op_id == CONTACT_CHANGE:
            value = fields["value"]
            c = {
                "field": fields["field"],
                "new": json.loads(value) if fields["field"] == "address" else value,
            }
            return pim_text.change_contact(raw, [{**c, **_given(fields, "old")}], now)
        if op_id == CANCEL:
            return pim_text.change_event(raw, now, cancelled=True)
        changes: dict = _given(fields, "place", "notes")
        if fields.get("title") is not None:
            changes["title"] = fields["title"]
        if fields.get("time"):
            changes["start"], changes["end"] = span(fields["time"])
        return pim_text.change_event(raw, now, **changes)

    return edit


def _new(op_id: str, fields: dict, now: datetime) -> bytes:
    uid = fields["entry"].rpartition(".")[0]
    if op_id == CONTACT_ADD:
        return pim_text.new_contact(uid, fields["title"], _contact_fields(fields), now)
    start, end = span(fields["time"])
    return pim_text.new_event(
        uid, fields["title"], start, end, now, fields.get("place", ""), fields.get("notes", "")
    )


async def _now(turn, idx: int, listed: dict, ref: str, path: str) -> tuple[dict, str, str]:
    """The entry a ref names as it is now, only in the version HQ was shown."""
    root, name = hq_calendar.collection_of(path)
    try:
        bound = replace(await asyncio.to_thread(connector_hq._bound_now, listed), collection=root)
        got = await caldav.read_entry(bound, name)
    except connector_http.ConnectorError as e:
        raise connector_hq._error(e) from None
    if got is None:
        raise Refused("refused: it isn't there any more", "not_available")
    if not got["etag"] or got["etag"] != turn.versions.get((idx, ref)):
        raise Refused("refused: it changed since you read it; read it again", "stale")
    return got, root, name


async def _alone(listed: dict, root: str) -> bool:
    try:
        bound = await asyncio.to_thread(connector_hq._bound_now, listed)
        return await caldav.private(replace(bound, collection=root))
    except (connector_http.ConnectorError, connector_hq.Refused):
        return False


async def prepare(turn, args: dict, limited: bool) -> dict:
    """What `propose_calendar` stages: ``{op, target, title, fields}``. ``limited`` is whether the
    mail limit applies to this turn now. Raises ``Refused``."""
    if not offered():
        raise Refused(prompts.for_model(NOT_YET), "not_available")
    op_id = ACTIONS.get(args.get("action"))  # type: ignore[arg-type]
    if op_id is None:
        raise Refused(f"refused: action is one of {', '.join(ACTIONS)}")
    try:
        return await _prepared(turn, args, limited, op_id)
    except pim_text.Unsupported as e:
        raise Refused(f"refused: {e}", e.code) from None


async def _prepared(turn, args: dict, limited: bool, op_id: str) -> dict:
    idx, listed = connector_hq._listed(turn, args)
    if listed["category"] != "calendar":
        raise Refused("refused: that connector has no calendar")
    contact = op_id in (CONTACT_ADD, CONTACT_CHANGE)
    now = datetime.now(UTC)
    fields: dict
    if op_id in (ADD, CONTACT_ADD):
        _k, p = connector_hq._ref(turn, idx, {"item_ref": args.get("into_ref")}, ("cal",))
        root = p["path"]
        if root.startswith("books/") != contact:
            raise Refused(
                "refused: into_ref is a calendar for an appointment and an address book for a "
                "contact"
            )
        title = _text(args, "name" if contact else "title", TITLE_MAX)
        fields = {
            "path": root,
            "entry": f"{uuid.uuid4()}.{'vcf' if contact else 'ics'}",
            "title": title,
        }
        if contact:
            for key, most in (("phone", 40), ("email", 200), ("note", NOTES_MAX)):
                if args.get(key) is not None:
                    fields[key] = _text(args, key, most, lines=key == "note")
            if address := _address(args):
                fields["address"] = address
            if len(fields) == 3:
                raise Refused("refused: a contact needs a phone, an email, an address or a note")
        else:
            fields["time"] = _time(args)
            for key, most in (("place", PLACE_MAX), ("notes", NOTES_MAX)):
                if args.get(key) is not None:
                    fields[key] = _text(args, key, most, lines=key == "notes")
        _new(op_id, fields, now)  # refused in words here, not on the line later
        if limited and not contact:
            if not await _alone(listed, root):
                raise Refused(prompts.for_model(SHARED_SAID), "mail_limit")
            fields["alone"] = True
    else:
        ref = args.get("item_ref")
        _k, p = connector_hq._ref(turn, idx, args, ("contact",) if contact else ("event",))
        got, root, name = await _now(turn, idx, listed, str(ref), p["path"])
        fields = {"path": root, "entry": name, "version": _version(got["etag"])}
        doc = pim_text.parse(got["raw"])
        if contact:
            title = pim_text.contact(doc)["name"]
            field = args.get("field")
            if field not in pim_text.CONTACT_FIELDS:
                raise Refused(
                    f"refused: field is one of {', '.join(pim_text.CONTACT_FIELDS)}", "bad_field"
                )
            fields["field"] = field
            if field == "address":
                fields["value"] = _address(args)
                if not fields["value"]:
                    raise Refused("refused: an address needs street, postcode, city or country")
            else:
                fields["value"] = _text(args, "value", NOTES_MAX, lines=field == "note")
            if args.get("old_value") is not None:
                fields["old"] = _text(args, "old_value", NOTES_MAX, lines=True)
        else:
            rows = pim_text.events(doc)
            title = rows[0]["title"] if rows else ""
            if op_id == CHANGE:
                if args.get("title") is not None:
                    fields["title"] = _text(args, "title", TITLE_MAX)
                if _given(args, "date", "end_date", "start_time", "end_time", "all_day"):
                    fields["time"] = _time(args)
                    if rows and (was := _as_kept(rows[0])):
                        fields["was"] = was
                for key, most in (("place", PLACE_MAX), ("notes", NOTES_MAX)):
                    if args.get(key) is not None:
                        fields[key] = _text(args, key, most, lines=key == "notes")
                if len(fields) == 3:
                    raise Refused("refused: name what changes: title, time, place or notes")
        _edit(op_id, fields, now)(got["raw"])

    def allowed() -> bool:
        return root in {r["path"] for r in hq_calendar.open_now(listed["id"], write=True)}

    if not await asyncio.to_thread(allowed):
        raise Refused(
            prompts.for_model(
                "refused: {user} lets HQ read that, not change it (you_may_change_it in "
                "list_connectors). He chooses in Settings"
            ),
            "not_chosen",
        )
    title = pim_text.clean(title, pim_text.TITLE_MAX) or "(no title)"
    return {
        "op": op_id,
        "target": listed["id"],
        "title": title if len(title) <= TITLE_MAX else title[: TITLE_MAX - 1] + "…",
        "fields": fields,
        "index": idx,
        "ref": f"{'contact' if contact else 'event'}:{root}/{fields['entry']}",
    }


# ---- the connector, as it is now ----------------------------------------------------------------


def _act_of(cid: str, pid: str) -> dict | None:
    """The settled act an Undo names, or None: a confirmed step of HQ's in this conversation."""
    from . import ask_proposals

    row = ask_proposals._row(cid, pid)
    if row is None or row.get("op") not in STEPS or row.get("state") != "done":
        return None
    return row if isinstance(row.get("made"), dict) else None


def _place(inst: dict, path: str) -> dict:
    row = next((r for r in inst.get("collections") or [] if r["path"] == path), None)
    return {
        "account": store.account_shown(inst),
        "host": connector_hq._host(inst["origin"]),
        "connection": _connection(inst),
        "picked": store.collection_open(inst, path, write=True),
        "calendar": (row or {}).get("name", ""),
    }


async def facts(op: Operation, target: str, fields: dict, *, cid: str) -> dict | None:
    """Where an entry would write, read from the store now. No request is made. None when the
    connector, or the act an Undo names, is gone."""

    def read() -> dict | None:
        if op.id != UNDO:
            inst = _instance(target)
            return None if inst is None else _place(inst, fields["path"])
        act = _act_of(cid, target)
        inst = _instance(act["target"]) if act is not None else None
        if inst is None or _connection(inst) != act["made"]["connection"]:
            return None
        return _place(inst, act["made"]["path"])

    return await asyncio.to_thread(read)


# ---- running it ---------------------------------------------------------------------------------


def _bound(iid: str, connection: int, path: str) -> connector_http.Bound:
    return replace(ask_storage._bound(iid, connection), collection=path)


def _asked(alone: bool = False):
    """What is asked before a write: for a step the mail limit allows only on a calendar nobody else
    sees, whether that is so; then, right before the request goes (`connector_http._write_once`),
    HQ's grant, the pause and the mail limit."""
    admit = _gate()
    acting = asgi_call.RUNNER_ADMIT.get() is not None

    async def gate(bound: connector_http.Bound):
        if alone and acting and not await caldav.private(bound):
            raise _NotAdmitted("the calendar is shared now, or that can't be checked")
        return admit

    return gate


def _made(out: dict, facts: dict, fields: dict, *, added: bool) -> dict:
    """The entry's record Undo works from; none unless the server confirmed the step."""
    got = out.pop("got", None)
    if got and got.get("etag"):
        out["made"] = {
            "path": fields["path"],
            "entry": fields["entry"],
            "etag": got["etag"],
            "added": added,
            "connection": facts["connection"],
        }
    return out


async def _add(op_id: str, cid, target, fields, facts, app, operator) -> dict:
    gate, now = _asked(bool(fields.get("alone"))), datetime.now(UTC)

    async def work():
        raw = _new(op_id, fields, now)
        await asyncio.to_thread(_keep, cid, fields["_pid"], raw)
        bound = await asyncio.to_thread(_bound, target, facts["connection"], fields["path"])
        return await caldav.add(bound, fields["entry"], raw, gate=gate)

    if op_id == ADD:
        # Its time is said in English (`said_time`): the sentence stays English text.
        what = f"{_shown(fields['title'])}, {said_time(fields['time'])}"
        at = _where(facts)
        did, there = f"Added: {what}. {at}.", f"It is there: {what}. {at}. {_LOST}"
    else:
        named = {"title": _cut(fields["title"]), **_at(facts)}
        did = _c("cards.calendar.contactAdded", **named)
        there = _c("cards.calendar.contactAddedThere", **named)
    out = await _settle(_told(work()), facts, did=did, failed="added", there=there)
    return _made(out, facts, fields, added=True)


async def _change(op_id: str, cid, target, fields, facts, app, operator) -> dict:
    gate = _asked()
    change = _edit(op_id, fields, datetime.now(UTC))

    def edit(raw: bytes) -> bytes:
        new = change(raw)
        _keep(cid, fields["_pid"], raw)
        return new

    async def work():
        bound = await asyncio.to_thread(_bound, target, facts["connection"], fields["path"])
        now = await caldav.read_entry(bound, fields["entry"])
        if now is None:
            return {"outcome": "failed", "code": "not_found"}
        if _version(now["etag"]) != fields["version"]:
            return {"outcome": "failed", "code": "changed"}
        return await caldav.change(bound, fields["entry"], edit, etag=now["etag"], gate=gate)

    out = await _settle(
        _told(work()),
        facts,
        did=_changed(op_id, fields, facts),
        failed="cancelled" if op_id == CANCEL else "changed",
        there=_changed(op_id, fields, facts, there=True),
    )
    return _made(out, facts, fields, added=False)


async def _undo(cid, target, fields, facts, app, operator) -> dict:
    """The Commander's Undo of one recorded step: a change is put back, an addition is deleted.
    The entry, its version and the bytes come from the record and the kept entry."""
    from . import ask_operations as ops

    act = await asyncio.to_thread(_act_of, cid, target)
    if act is None:
        return {"state": ops.FAILED, "outcome": _c("cards.storage.undoGone")}
    made = act["made"]

    async def work():
        bound = await asyncio.to_thread(_bound, act["target"], made["connection"], made["path"])
        if made["added"]:
            return await caldav.remove(bound, made["entry"], etag=made["etag"])
        try:
            kept = await asyncio.to_thread(ask_store.kept_entry, cid, target)
        except OSError:
            raise connector_http.ConnectorError(
                "refused", "the version before is no longer kept"
            ) from None
        return await caldav.change(bound, made["entry"], lambda _raw: kept, etag=made["etag"])

    out = await _settle(_told(work()), facts, did="", failed="undone", there="")
    out.pop("got", None)
    if out["state"] == ops.DONE:
        key = "cards.calendar.undoneRemoved" if made["added"] else "cards.calendar.undoneRestored"
        out["outcome"] = _c(key, title=_cut(act.get("title") or ""), **_at(facts))
    return out


def _keep(cid: str, pid: str, raw: bytes) -> None:
    try:
        ask_store.keep_entry(cid, pid, raw)
    except OSError:
        raise pim_text.Unsupported("not_kept", "a copy for Undo couldn't be kept") from None


async def _told(work):
    """An entry HQ can't handle is a refusal in words, with nothing sent."""
    try:
        return await work
    except pim_text.Unsupported as e:
        raise connector_http.ConnectorError(e.code, str(e)) from None


# ---- the catalog --------------------------------------------------------------------------------


def _cut(said: str) -> str:
    """A title or value as a sentence shows it: whole, or cut to :data:`SHOWN_MAX`."""
    return said if len(said) <= SHOWN_MAX else said[: SHOWN_MAX - 1] + "…"


def _shown(said: str) -> str:
    return f"“{_cut(said)}”"


def _where(facts: dict) -> str:
    return (
        f"{_shown(str(facts.get('calendar') or ''))}, account “{facts.get('account')}” on "
        f"{facts.get('host')}"
    )


def _at(facts: dict) -> dict:
    """The calendar, account and server a sentence names (`_where`), as message values."""
    return {
        "calendar": _cut(str(facts.get("calendar") or "")),
        "account": str(facts.get("account")),
        "host": str(facts.get("host")),
    }


def _value_said(fields: dict) -> str:
    if fields["field"] != "address":
        return fields["value"]
    parts = json.loads(fields["value"])
    return ", ".join(parts[k] for k in ADDRESS if parts.get(k))


def _changed_said(op_id: str, fields: dict) -> str:
    """What a change does, as its line says it once it happened."""
    if op_id == CANCEL:
        return "Marked as cancelled"
    if op_id == CONTACT_CHANGE:
        verb = f"{_shown(fields['old'])} is now" if fields.get("old") else "added"
        if fields["field"] == "note" and not fields.get("old"):
            verb = "is now"
        return f"The {fields['field']}: {verb} {_shown(_value_said(fields))}"
    said = []
    if fields.get("time"):
        was = said_time(fields["was"]) if fields.get("was") else ""
        zone = fields["time"].partition("@")[2]
        was = was and f", was {was.removesuffix(f' ({zone})')}"
        said.append(f"now {said_time(fields['time'])}{was}")
    if fields.get("title") is not None:
        said.append(f"now called {_shown(fields['title'])}")
    if fields.get("place") is not None:
        said.append(f"place {_shown(fields['place'])}" if fields["place"] else "no place")
    if fields.get("notes") is not None:
        said.append("new notes" if fields["notes"] else "no notes")
    return "Changed: " + ", ".join(said)


def _changed(op_id: str, fields: dict, facts: dict, *, there: bool = False) -> str:
    """A change's line (`_changed_said`) with where it is: on the card, and once it happened;
    ``there``: "It stands as asked: …", when the server's answer was lost. A change of the time
    says the time in English (`said_time`), so that sentence stays English text."""
    if op_id == CHANGE and fields.get("time"):
        did = _changed_said(op_id, fields)
        if there:
            return f"It stands as asked: {did[0].lower()}{did[1:]}. {_where(facts)}. {_LOST}"
        return f"{did}. {_where(facts)}."
    tail = "There" if there else ""
    at = _at(facts)
    if op_id == CANCEL:
        return _c("cards.calendar.cancel" + tail, **at)
    if op_id == CONTACT_CHANGE:
        value = _cut(_value_said(fields))
        if fields.get("old"):
            key, extra = "cards.calendar.contactChange", {"old": _cut(fields["old"])}
        elif fields["field"] == "note":
            key, extra = "cards.calendar.contactChangeNote", {}
        else:
            key, extra = "cards.calendar.contactChangeAdded", {}
        return _c(key + tail, field=fields["field"], value=value, **extra, **at)
    # Which parts it names, each a code the message selects on (",…After" when one comes before).
    title = fields.get("title") is not None
    place = fields.get("place")
    notes = fields.get("notes")
    after_t = "After" if title else ""
    after_p = "After" if title or place is not None else ""
    values: dict = {
        "t": "yes" if title else "no",
        "p": "no" if place is None else ("set" if place else "none") + after_t,
        "n": "no" if notes is None else ("new" if notes else "none") + after_p,
        **({"title": _cut(fields["title"])} if title else {}),
        **({"place": _cut(place)} if place else {}),
        **at,
    }
    return _c("cards.calendar.change" + tail, **values)


def _describe(op_id: str, fields: dict, facts: dict) -> str:
    at = _at(facts)
    if op_id == UNDO:
        return _c("cards.calendar.undoDescribe", **at)
    if op_id == ADD:
        # Its time is said in English (`said_time`): the sentence stays English text.
        return f"Adds {_shown(fields['title'])}, {said_time(fields['time'])}. {_where(facts)}."
    if op_id == CONTACT_ADD:
        return _c("cards.calendar.contactAddDescribe", title=_cut(fields["title"]), **at)
    return _changed(op_id, fields, facts)


def _no_route(*_a):
    raise RuntimeError("a calendar operation runs its own steps")


def calendar_ops() -> tuple[Operation, ...]:
    from .ask_operations import Operation

    what = ("path", "entry", "title")
    at = ("path", "entry", "version")
    rows = (
        (ADD, "add", "Add an appointment", "Add it", (*what, "time"), partial(_add, ADD)),
        (CHANGE, "change", "Change an appointment", "Change it", at, partial(_change, CHANGE)),
        (CANCEL, "cancel", "Cancel an appointment", "Cancel it", at, partial(_change, CANCEL)),
        (CONTACT_ADD, "contact_add", "Add a contact", "Add it", what, partial(_add, CONTACT_ADD)),
        (CONTACT_CHANGE, "contact_change", "Change a contact", "Change it",
         (*at, "field", "value"), partial(_change, CONTACT_CHANGE)),
        (UNDO, "undo", "Calendar", "Undo", (), _undo),
    )  # fmt: skip
    return tuple(
        Operation(
            op_id,
            GROUP,
            action,
            label,
            verb,
            "reversible" if op_id == UNDO else "external",
            "calendar",
            fields,
            _no_route,
            partial(_describe, op_id),
            _no_route,
            run=run,
        )
        for op_id, action, label, verb, fields, run in rows
    )
