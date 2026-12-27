"""An automation's stored run sentences read in the operator's language (#2614 L2 T2).

Every sentence of ours that the automation store, runner, loop, recovery and webhook inbox write
into a run's reason, a step's detail, an automation's pause / re-approval reason or a webhook's
last note is a ``runs.*`` message whose English IS the text the column always had
(`runs_text`). Pinned here:

* every ``runs.*`` id the source names, and every constant registered as one, is in the English
  catalog the server reads, and renders to its constant exactly;
* real flows through the store and the runner store a reason that is the old English as a plain
  string and reads German through `view_text.localize`;
* the routes send a refused or skipped run's reason in the operator's language.

The store paths are the conftest sandbox, never a live store.
"""

from __future__ import annotations

import ast
import asyncio
import json
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from agent_sessions import (
    automation_effect_lock as effect_lock,
)
from agent_sessions import (
    automation_runner,
    i18n,
    runs_text,
    session_input,
    template_send,
    view_text,
    webhook_inbox,
    webhooks,
)
from agent_sessions import automations_store as store
from agent_sessions.notify_text import Msg
from agent_sessions.routes import automations as routes
from test_automations import _orphan

SRC = Path(store.__file__).resolve().parent
EN = json.loads((SRC / "locales" / "en" / "runs.json").read_text(encoding="utf-8"))
DE = json.loads((SRC / "locales" / "de" / "runs.json").read_text(encoding="utf-8"))
SESSION = "claude:11111111-2222-3333-4444-555555555555"


@pytest.fixture(autouse=True)
def _strict(monkeypatch):
    """A message whose English is not the text raises here instead of reading plain English."""
    monkeypatch.setattr(runs_text, "STRICT", True)
    monkeypatch.setenv("AGENT_SESSIONS_AUTOMATION_LOOP", "1")
    monkeypatch.setattr(effect_lock, "WRITER_WAIT_S", 0.2)
    automation_runner._TASKS.clear()
    yield
    automation_runner._TASKS.clear()


def _de(x: object) -> object:
    return view_text.localize(x, "de")


def _plain(x: object) -> str:
    assert isinstance(x, str)
    return str.__str__(x)


# ---- (a) the catalog ----------------------------------------------------------------------------


def _clause_keys(node: ast.Call) -> set[str]:
    """``runs_text.why("k")`` / ``skip(english, "k")`` / ``again(english, "k")``: ``why.k``."""
    f = node.func
    if isinstance(f, ast.Attribute) and isinstance(f.value, ast.Name) and f.value.id == "runs_text":
        name = f.attr
    elif isinstance(f, ast.Name) and f.id in ("_skip", "_again"):
        name = f.id
    else:
        return set()
    if name == "why" and node.args and isinstance(node.args[0], ast.Constant):
        return {f"why.{node.args[0].value}"}
    if name in ("skip", "_skip", "again", "_again") and len(node.args) == 2:
        last = node.args[1]
        if isinstance(last, ast.Constant) and isinstance(last.value, str):
            return {f"why.{last.value}"}
    return set()


def test_every_runs_message_the_server_names_is_in_the_english_catalog():
    used: set[str] = set()
    for path in SRC.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                if node.value.startswith("runs.") and " " not in node.value:
                    used.add(node.value.removeprefix("runs."))
            if isinstance(node, ast.Call):
                used |= _clause_keys(node)
    plain = {u for u in used if not u.endswith(".")}
    assert len(plain) > 100
    assert not plain - set(EN), sorted(plain - set(EN))
    # Nothing the code no longer names is left in the catalog, and German has every key.
    assert not set(EN) - plain, sorted(set(EN) - plain)
    assert set(DE) == set(EN)
    assert list(EN) == sorted(EN) and list(DE) == sorted(DE)


def test_every_registered_constant_renders_its_exact_english_and_reads_german():
    known = runs_text.known()
    for name in (
        "PARTIAL_REASON",
        "INTERRUPTED_REASON",
        "CAP_DETAIL",
        "PAUSED_BY_OPERATOR",
        "CHANGED_REASON",
        "RECEIPT_MISMATCH",
    ):
        assert getattr(store, name) in known, name
    assert automation_runner.LOCK_BUSY in known and automation_runner.CLOSED_BY_SWEEP in known
    for english in known:
        said = runs_text.upgrade(english)
        assert isinstance(said, Msg), english
        assert said == english and _plain(said) == english
        # A constant stays the plain English its importers compare with; nothing renders at import.
        assert type(english) is str
        de = view_text.render(said, "de")
        assert isinstance(de, str) and de and de != english, english


def test_a_skip_keeps_its_clause_when_the_prefix_is_stripped():
    for reason in (store.CHANGED_REASON, store.SUPERSEDED_REASON, store.ANSWERED_REASON):
        clause = runs_text.clause(reason)
        assert isinstance(clause, Msg) and clause == reason.removeprefix("skipped: ")
    assert runs_text.clause("skipped: someone else's words") == "someone else's words"


def test_another_modules_sentence_leaves_the_whole_sentence_plain_english():
    english = "a folder check said no — it needs your approval again"
    out = runs_text.said_with(english, "runs.run.driftRefused", "drift", "a folder check said no")
    assert out == english and not isinstance(out, Msg)
    # One of ours goes in, one level deep.
    drift = automation_runner._folder_changed()
    out = automation_runner._needs_approval(drift)
    assert isinstance(out, Msg) and out == f"{drift} — it needs your approval again"
    assert _de(out) == (
        "der Arbeitsordner hat sich geändert, seit du diese Automation freigegeben hast – "
        "die Automation braucht deine Freigabe erneut"
    )


# ---- (b) real flows -----------------------------------------------------------------------------


def _send_config(**over) -> dict:
    cfg = {
        "name": "nightly nudge",
        "trigger": {"kind": "manual"},
        "action": {"kind": "send_to_session", "session_key": SESSION, "message": {"text": "go"}},
        "policy": {},
    }
    cfg.update(over)
    return cfg


def _made(cfg: dict) -> str:
    aid = routes._create(cfg)["id"]
    pub = routes.public(store.get(aid))
    routes._enable(
        aid, {"revision": pub["revision"], "consent": True, "scope_digest": pub["scope_digest"]}
    )
    return aid


def _manual_run(aid: str) -> dict:
    res = store.begin_run(aid, trigger="manual", slot=f"manual:{time.time_ns()}", fire_at=None)
    assert res["claimed"], res
    return res["run"]


@pytest.fixture
def spawned(monkeypatch):
    out: list[dict] = []
    monkeypatch.setattr(automation_runner, "spawn", lambda run, registry=None: out.append(run))
    return out


@pytest.fixture
def target(monkeypatch):
    """A session that is not running: every send is refused before a byte."""
    state = {"live": False}
    monkeypatch.setattr(
        template_send, "resolve_target", lambda key: ("claude:phys", "/home/somebody/work")
    )
    monkeypatch.setattr(session_input, "is_live", lambda key: state["live"])
    return state


def test_a_skipped_claim_and_its_step_read_german(spawned):
    aid = _made(_send_config(policy={"max_runs_per_day": 1}))
    store.finish_run(_manual_run(aid)["id"], "ok")
    res = store.begin_run(aid, trigger="manual", slot="manual:two", fire_at=None)
    run = store.get_run(res["run"]["id"])
    assert _plain(run["reason"]) == "skipped: daily cap reached"
    assert _de(run["reason"]) == "übersprungen: Tageslimit erreicht"
    assert [_de(s["detail"]) for s in run["steps"]] == ["übersprungen: Tageslimit erreicht"]
    first = store.list_runs(aid)["runs"][-1]
    assert _plain(store.get_run(first["id"])["steps"][0]["detail"]).startswith("slot manual:")
    assert _de(store.get_run(first["id"])["steps"][0]["detail"]).startswith("Termin manual:")


def test_a_refused_send_and_the_pause_after_failures_read_german(target):
    aid = _made(_send_config(policy={"pause_after_failures": 2}))
    for _ in range(2):
        res = asyncio.run(automation_runner.execute(_manual_run(aid), registry=None))
    run = store.get_run(res["run"]["id"])
    assert run["outcome"] == "refused"
    assert _plain(run["reason"]) == "the session isn't running — nothing was started instead"
    assert _de(run["reason"]) == "die Sitzung läuft nicht – stattdessen wurde nichts gestartet"
    row = store.get(aid)
    assert _plain(row["paused_reason"]) == "paused after 2 failed runs in a row"
    assert _de(row["paused_reason"]) == "nach 2 fehlgeschlagenen Läufen in Folge pausiert"


def test_an_interrupted_run_reads_german():
    aid = _made(_send_config())
    run = _manual_run(aid)
    _orphan(run["id"])
    assert run["id"] in store.recover_interrupted()
    got = store.get_run(run["id"])
    assert got["reason"] == store.INTERRUPTED_REASON
    assert _de(got["reason"]).startswith("unterbrochen: Ergebnis unbekannt – die App wurde beendet")


def test_a_queued_run_and_its_expiry_read_german():
    aid = _made(_send_config())
    run = _manual_run(aid)
    assert store.requeue(run["id"], "concurrency", automation_runner.LOCK_WAIT)
    got = store.get_run(run["id"])
    assert _de(got["reason"]) == "ein anderer Lauf dieser Automation arbeitet noch"
    store.expire_queued(now=time.time() + 7 * 3600)
    got = store.get_run(run["id"])
    assert _plain(got["reason"]) == "failed: no free slot for 6 h"
    assert _de(got["reason"]) == "fehlgeschlagen: 6 h lang kein freier Platz"


def test_a_close_step_names_the_session_and_reads_german():
    aid = _made(_send_config())
    run = _manual_run(aid)
    store.link(run["id"], session_key=SESSION)
    store.settle_close(run["id"], "session_left_open", automation_runner._at_work())
    (step,) = [s for s in store.get_run(run["id"])["steps"] if s["step"] == "session_left_open"]
    assert _plain(step["detail"]) == "it is still at work"
    assert _de(step["detail"]) == "sie arbeitet noch"
    assert _de(store._for_session(SESSION, automation_runner.CLOSED_BY_SWEEP)) == (
        f"{SESSION}: archiviert, nachdem ihre erste Nachricht erledigt war"
    )


def test_a_lost_delivery_is_the_webhooks_last_note_in_german():
    pub, _secret = webhooks.create("shop repo")
    name = webhook_inbox.put(pub["id"], b"{}", "push", ["a1"], now=1000.0)
    webhook_inbox.release(name)
    (webhook_inbox.root() / name).write_bytes(b"BLSF1\nnot this key")
    told: list = []

    async def never(*_a, **_k):
        return False

    asyncio.run(
        webhook_inbox.drain(never, registry=None, notify=lambda *a: told.append(a), now=5000.0)
    )
    assert told and told[0][3] is True
    note = webhooks.get(pub["id"])["last_note"]
    assert _plain(note) == f"a delivery was lost: {webhook_inbox.UNREADABLE}"
    assert _de(note) == (
        "eine Zustellung ging verloren: ihre gespeicherte Kopie kann nicht gelesen werden "
        "(der Schlüssel oder die Datei hat sich geändert)"
    )


# ---- (c) the routes -----------------------------------------------------------------------------


def _login(auth_cfg):
    from agent_sessions.main import create_app

    c = TestClient(create_app(auth_cfg), base_url="https://testserver")
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": auth_cfg.origin},
    )
    assert r.status_code == 303
    return c, {"X-CSRF-Token": c.get("/api/config").json()["csrf"], "Origin": auth_cfg.origin}


def test_a_skipped_run_and_a_refusal_read_in_the_operators_language(auth_cfg, spawned, monkeypatch):
    aid = _made(_send_config(policy={"max_runs_per_day": 1}))
    never = routes._create(_send_config(name="never approved"))["id"]
    c, hdr = _login(auth_cfg)
    assert c.post(f"/api/automations/{aid}/run", headers=hdr).status_code == 202
    skipped = c.post(f"/api/automations/{aid}/run", headers=hdr).json()
    assert skipped["reason"] == "skipped: daily cap reached"
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    runs = c.get(f"/api/automations/{aid}/runs").json()["runs"]
    assert [r["reason"] for r in runs if r["outcome"] == "skipped"] == [
        "übersprungen: Tageslimit erreicht"
    ]
    one = c.get(f"/api/automations/runs/{skipped['id']}").json()
    assert one["reason"] == "übersprungen: Tageslimit erreicht"
    assert [s["detail"] for s in one["steps"]] == ["übersprungen: Tageslimit erreicht"]
    refused = c.post(f"/api/automations/{never}/run", headers=hdr)
    assert refused.status_code == 409
    assert "diese Automation wurde nie freigegeben" in json.dumps(
        refused.json(), ensure_ascii=False
    )
