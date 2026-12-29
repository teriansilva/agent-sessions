"""Close a session (#2489): end the session one of your automations started for the same item.

``inputs = {automation_id}`` and ``from_delivery = {field: {path, type}}``. The automation starts
API sessions from a webhook with "run once per". Each field is one of ITS delivered fields, filled
from one of its once-per paths; the mapping says where the same value is in THIS delivery. All must
be equal to what the source run was started with.

**The whole item, always.** Every once-per path that is not a known revision (a repository and a
number, `webhook_events.identity_paths`) must be there: an action that matches a number alone, or a
head alone, is refused at save and at every run. A revision only narrows.

**It closes FINISHED sessions of the item.** A forge's review event names no reviewed commit, so
this never claims to find "the session that posted it": a session that still works is never
stopped, whichever commit it is on, and one that finished loses nothing by being archived now.

**No second close path.** The effect is one step on each source run
(`automations_store.request_closes`, one transaction that compares the source automation with its
pin again); the close sweep reads it and closes as it closes a ``close_when_done`` run
(`automation_runner.close_if_done`), with the same one turn / nothing pending / unchanged revision /
archive freeze / conditional stop. Nothing is chosen by the delivery: no session id, no automation,
no path.

Read `docs/invariants/actions.md` and `structured-clients.md` ("Close when done") first.
"""

from __future__ import annotations

from .. import automations as model
from .. import runs_text, view_text, webhook_events
from ..error_text import said
from . import plugins

ID = "close_session"
LABEL = "Close a session"
WEBHOOK = True
MESSAGE = False
SECRET_REFUSAL = "closing a session carries no message"  # noqa: S105 — words, not a secret
TARGET_WORDS = {
    "automation_id": "sessions of a different automation",
    "automation": "sessions of a different automation",
    "item": "a different item match",
}
_INPUTS = {"automation_id"}


def validate_inputs(inputs: dict, mapped: dict) -> dict:
    from .. import automations_store as store

    model._obj(inputs, "a close_session action's inputs", _INPUTS, _INPUTS)
    aid = inputs["automation_id"]
    if not isinstance(aid, str) or not store.ID_RE.fullmatch(aid):
        raise model.AutomationError(
            said(
                "automation_id must be an automation's id",
                "errorsAutomations.closeSession.automationId",
            )
        )
    if not mapped:
        raise model.AutomationError(
            said(
                "say which fields of the delivery name the same item",
                "errorsAutomations.closeSession.sameItemFields",
            )
        )
    return {"automation_id": aid}


def mappable(_inputs: dict) -> None:
    return None  # the source automation's own fields: checked against it at save and at every run


def fill(action: dict, delivered: dict) -> dict:
    return {**action, "inputs": {**action["inputs"], "item": dict(sorted(delivered.items()))}}


def source_pin(row: dict | None, mapped: dict) -> dict:
    """What this action is bound to in the automation whose sessions it closes: its name, what makes
    its runs one item, and where each matched field comes from there. ``{"missing": why}`` when it
    can't be a source of this mapping (any more)."""
    config = (row or {}).get("config")
    if row is None:
        return {"missing": "the automation whose sessions it closes was deleted"}
    if config is None:
        return {"missing": "the automation whose sessions it closes can't be read any more"}
    action, trigger = config["action"], config["trigger"]
    once = trigger.get("once_per") or []
    if action["kind"] != "start_session" or trigger["kind"] != "webhook" or not once:
        return {
            "missing": "the automation whose sessions it closes must start sessions from a webhook "
            "with “run once per”"
        }
    theirs = model.mapping_of(action)
    fields: dict[str, str] = {}
    for name, m in sorted(mapped.items()):
        src = theirs.get(name)
        if src is None or src["path"] not in once:
            return {"missing": f"{name} is not a value that automation runs once per"}
        if src["type"] != m["type"] or src.get("choices") != m.get("choices"):
            return {"missing": f"{name} has another type there"}
        fields[name] = src["path"]
    lost = [p for p in webhook_events.identity_paths(once) if p not in fields.values()]
    if lost:
        return {
            "missing": f"the match must name the whole item: {', '.join(lost)} is missing "
            "(that automation's first message must take it from the delivery)"
        }
    return {"name": row["name"], "once_per": list(once), "fields": fields}


def _row(aid: str) -> dict | None:
    from .. import automations_store as store

    try:
        return store.get(aid)
    except store.NotFound:
        return None


def check_save(config: dict) -> None:
    trigger, action = config["trigger"], config["action"]
    if trigger["kind"] != "webhook":
        raise model.AutomationError(
            said(
                "closing a session needs a webhook: its delivery names the item",
                "errorsAutomations.closeSession.needsWebhook",
            )
        )
    if not trigger.get("when"):
        raise model.AutomationError(
            said(
                "say which events close a session (at least one condition, such as who posted it)",
                "errorsAutomations.closeSession.needsConditions",
            )
        )
    pin = source_pin(_row(action["inputs"]["automation_id"]), plugins.mapping_of(action))
    if pin.get("missing"):
        raise model.AutomationError(pin["missing"])
    from .. import automation_runner as runner

    source = _row(action["inputs"]["automation_id"])
    if source is None or not runner.webhook_target_api(source["config"]["action"]):
        raise model.AutomationError(
            said("only an API session can be closed", "errorsAutomations.closeSession.apiOnly")
        )


def pins(action: dict) -> dict:
    try:
        row = _row(action["inputs"]["automation_id"])
    except Exception as e:  # noqa: BLE001 — a store that can't answer is not a deleted automation
        raise model.PinsUnavailable(
            said(
                f"the automation whose sessions it closes could not be read ({type(e).__name__})",
                "errorsAutomations.closeSession.automationUnreadable",
                error=str(type(e).__name__),
            )
        ) from None
    return source_pin(row, plugins.mapping_of(action))


def drift(_stored: dict, _current: dict) -> str:
    return runs_text.said(
        "the automation whose sessions it closes changed since you approved this",
        "runs.closeItem.drift",
    )


def target(action: dict, pins_: dict) -> dict:
    pin = pins_.get("plugin") or {}
    return {
        "automation_id": action["inputs"]["automation_id"],
        "automation": pin.get("name"),
        # Every matched field, here as well as in `mapped`: FEWER of them closes more.
        "item": [
            f"{name}: {(pin.get('fields') or {}).get(name)} = {m['path']}"
            for name, m in sorted(plugins.mapping_of(action).items())
        ],
    }


def data(_action: dict) -> dict:
    return {}


def lines(scope: dict) -> list[str]:
    t = scope.get("target") or {}
    return [
        view_text.msg(
            "consent.close.closes",
            automation=str(t.get("automation")),
            automationId=str(t.get("automation_id")),
        ),
        view_text.msg("consent.close.sameItem", items=view_text.join(t.get("item") or [], "; ")),
        view_text.msg("consent.close.onlyFinished"),
        view_text.msg("consent.close.newerCommit"),
    ]


def effect(run: dict, config: dict, pins_: dict) -> tuple[str, str]:
    """BLOCKING, under the effect lock, after the authority read."""
    from .. import automations_store as store

    inp = config["action"]["inputs"]
    stored = {k: v for k, v in (pins_.get("plugin") or {}).items() if k != "of"}
    mapped = ((run.get("scope") or {}).get("config") or {}).get("action", {}).get("from_delivery")
    item = inp.get("item") or {}
    if not mapped or set(item) != set(mapped):
        return "refused", runs_text.said(
            "this run carries no item to match; nothing was closed", "runs.closeItem.noItem"
        )
    store.set_inputs(run["id"], {"automation": inp["automation_id"], "item": item})
    stop = plugins.final(run)
    if stop:
        return stop
    got = store.request_closes(
        run["id"],
        inp["automation_id"],
        item,
        unchanged=lambda row: source_pin(row, mapped) == stored,
    )
    if got["drift"]:
        return "refused", runs_text.said(
            "the automation whose sessions it closes changed; nothing was closed",
            "runs.closeItem.changed",
        )
    n, left = got["requested"], got["left"]
    if not n:
        return plugins.delivered(
            run,
            "ok",
            runs_text.said(
                "nothing to close: no session of that automation is open for this item",
                "runs.closeItem.nothingOpen",
            ),
        )
    more = f"; at least {left} more left open" if left else ""
    english = f"closing {n} session{'s' if n != 1 else ''} once finished{more}"
    if left:
        said = runs_text.said(english, "runs.closeItem.closingLeft", n=n, left=left)
    else:
        said = runs_text.said(english, "runs.closeItem.closing", n=n)
    return plugins.delivered(run, "ok", said)
