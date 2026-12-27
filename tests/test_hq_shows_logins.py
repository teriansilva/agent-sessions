"""HQ shows the operator a login it found; the same words never ride a push or a messenger."""

import time

from agent_sessions import (
    ask_store,
    hq_inbound,
    hq_initiative_turns,
    hq_tasks,
    notify_routes,
    template_secrets,
)

LOGIN = "User: pm, the password is Xk7-vault-Zebra-92"
PLANTED = "hunter2-PLANTED-template-value-9f3k"


def test_a_login_is_shown_as_it_was_said_and_a_stored_secret_is_not():
    secrets = [PLANTED]
    text = f"{LOGIN}; vault: {PLANTED}"
    assert ask_store.shown_text(text, 4000, secrets=secrets) == (
        f"{LOGIN}; vault: {template_secrets.REDACTED}"
    )
    # The stricter guard, for what leaves the conversation, still hides the whole text.
    assert ask_store.guard_text(text, 4000, secrets=secrets) == ask_store.WITHHELD


def test_what_leaves_the_conversation_keeps_the_strict_guard():
    view = {"answer": LOGIN, "turn_id": "t"}
    assert hq_initiative_turns.own_words(view, 240) == ""
    assert hq_initiative_turns.own_words({"answer": "All done."}, 240) == "All done."
    assert not hq_inbound._clean(LOGIN) and not notify_routes._clean(LOGIN)
    records = [{"type": "user", "text": LOGIN, "ts": time.time()}]
    assert hq_tasks._title(records) == LOGIN
    assert hq_tasks._title(records, outward=True) == ask_store.WITHHELD
