"""Send a message (#2248 P2): through a messenger the operator set up, to a recipient they allowed.

``inputs = {connector, recipient, message}``: the connector instance (Telegram, Matrix or mail,
`connectors/`), one of ITS saved recipients (`list_recipients`' data: the allowlist the operator
built in Settings → AI → HQ connectors, never an address typed per run), and the P2a message —
text, or a template with fixed values and typed values from a webhook delivery
(``from_delivery``). A delivery fills template fields and nothing else: it never chooses the
messenger, the recipient or the From address.

**One send site.** The message goes through the connectors' own transport and fences:
`connector_http._send` (Telegram, Matrix) or `connector_smtp._send` (mail), with the token fetch
fenced on SENDING (`Bound(for_send=True)`: switched on, tested, recipients bound to this bot), the
rate claim (`store.take_send`), a Matrix room checked live, and a final check at the outbound
boundary (`_final_check`), run under the registration fence and again before the first byte:
sending still on at this generation, the recipient still allowed, the From address the one
approved, no secret in the text now, AND the automation's own authority. A refusal there sends
nothing.

**Consent** names the messenger, its kind, the recipient and (mail) the From address. The From
address is approved content: it is pinned, and a changed one needs approval again. A template that
carries a secret is refused (at save and again at the run): a message leaves BattleLab in clear.
"""

from __future__ import annotations

import contextlib

from .. import automations as model
from .. import brand, runs_text, view_text
from ..error_text import said, said_around
from . import plugins

_s = runs_text.said

ID = "send_message"
LABEL = "Send a message"
WEBHOOK = True
MESSAGE = True
#: Why a template with a secret is refused (the refusal's words, not a secret).
SECRET_REFUSAL = (
    "a template with a secret can't be sent as a message: "  # noqa: S105
    "it would leave {product} in clear text"
)
TARGET_WORDS = {
    "connector": "a different messenger",
    "connector_kind": "a different messenger",
    "recipient": "a different recipient",
    "sender": "a different From address",
}
_INPUTS = {"connector", "recipient", "message"}


def _store():
    from ..connectors import store

    return store


# ---- validation and save ------------------------------------------------------------------------


def validate_inputs(inputs: dict, mapped: dict) -> dict:
    cstore = _store()
    model._obj(inputs, "a send_message action's inputs", _INPUTS, _INPUTS)
    iid = inputs["connector"]
    if not isinstance(iid, str) or not cstore.ID_RE.fullmatch(iid):
        raise model.AutomationError(
            said("connector must be a connector id", "errorsAutomations.sendMessage.connectorId")
        )
    rid = inputs["recipient"]
    if not isinstance(rid, str) or not (
        cstore.RECIPIENT_ID_RE.fullmatch(rid) or cstore.valid_address(rid)
    ):
        raise model.AutomationError(
            said(
                "recipient must be one of the connector's saved recipients",
                "errorsAutomations.sendMessage.recipientSaved",
            )
        )
    return {"connector": iid, "recipient": rid, "message": inputs["message"]}


def mappable(_inputs: dict) -> set[str]:  # pragma: no cover — a message plugin maps its template
    return set()


def _instance(iid: str) -> dict | None:
    doc = _store().read()
    return next((i for i in doc["instances"] if i["id"] == iid), None)


def _adapter(inst: dict) -> str:
    from ..connectors import manifest as manifest_mod

    m = manifest_mod.bundled().get(inst["manifest_id"])
    return m.adapter if m is not None else ""


def _label(inst: dict) -> str:
    from ..connectors import manifest as manifest_mod

    m = manifest_mod.bundled().get(inst["manifest_id"])
    return m.label if m is not None else inst["manifest_id"]


def check_save(config: dict) -> None:
    cstore = _store()
    inp = config["action"]["inputs"]
    try:
        inst = _instance(inp["connector"])
    except cstore.StoreUnreadable:
        raise model.AutomationError(
            said(
                "the connector settings can't be read right now",
                "errorsAutomations.sendMessage.settingsUnreadable",
            ),
            503,
        ) from None
    if inst is None or not cstore.MESSENGER_KEYS <= set(inst):
        raise model.AutomationError(
            said(
                "that messenger doesn't exist (Settings → AI → HQ connectors)",
                "errorsAutomations.sendMessage.noMessenger",
            )
        )
    if not cstore.sendable_saved(inst):
        raise model.AutomationError(
            said(
                f"{_label(inst)} can't send now: test it, allow a recipient and switch sending on "
                "in Settings → AI → HQ connectors",
                "errorsAutomations.sendMessage.cannotSend",
                messenger=str(_label(inst)),
            )
        )
    if inp["recipient"] not in {r["id"] for r in inst["recipients"]}:
        raise model.AutomationError(
            said(
                "that recipient isn't one you allowed for this messenger",
                "errorsAutomations.sendMessage.recipientNotAllowed",
            )
        )
    msg = inp["message"]
    if "text" in msg:
        _text_problem(inst, msg["text"], raise_=True)


def _text_problem(inst: dict, text: str, *, raise_: bool = False) -> str | None:
    from .. import connector_smtp
    from ..connectors import kinds

    adapter = _adapter(inst)
    cap = kinds.SEND_MAX_CHARS.get(adapter, 4096)
    why = None
    if len(text) > cap:
        label = _label(inst)
        why = _s(
            f"{label} takes at most {cap} characters",
            "runs.message.tooLong",
            messenger=label,
            n=cap,
        )
    elif adapter == "smtp":
        why = connector_smtp.subject_problem(text)
    if why and raise_:
        raise model.AutomationError(why)
    return why


# ---- pins, scope, consent -----------------------------------------------------------------------


def pins(action: dict) -> dict:
    """The messenger as approved: its kind and (mail) its From address. A removed one is a drift
    (it can never come back under the same id); a send switched off is refused at the run."""
    cstore = _store()
    iid = action["inputs"]["connector"]
    try:
        inst = _instance(iid)
    except cstore.StoreUnreadable as e:
        raise model.PinsUnavailable(
            said_around(
                f"the connector settings could not be read ({e})",
                "errorsAutomations.sendMessage.settingsNotRead",
                "e",
                e,
            )
        ) from None
    if inst is None or not cstore.MESSENGER_KEYS <= set(inst):
        return {"connector": iid, "missing": "that messenger was removed from your connectors"}
    return {"connector": iid, "kind": inst["manifest_id"], "sender": inst.get("sender")}


def drift(stored: dict, current: dict) -> str:
    if stored.get("sender") != current.get("sender"):
        return _s(
            "the messenger's From address changed since you approved this automation",
            "runs.message.senderChanged",
        )
    return _s("the messenger changed since you approved this automation", "runs.message.changed")


def target(action: dict, pins_: dict) -> dict:
    p = pins_.get("plugin") or {}
    inp = action["inputs"]
    return {
        "connector": inp["connector"],
        "connector_kind": p.get("kind"),
        "recipient": inp["recipient"],
        "sender": p.get("sender"),
    }


def data(_action: dict) -> dict:
    return {}  # the message is the scope's own `message` field, disclosed in full


def _names(iid: object, rid: object) -> tuple[str | None, str]:
    """The messenger's and the recipient's labels as stored now, for the consent lines only (the
    ids are what is approved and are always shown beside them). No messenger label (``None``)
    when it can't be read."""
    with contextlib.suppress(Exception):
        inst = _instance(str(iid))
        if inst is not None:
            rec = next((r for r in inst.get("recipients", []) if r["id"] == rid), None)
            return _label(inst), (rec or {}).get("label") or str(rid)
    return None, str(rid)


def lines(scope: dict) -> list[str]:
    t = scope.get("target") or {}
    conn, rec = _names(t.get("connector"), t.get("recipient"))
    ids = {"connector": str(t.get("connector")), "kind": str(t.get("connector_kind"))}
    out = [
        view_text.msg("consent.send.through", messenger=str(conn), **ids)
        if conn is not None
        else view_text.msg("consent.send.throughUnknown", **ids),
        view_text.msg("consent.send.to", recipient=str(rec), recipientId=str(t.get("recipient"))),
    ]
    if t.get("sender") is not None:
        out.append(view_text.msg("consent.send.from", sender=str(t.get("sender"))))
    out.append(view_text.msg("consent.send.unchanged"))
    out.append(view_text.msg("consent.send.checks"))
    return out


# ---- the run ------------------------------------------------------------------------------------

#: Why the final check refused, read as `refused` with nothing sent.
_FENCE = {
    "recipient_withdrawn": "that recipient is no longer allowed; nothing was sent",
    "send_disabled": "that messenger may not send now; nothing was sent",
    "connector_changed": "the messenger changed; nothing was sent",
    "secret_now": "the message now holds a secret; nothing was sent",
    "stale": "the messenger changed; nothing was sent",
    "needs_token": "the messenger's token needs to be entered again; nothing was sent",
}
_STOPPED = "automation_stopped"
#: `_FENCE`'s messages: the dict stays the plain English it always was.
_FENCE_IDS = {
    "recipient_withdrawn": "runs.message.recipientGone",
    "send_disabled": "runs.message.disabled",
    "connector_changed": "runs.message.messengerChanged",
    "secret_now": "runs.message.secretNow",
    "stale": "runs.message.messengerChanged",
    "needs_token": "runs.message.needsToken",
}


def _fence(code: str) -> str:
    return _s(_FENCE[code], _FENCE_IDS[code])


def _not_sent(why: str) -> str:
    return runs_text.said_with(f"{why}; nothing was sent", "runs.message.notSent", "why", why)


def _final_check(run: dict, inst0: dict, rid: str, sender: str | None, text: str, stop: list):
    """The check `connector_http._send_once` (and the mail transport) runs at the outbound
    boundary: under the registration fence, and again before the first byte. The connector's
    state as approved, no secret in the text, and the automation's authority."""
    from .. import ask_store, connector_http, template_secrets

    cstore = _store()

    def refuse(code: str) -> None:
        raise connector_http.ConnectorError(code, _FENCE.get(code, "refused"))

    def check(fenced: bool) -> None:
        fence = template_secrets.registration_fence() if fenced else contextlib.nullcontext()
        with fence:
            out = plugins.final(run)
            if out:
                stop[:] = [out]
                refuse(_STOPPED)
            try:
                inst = _instance(inst0["id"])
            except cstore.StoreUnreadable:
                refuse("send_disabled")
            if inst is None or not cstore.sendable_saved(inst):
                refuse("send_disabled")
            if inst["generation"] != inst0["generation"] or inst.get("sender") != sender:
                refuse("connector_changed")
            if rid not in {r["id"] for r in inst["recipients"]}:
                refuse("recipient_withdrawn")
            try:
                clean = ask_store.guard_text(text, len(text)) == text
            except ask_store.StoreRefused:
                clean = False
            if not clean:
                refuse("secret_now")

    return check


def effect(run: dict, config: dict, pins_: dict) -> tuple[str, str]:
    """BLOCKING, under the effect lock, after the authority read."""
    from .. import ask_messages, ask_store, connector_http, connector_smtp
    from .. import automation_runner as runner
    from .. import automations_store as store

    cstore = _store()
    inp = config["action"]["inputs"]
    iid, rid = inp["connector"], inp["recipient"]
    try:
        text, rendered = runner._render_plain(
            config,
            pins_,
            carried_refusal=_s(brand.named(SECRET_REFUSAL), "runs.message.secretTemplate"),
        )
    except runner.RunRefused as e:
        return "refused", e.detail
    text = ask_messages.normalize(text)
    if not text:
        return "refused", _s("the message is empty; nothing was sent", "runs.message.empty")
    # The messenger as it is NOW: the saved configuration was re-read above (`_render_plain`), and
    # its permissions and revocation are read here, then again at the outbound boundary.
    try:
        inst = _instance(iid)
    except cstore.StoreUnreadable:
        return "refused", _s(
            "the connector settings can't be read right now; nothing was sent",
            "runs.message.settingsUnread",
        )
    if inst is None:
        return "refused", _s("that messenger was removed; nothing was sent", "runs.message.removed")
    label = _label(inst)
    if not cstore.sendable_saved(inst):
        return (
            "refused",
            _s(
                f"{label} may not send now (switched off, untested or re-bound); nothing was sent",
                "runs.message.mayNotSend",
                messenger=label,
            ),
        )
    rec = next((r for r in inst["recipients"] if r["id"] == rid), None)
    if rec is None:
        return "refused", _fence("recipient_withdrawn")
    sender = (pins_.get("plugin") or {}).get("sender")
    if inst.get("sender") != sender:
        return "refused", _s(
            "the From address changed since you approved this; nothing was sent",
            "runs.message.senderMoved",
        )
    why = _text_problem(inst, text)
    if why:
        return "refused", _not_sent(why)
    try:
        if ask_store.guard_text(text, len(text)) != text:
            return "refused", _s(
                "the message holds a secret or a credential; nothing was sent",
                "runs.message.secret",
            )
    except ask_store.StoreRefused:
        return "refused", _s(
            "the message could not be checked for secrets; nothing was sent",
            "runs.message.unchecked",
        )
    # Recorded BEFORE anything leaves: a crash after it is `interrupted: outcome unknown`, never a
    # second send. The text holds no secret (checked above).
    store.set_inputs(
        run["id"],
        {**rendered, "via": f"{label} ({iid})", "to": f"{rec['label']} ({rid})"},
    )
    stop = plugins.final(run)
    if stop:
        return stop
    try:
        cstore.take_send(iid, inst["generation"], rid, saved=True)
    except cstore.Refused as e:
        return "refused", f"{e}; nothing was sent"
    bound = ask_messages._bound(inst)
    why = plugins.run_async(ask_messages._live_ineligible(bound, rid))
    if why:
        return "refused", why
    stopped: list = []
    check = _final_check(run, inst, rid, sender, text, stopped)
    if _adapter(inst) == "smtp":
        out = plugins.run_async(
            connector_smtp._send(bound, rid, text, run["id"], sender or "", final_check=check)
        )
    else:
        out = plugins.run_async(
            connector_http._send(
                bound,
                rid,
                text,
                idem_key=run["id"],
                final_check=check,
                recheck=ask_messages._recheck(bound, rid),
            )
        )
    code = out.get("code") or ""
    if out["outcome"] == "sent":
        return plugins.delivered(
            run,
            "ok",
            _s(
                f"sent to {rec['label']} through {label}",
                "runs.message.sent",
                recipient=rec["label"],
                messenger=label,
            ),
        )
    if out["outcome"] == "failed":
        if code == _STOPPED and stopped:
            return stopped[0]
        if code in _FENCE:
            return "refused", _fence(code)
        return "failed", _s(
            f"{label} did not take it ({code or 'error'}); nothing was sent",
            "runs.message.notTaken",
            messenger=label,
            code=code or "error",
        )
    # `unconfirmed`: it may have gone out. Never sent again (no run is ever replayed).
    return "failed", _s(
        f"no clear answer came back from {label} after it went out ({code or 'unknown'}); "
        "it may have been sent and is not sent again",
        "runs.message.unclear",
        messenger=label,
        code=code or "unknown",
    )
