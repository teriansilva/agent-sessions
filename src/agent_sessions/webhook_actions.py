"""A verified webhook delivery, handed to one automation (#2221 P2).

`routes/hooks.py` verifies the signature once and hands the delivery to each automation that
picked the webhook; this module decides for ONE of them, alone. Its action (start a session,
message a session, tell HQ, or a plugin that allows it) acts on the events its conditions choose
(`webhook_events.matches`), with the template values its mapping takes from the delivery, typed
(`webhook_events.extract`). A value that fails its type refuses the delivery and nothing starts.
The admission (`automations_store.begin_delivery`) is one transaction bound to the configuration
the delivery was matched against and to the webhook it came through. The claim is the body's
fingerprint, so a redelivered body never runs twice, or, when the trigger names `once_per`
fields (#2222), their canonical values (`webhook_events.once_key`), so one value set runs once
whatever else the body carries.

Delivery values are data: they fill typed template fields and nothing else. The payload never
chooses the folder, the session, the agent, the template or the permissions.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import time

from . import automation_queue, forge_hook, runs_text, view_text, webhook_events
from . import automation_runner as runner
from . import automations as model
from . import automations_store as store

log = logging.getLogger("agent_sessions.webhook_actions")

EVENT_HEADERS = ("x-forgejo-event", "x-gitea-event", "x-github-event")
IGNORED = runs_text.sentence("runs.webhook.ignored", "ignored: not one of the events it acts on")


def _label(headers: dict) -> str:
    """The event name the sender gave, for display only (unsigned, never matched on)."""
    for name in EVENT_HEADERS:
        if headers.get(name):
            return forge_hook.display(headers.get(name))
    return "delivery"


async def handle(
    aid: str,
    body: bytes,
    headers: dict,
    *,
    registry,
    source: str | None = None,
    received_at: float | None = None,
    entry: str = "",
) -> bool:
    """Act on one VERIFIED delivery that came through webhook ``source``. Never raises.

    Returns whether it is DECIDED (#2481): its transaction committed, or it is not this
    automation's. False (a busy store, an automation that kept changing) leaves it in the inbox
    (`webhook_inbox`), which decides it again under the configuration then in force. ``entry``: the
    inbox entry that keeps its body until its run is settled."""
    try:
        if source is None:
            return True  # only a webhook from the list feeds a generic action
        for _attempt in range(2):
            if not await _handle_once(
                aid,
                body,
                headers,
                registry=registry,
                source=source,
                received_at=received_at,
                entry=entry,
            ):
                return True
        log.warning("automation %s: it kept changing; the delivery is decided again", aid)
        return False
    except store.NotFound:
        return True  # deleted since
    except Exception:  # noqa: BLE001 — a delivery must never take the app down
        log.warning("automation %s: delivery handling failed", aid, exc_info=True)
        return False


async def _note(aid: str, label: str, note: str) -> None:
    """The webhook's last-delivery note: display only, so a busy store never changes the answer."""
    try:
        await asyncio.to_thread(store.note_delivery, aid, label, note)
    except Exception:  # noqa: BLE001 — the decision is already committed
        log.debug("automation %s: delivery not noted", aid, exc_info=True)


async def _handle_once(
    aid: str,
    body: bytes,
    headers: dict,
    *,
    registry,
    source: str,
    received_at: float | None = None,
    entry: str = "",
) -> bool:
    """One match and admission. True when the automation changed under it (match again)."""
    row = await asyncio.to_thread(store.get, aid)
    config = row["config"]
    if config is None or config["action"]["kind"] not in store.DELIVERY_ACTIONS:
        return False
    if store.source_of(aid, config) != source:
        return False  # switched to another webhook since this delivery was routed
    label = _label(headers)
    received = time.time() if received_at is None else received_at
    fp = hashlib.sha256(body).hexdigest()
    try:
        payload = json.loads(body)
    except (ValueError, UnicodeDecodeError, RecursionError):
        payload = None
    if not isinstance(payload, dict):
        return await _reject(
            aid,
            row,
            source,
            fp,
            label,
            runs_text.said(
                "the delivery is not a JSON object; nothing started", "runs.webhook.notJson"
            ),
            entry=entry,
        )
    once_per = config["trigger"].get("once_per") or []
    which = webhook_events.item_label(once_per, payload)
    item = webhook_events.item_of(once_per, payload) if once_per else None
    done_when = config["trigger"].get("done_when")
    done_key = webhook_events.done_key(done_when, payload)
    if done_key and webhook_events.matches(done_when["when"], payload):
        # A verdict (#2481), whatever the automation's own conditions say about this event. Durable
        # before the delivery counts as decided.
        got = await asyncio.to_thread(
            store.note_receipt,
            aid,
            done_key,
            body=fp,
            source=source,
            received_at=received,
            subject=str((item or {}).get("subject") or ""),
            marks=webhook_events.run_marks(payload),
        )
        if got:
            automation_queue.wake()
    if config["action"]["kind"] == "plugin":
        from .actions import plugins as _plugins

        if _plugins.wake_only(config["action"], payload):
            # A WAKE-ONLY EVENT (#2221 P3), whatever the trigger's own conditions say about it:
            # it never reaches the admission, so it can start nothing.
            return await _wake_only(aid, config, payload, source, fp, label)
    if not webhook_events.matches(config["trigger"].get("when") or [], payload):
        if item is not None:
            # An event it doesn't act on still says its item closed or reopened (#2481).
            await asyncio.to_thread(store.note_item, aid, item, source=source, received_at=received)
        failed = webhook_events.unmet(config["trigger"].get("when") or [], payload)
        if failed:
            parts = [webhook_events.describe_condition(c) for c in failed]
            said = "; ".join(parts)
            await asyncio.to_thread(
                store.record_ignored,
                aid,
                slot=f"ignored:{fp}",
                reason=_ignored(f"ignored: this condition did not hold: {said}", parts),
                inputs={"event": label, **({"item": which} if which else {})},
                source=source,
            )
        await _note(aid, label, IGNORED)
        return False
    mapping = model.mapping_of(config["action"])
    try:
        delivered = webhook_events.extract(mapping, payload)
    except webhook_events.ValueRejected as e:
        return await _reject(aid, row, source, fp, label, f"{e}; nothing started", which, entry)
    if once_per:
        # The claim is the chosen values, not the body (#2222): the same pull request head re-sent
        # with a different body (a fresh `updated_at`) runs once.
        try:
            slot = f"once:{webhook_events.once_key(once_per, payload)}"
        except webhook_events.ValueRejected as e:
            return await _reject(aid, row, source, fp, label, f"{e}; nothing started", which, entry)
    else:
        slot = f"delivery:{fp}"
    sortie = None
    if config["action"]["kind"] == "plugin":
        # #2221 P3: the item a playbook run is about, from the typed values alone. Its ledger is
        # read in the admission's own transaction.
        from .actions import plugins

        try:
            sortie = await asyncio.to_thread(plugins.admission, config["action"], delivered)
        except model.AutomationError as e:
            return await _reject(aid, row, source, fp, label, f"{e}; nothing started", which, entry)
        if sortie is not None:
            which = which or sortie["label"]
            if not once_per and sortie.get("slot"):
                slot = sortie["slot"]
    res = await asyncio.to_thread(
        store.begin_delivery,
        aid,
        source=source,
        slot=slot,
        expect_revision=row["revision"],
        inputs={"event": label, "delivered": delivered, **({"item": which} if which else {})},
        item=item,
        received_at=received,
        delivery=entry,
        done_key=done_key,
        sortie=sortie,
    )
    if res.get("stale_config"):
        return True
    busy = res.get("sortie") or {}
    if busy.get("state") == "busy":
        # An event for an item whose run is going (#2221 P3): no second run, and that run's
        # mission reads its evidence again.
        from . import mission_sorties

        mission_sorties.wake(busy.get("mission_id"))
    # THE ADMISSION COMMITTED: start it first. Anything after is display.
    run = res.get("run")
    if run is not None and run["state"] == "dispatching":
        runner.spawn(run, registry=registry)
    elif run is not None and run["state"] == "queued":
        # Over its `max_concurrent` (#2422): it waits in the automation queue, not skipped. Or kept
        # through a pause (#2481).
        automation_queue.queued()
        automation_queue.wake()
    await _note(aid, label, res.get("reason") or runs_text.said("started", "runs.webhook.started"))
    return False


def _ignored(english: str, parts: list) -> str:
    """``english`` (the conditions that did not hold, joined): a message only when every condition
    is one of ours that nests none (a quoted text or a yes/no inside one stays plain English)."""
    if not parts or not all(runs_text.ours(p) for p in parts):
        return english
    return runs_text.said(english, "runs.webhook.ignoredWhen", when=view_text.joined(parts, "; "))


WOKE = runs_text.sentence("runs.webhook.woke", "woke the run going for this item; started nothing")
WAKE_NONE = runs_text.sentence(
    "runs.webhook.wakeNone", "a wake-only event, and no run is going for this item; started nothing"
)


async def _wake_only(
    aid: str, config: dict, payload: dict, source: str, fp: str, label: str
) -> bool:
    """A delivery its action's `wake_when` holds for: wake the run going for its item, if one is.
    It claims nothing, counts nothing and starts nothing; it is in the history once."""
    from . import mission_sorties
    from .actions import plugins

    which, said = "", WAKE_NONE
    try:
        delivered = webhook_events.extract(model.mapping_of(config["action"]), payload)
        about = await asyncio.to_thread(plugins.admission, config["action"], delivered)
    except (webhook_events.ValueRejected, model.AutomationError) as e:
        # Not a refused run: a wake-only event that names no item of this automation is nothing.
        about, said = None, f"a wake-only event that names no item ({e}); started nothing"
    if about is not None:
        which = about["label"]
        got = await asyncio.to_thread(mission_sorties.wake_item, aid, about["item"])
        if got != "none":
            said = WOKE
    await asyncio.to_thread(
        store.record_ignored,
        aid,
        slot=f"ignored:{fp}",
        reason=said,
        inputs={"event": label, **({"item": which} if which else {})},
        source=source,
    )
    await _note(aid, label, said)
    return False


async def _reject(
    aid: str,
    row: dict,
    source: str,
    fp: str,
    label: str,
    why: str,
    which: str = "",
    entry: str = "",
) -> bool:
    """A refused delivery, recorded under the revision it was decided against: if the automation
    changed meanwhile, nothing is claimed or counted and the delivery is decided again (True)."""
    res = await asyncio.to_thread(
        store.record_delivery,
        aid,
        source=source,
        slot=f"rejected:{fp}",
        outcome="refused",
        reason=runs_text.said_with(f"rejected: {why}", "runs.webhook.rejected", "why", why),
        inputs={"event": label, **({"item": which} if which else {})},
        expect_revision=row["revision"],
        delivery=entry,
    )
    return bool(isinstance(res, dict) and res.get("stale_config"))
