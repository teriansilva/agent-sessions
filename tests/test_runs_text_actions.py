"""The run sentences the actions, the automation queue and the webhook admission store, as
messages (#2614 L2 T2): their English unchanged, read German through the store and the routes.

`test_runs_text` pins the catalog and the runner's own sentences; this file pins what an action's
executor (`actions/*`), `automation_queue` and `webhook_actions` write.
"""

from __future__ import annotations

import json

import pytest

import test_action_plugins
import test_runs_text
import test_webhook_events as hooks
from agent_sessions import (
    automation_queue,
    automation_runner,
    i18n,
    stored_text,
    view_text,
    webhook_actions,
    webhook_events,
    webhooks,
)
from agent_sessions import automations_store as store
from agent_sessions.actions import run_local as rl
from agent_sessions.notify_text import Msg
from test_action_plugins import _config, _execute, _hook, _hook_made, _made, _manual_run, _note
from test_runs_text import _de, _login, _plain

notebook = test_action_plugins.notebook
receiver = test_action_plugins.receiver
_strict = test_runs_text._strict  # autouse: a message whose English is not the text raises


def _result(**over) -> rl.Result:
    base = dict(
        exit_code=0,
        ended="exited",
        stdout=b"",
        stderr=b"",
        stdout_dropped=0,
        stderr_dropped=0,
        tail=b"",
        duration_s=1.5,
    )
    return rl.Result(**{**base, **over})


# ---- the executors, through the store -----------------------------------------------------------


def test_a_filed_memory_note_reads_german(notebook):
    run = _execute(_manual_run(_made(_config(_note(notebook)))))["run"]
    got = store.get_run(run["id"])
    assert got["outcome"] == "ok"
    slug = _plain(got["reason"]).removeprefix("filed in project memory as ")
    assert slug and slug != _plain(got["reason"])
    assert _de(got["reason"]) == f"im Gedächtnis des Projekts abgelegt als {slug}"


def test_a_webhook_call_without_its_secret_is_refused_in_german(receiver):
    from agent_sessions.actions import destination_secrets

    aid, _ = _hook_made(_hook())
    destination_secrets.drop(aid)
    got = store.get_run(_execute(_manual_run(aid))["run"]["id"])
    assert _plain(got["reason"]) == (
        "this destination has no signing secret; make a new one on the automation's page. "
        "Nothing was sent"
    )
    assert _de(got["reason"]) == (
        "dieses Ziel hat kein Signaturgeheimnis; erstelle auf der Seite der Automation ein neues. "
        "Nichts wurde gesendet"
    )


def test_a_refused_address_keeps_its_reason_inside_nothing_was_sent(receiver):
    aid, _ = _hook_made(_hook("https://lan.example.org/hook"))
    got = store.get_run(_execute(_manual_run(aid))["run"]["id"])
    assert _plain(got["reason"]) == (
        "the destination resolves to a private or local network address, which this action may "
        "not reach; nothing was sent"
    )
    assert _de(got["reason"]) == (
        "das Ziel löst zu einer privaten oder lokalen Netzwerkadresse auf, die diese Aktion nicht "
        "erreichen darf; nichts wurde gesendet"
    )
    assert receiver.requests == []


def test_a_delivered_webhook_call_and_its_route_read_german(receiver, auth_cfg, monkeypatch):
    aid, _ = _hook_made(_hook())
    run = _execute(_manual_run(aid))["run"]
    assert run["outcome"] == "ok"
    english = _plain(store.get_run(run["id"])["reason"])
    assert english == "delivered to https://hooks.example.org/battlelab?team=ops (204)"
    c, _hdr = _login(auth_cfg)
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    one = c.get(f"/api/automations/runs/{run['id']}").json()
    assert one["reason"] == "zugestellt an https://hooks.example.org/battlelab?team=ops (204)"


# ---- run locally: words built from parts --------------------------------------------------------


def test_a_commands_outcome_and_its_output_notes_read_german():
    _, reason = rl.outcome_of(_result(exit_code=3, duration_s=0.25), 5)
    fields, notes = rl.typed_fields(b'{"n": "x"}', {"n": "number", "gone": "text"})
    assert fields == {}
    said = rl._with_notes(reason, notes)
    assert _plain(said) == "exited with code 3 after 0.25 s (n is not a number; gone is missing)"
    assert _de(said) == "mit Code 3 beendet nach 0.25 s (n ist keine Zahl; gone fehlt)"
    # Stored and read back: the message travels with its English.
    packed = stored_text.pack(said, _plain(said))
    assert packed and _de(stored_text.shown(_plain(said), packed)) == _de(said)


def test_a_time_limit_is_counted_in_german():
    one = rl.outcome_of(_result(ended="timeout"), 1)[1]
    many = rl.outcome_of(_result(ended="timeout"), 15)[1]
    assert _plain(one).startswith("stopped after 1 minute (its time limit)")
    assert _de(one).startswith("nach 1 Minute gestoppt")
    assert _de(many).startswith("nach 15 Minuten gestoppt")


def test_a_drift_says_what_changed_and_needs_approval_again_in_german():
    words = rl.changed_words(rl.the_program("/usr/bin/tool"), {"sha256": "a" * 64}, {"sha256": "b"})
    said = rl._approve_again(words)
    assert _plain(said) == (
        "the program /usr/bin/tool changed since you approved it (sha256 aaaa…aaaa → b) — it "
        "needs your approval again; nothing ran"
    )
    assert _de(said) == (
        "das Programm /usr/bin/tool hat sich geändert, seit du es freigegeben hast "
        "(sha256 aaaa…aaaa → b) – sie braucht erneut deine Freigabe; nichts wurde ausgeführt"
    )
    # A script's path is a name, never our words.
    assert _de(rl.changed_words("build.sh", {}, {})).startswith("build.sh hat sich geändert")


def test_another_modules_reason_leaves_the_whole_refusal_plain():
    said = rl._nothing_ran("the kernel said no")
    assert type(said) is str and said == "the kernel said no; nothing ran"


# ---- the automation queue ------------------------------------------------------------------------


def test_a_store_wait_reads_german_unless_it_is_cut():
    said = automation_queue.store_detail(view_text.msg("runs.queue.specialistUnread"))
    assert _plain(said) == "the specialist could not be read; it is tried again"
    assert _de(said) == "der Spezialist konnte nicht gelesen werden; es wird erneut versucht"
    long = view_text.msg("runs.webhook.rejected", why="x" * 600)
    cut = automation_queue.store_detail(long)
    assert type(cut) is str and len(cut) == 500
    assert stored_text.pack(cut, cut) is None


# ---- the webhook admission -----------------------------------------------------------------------


@pytest.fixture
def api_target(monkeypatch):
    monkeypatch.setattr(automation_runner, "webhook_target_api", lambda action: True)
    out: list[dict] = []
    monkeypatch.setattr(automation_runner, "spawn", lambda run, registry=None: out.append(run))
    return out


def test_a_rejected_delivery_reads_german_and_a_type_error_stays_english(api_target):
    pub, _ = webhooks.create("ci")
    aid = hooks._made(
        hooks._config(pub["id"], hooks._template(), when=hooks.WHEN, mapping=hooks.MAPPING)
    )
    hooks._deliver(aid, pub["id"], b"not json")
    bad = {**hooks.PR, "pull_request": {**hooks.PR["pull_request"], "number": "forty-one"}}
    hooks._deliver(aid, pub["id"], bad)
    runs = {_plain(r["reason"]): store.get_run(r["id"])["reason"] for r in hooks._runs(aid)}
    said = runs["rejected: the delivery is not a JSON object; nothing started"]
    assert _de(said) == "abgelehnt: die Zustellung ist kein JSON-Objekt; nichts wurde gestartet"
    (typed,) = [v for k, v in runs.items() if k.startswith("rejected: number:")]
    assert _de(typed) == _plain(typed)  # webhook_events' words: plain English
    assert api_target == []


def test_an_ignored_delivery_names_its_condition_and_the_note_in_german(api_target):
    pub, _ = webhooks.create("ci")
    aid = hooks._made(
        hooks._config(pub["id"], hooks._template(), when=hooks.WHEN, mapping=hooks.MAPPING)
    )
    draft = {**hooks.PR, "pull_request": {**hooks.PR["pull_request"], "draft": True}}
    hooks._deliver(aid, pub["id"], draft)
    (run,) = hooks._runs(aid)
    got = store.get_run(run["id"])["reason"]
    cond = webhook_events.describe_condition(hooks.WHEN[1])
    assert _plain(got) == f"ignored: this condition did not hold: {cond}"
    assert _de(got) == "ignoriert: diese Bedingung war nicht erfüllt: pull_request.draft ist nein"
    note = webhooks.get(pub["id"])["last_note"]
    assert note == webhook_actions.IGNORED
    assert _de(note) == "ignoriert: keines der Ereignisse, auf die sie reagiert"


def test_a_condition_with_a_quoted_value_leaves_the_ignored_reason_plain():
    parts = [webhook_events.describe_condition(hooks.WHEN[0])]
    english = f"ignored: this condition did not hold: {parts[0]}"
    said = webhook_actions._ignored(english, parts)
    assert type(said) is str and said == english


def test_the_constants_other_modules_compare_with_stay_plain_text():
    for c in (webhook_actions.IGNORED, webhook_actions.WOKE, webhook_actions.WAKE_NONE):
        assert type(c) is str
    from agent_sessions.actions import run_playbook

    assert type(run_playbook.NO_ITEM) is str
    upgraded = store._m(webhook_actions.WAKE_NONE, webhook_actions.WAKE_NONE)
    assert json.loads(upgraded)["id"] == "runs.webhook.wakeNone"
    assert isinstance(stored_text.shown(webhook_actions.WAKE_NONE, upgraded), Msg)
