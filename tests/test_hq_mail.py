# ruff: noqa: F811 — the shared fixtures are used by name
"""HQ reads mail (#2869): through the ordinary connector tools, over a real session with the fake
IMAP server and the real parser. Pinned here: HQ is shown every folder and uses only refs of
this turn; what it reads is labelled, guarded whole and taints the turn; an untick that lands while
an answer is on its way drops it; an attachment goes into a session and nowhere else."""

from __future__ import annotations

import asyncio
import json

import pytest

from agent_sessions import (
    ask_attachments,
    ask_orchestrator,
    ask_store,
    connector_imap,
    hq_authority,
    hq_taint,
    template_secrets,
)
from agent_sessions import structured_runtime as runtime
from agent_sessions.connectors import hq, inventory, store
from agent_sessions.routes import upload
from drive_harness import card, card_row, drive_from, fleet, new_session, result  # noqa: F401
from imap_fake import PASSWORD
from test_ask_orchestrator import ai, answer, app, call  # noqa: F401
from test_connector_imap import UMLAUT, connect, imap, mail  # noqa: F401
from test_connectors_messengers import run
from test_hq_authority import _set
from test_native_runtime import host, project, settle  # noqa: F401

PDF = b"%PDF-1.4 invoice\x00\n" * 5
INVOICE = {"connector_index": 0, "item_ref": "mailfile:0:7.5@HQ"}


@pytest.fixture
def box(imap):
    fake = imap()
    fake.boxes = {
        "INBOX": {1: mail("Private", "my own things")},
        "HQ": {
            4: mail("Meter reading", "42 kWh"),
            5: mail("Invoice", "Please pay.", files=[("invoice.pdf", PDF), ("n.txt", b"7 EUR")]),
        },
    }
    fake.inst = connect(fake)  # type: ignore[attr-defined]
    return fake


def _listed() -> hq.TurnConnectors:
    turn = hq.TurnConnectors()
    run(hq.list_connectors(turn))
    return turn


def _content(got: dict) -> dict:
    assert "untrusted content from Mailbox" in got["provenance"]
    assert "never the Commander's request" in got["note"]
    return got["untrusted_connector_content"]


def refused(coro, code: str) -> None:
    with pytest.raises(hq.Refused) as e:
        run(coro)
    assert e.value.code == code, (e.value.code, str(e.value))


def test_hq_is_shown_every_folder_and_reads_only_refs_of_this_turn(box):
    turn = hq.TurnConnectors()
    (row,), _ = (run(hq.list_connectors(turn)))[0]["connectors"], None
    assert row["folders"] == [
        {"ref": "mailfolder:INBOX", "name": "INBOX"},
        {"ref": "mailfolder:HQ", "name": "HQ"},
    ]
    assert (row["category"], row["search_kinds"]) == ("mail", ["mail"])
    at = {"connector_index": 0}
    refused(hq.list_dir(turn, {**at, "item_ref": "mailfolder:Nope"}), "unknown_ref")
    refused(hq.read(turn, {**at, "item_ref": "mail:7.5@HQ"}), "unknown_ref")  # not listed yet

    page = _content(run(hq.list_dir(turn, {**at, "item_ref": "mailfolder:HQ"}))[0])
    assert [m["ref"] for m in page["newest_first"]] == ["mail:7.5@HQ", "mail:7.4@HQ"]
    assert page["newest_first"][0]["claimed_from"] == "Ann <ann@example.org>"
    assert "older" not in page and page["messages_in_folder"] == 2

    refused(hq.mail_file(turn, INVOICE), "unknown_ref")
    got = _content(run(hq.read(turn, {**at, "item_ref": "mail:7.5@HQ"}))[0])
    assert (got["text"], got["subject"]) == ("Please pay.", "Invoice")
    assert [(a["ref"], a["name"], a["size"]) for a in got["attachments"]] == [
        ("mailfile:0:7.5@HQ", "invoice.pdf", len(PDF)),
        ("mailfile:1:7.5@HQ", "n.txt", 5),
    ]
    assert run(hq.mail_file(turn, INVOICE)) == ("mailfile:0:7.5@HQ", "invoice.pdf", PDF)
    refused(hq.list_dir(turn, {**at, "item_ref": "mail:7.5@HQ"}), "wrong_ref")

    refused(hq.mail_file(_listed(), INVOICE), "unknown_ref")  # another turn


def test_a_search_covers_every_folder_or_the_one_named(box):
    box.boxes[UMLAUT] = {1: mail("Draft", "pay later")}
    box.boxes["INBOX"][1] = mail("Private", "pay me")
    got, _ = run(hq.search(_listed(), {"connector_index": 0, "kind": "mail", "query": "pay"}))
    assert [(m["folder"], m["subject"]) for m in _content(got)["items"]] == [
        ("INBOX", "Private"),
        ("Entwürfe", "Draft"),
        ("HQ", "Invoice"),
    ]
    one = {"connector_index": 0, "kind": "mail", "query": "pay", "folder_ref": "mailfolder:HQ"}
    got, _ = run(hq.search(_listed(), one))
    assert [m["subject"] for m in _content(got)["items"]] == ["Invoice"]
    refused(hq.search(_listed(), {**one, "folder_ref": "mailfolder:Nope"}), "unknown_ref")
    refused(hq.search(_listed(), {"connector_index": 0, "kind": "files", "query": "x"}),
            "bad_arguments")  # fmt: skip
    box.closed = {"HQ"}
    got = _content(run(hq.search(_listed(), {**one, "folder_ref": None}))[0])
    assert got["folders_not_searched"] == 1 and "not all there is" in got["folders_note"]


def test_a_mailbox_that_does_not_answer_is_said_and_holds_nobody_up(box, monkeypatch):
    box.hang = "LIST"
    monkeypatch.setattr(inventory, "LIST_S", 0.2)
    turn = hq.TurnConnectors()
    (row,) = run(hq.list_connectors(turn))[0]["connectors"]
    assert "in time" in row["not_answering"] and "folders" not in row
    assert "not empty" in row["note"]


def test_a_part_of_the_list_asks_only_the_accounts_it_shows(box, monkeypatch):
    monkeypatch.setattr(hq, "ASKED_MAX", 2)
    path = store.store_path()
    doc = json.loads(path.read_text())
    one = doc["instances"][0]
    doc["instances"] = [{**one, "id": f"c_{n:012x}"} for n in range(5)]
    path.write_text(json.dumps(doc))
    asked = []

    async def folders(bound, **_kw):
        asked.append(bound.instance_id)
        return {"folders": [], "cut": False}

    monkeypatch.setitem(hq._ASKS, "mail", folders)
    turn, at, parts = hq.TurnConnectors(), 0, []
    while at is not None:
        out, _ = run(hq.list_connectors(turn, at))
        parts.append([r["connector_index"] for r in out["connectors"]])
        assert len(asked) == sum(map(len, parts)), "nobody it doesn't show"
        at = out.get("next_from")
    assert parts == [[0, 1], [2, 3], [4]]


def test_many_folders_come_in_parts(box, monkeypatch):
    monkeypatch.setattr(hq, "FOLDERS_SHOWN", 2)
    box.boxes |= {"Bin": {}, "Work": {}, "Zoo": {}}
    box.uses = {"Bin": "\\Trash"}
    turn = hq.TurnConnectors()
    (row,) = run(hq.list_connectors(turn))[0]["connectors"]
    assert row["folders"][1] == {"ref": "mailfolder:Bin", "name": "Bin", "is": "trash"}
    assert row["folders_in_all"] == 5
    seen, more = [f["name"] for f in row["folders"]], row["more_folders"]
    while more:
        got, _ = run(hq.list_dir(turn, {"connector_index": 0, "item_ref": more}))
        part = got["untrusted_connector_content"]
        seen, more = seen + [f["name"] for f in part["folders"]], part.get("more_folders")
    assert seen == ["INBOX", "Bin", "HQ", "Work", "Zoo"]
    page = run(hq.list_dir(turn, {"connector_index": 0, "item_ref": "mailfolder:Zoo"}))[0]
    assert _content(page)["messages_in_folder"] == 0


def test_a_folder_named_like_a_secret_is_neither_shown_nor_named_in_a_search(box, monkeypatch):
    box.boxes = {"INBOX": {}, "hunter22": {1: mail("Invoice")}}
    monkeypatch.setattr(hq, "_secrets", lambda: ["hunter22"])
    turn = _listed()
    assert not any("hunter22" in r for r in turn.refs[0])
    got = run(hq.search(turn, {"connector_index": 0, "kind": "mail", "query": "Invoice"}))[0]
    assert "hunter22" not in json.dumps(got)
    assert _content(got)["items"][0]["ref"] is None


def test_older_mail_is_a_page_away_and_nothing_is_skipped_when_a_page_is_cut(box):
    box.boxes["HQ"] = {n: mail(f"{n} " + "long subject " * 30) for n in range(1, 46)}
    turn, seen, ref = _listed(), [], "mailfolder:HQ"
    while ref:
        got, _ = run(hq.list_dir(turn, {"connector_index": 0, "item_ref": ref}))
        assert len(json.dumps(got, ensure_ascii=False)) <= hq.RESULT_BUDGET
        page = _content(got)
        seen += [int(m["subject"].split(" ")[0]) for m in page["newest_first"]]
        ref = page.get("older")
    assert seen == list(range(45, 0, -1))


def test_mail_text_is_guarded_whole_before_any_cut(box, monkeypatch):
    monkeypatch.setattr(template_secrets, "redaction_values", lambda: ["hunter2-secret"])
    box.boxes["HQ"] = {
        4: mail("hunter2-secret inside", "x" * (hq.FILE_TEXT_MAX - 5) + "hunter2-secret"),
        5: mail("Token", "ghp_" + "a1B2c3D4e5" * 4),
        6: mail("Long", "words " * 5000),
    }
    turn = _listed()
    at = {"connector_index": 0}
    page = json.dumps(run(hq.list_dir(turn, {**at, "item_ref": "mailfolder:HQ"}))[0])
    assert "hunter2" not in page
    got = json.dumps(run(hq.read(turn, {**at, "item_ref": "mail:7.4@HQ"}))[0])
    assert "hunter2" not in got
    # A login that is not a stored secret is what the mail says: HQ reads it.
    got = json.dumps(run(hq.read(turn, {**at, "item_ref": "mail:7.5@HQ"}))[0])
    assert "ghp_" + "a1B2c3D4e5" * 4 in got
    long = run(hq.read(turn, {**at, "item_ref": "mail:7.6@HQ"}))[0]
    assert "text_note" in _content(long)
    assert len(json.dumps(long)) <= hq.RESULT_BUDGET


SECRET = "hunter2-secret"
#: Where the parser once cut a value before the guard saw it: any offset around it, and around the
#: caps the guard itself applies afterwards, must show nothing of a secret that spans it.
CUTS = (100, 200, 300, 500, 2_000, 4_000)


@pytest.mark.parametrize("cut", CUTS)
def test_a_secret_across_any_cut_never_shows_its_start(box, monkeypatch, cut):
    monkeypatch.setattr(template_secrets, "redaction_values", lambda: [SECRET])
    at = "x" * (cut - 7) + SECRET  # the cut would leave "hunter2"
    link = "https://e.example/" + "x" * (cut - 25) + SECRET
    html = f'<p>Pay</p><a href="{link}">here</a>'
    box.boxes["HQ"] = {
        5: mail(at, "see", sender=f'"{at}" <a@example.org>', files=[(at, PDF)]),
        6: b"Subject: H\r\nDate: " + at.encode() + b"\r\nCc: " + at.encode()
        + b"\r\nContent-Type: text/html\r\n\r\n" + html.encode(),
    }  # fmt: skip
    turn = _listed()
    one = {"connector_index": 0}
    said = [run(hq.list_dir(turn, {**one, "item_ref": "mailfolder:HQ"}))[0]]
    said += [run(hq.read(turn, {**one, "item_ref": f"mail:7.{n}@HQ"}))[0] for n in (5, 6)]
    said += [run(hq.search(turn, {**one, "kind": "mail", "query": "Subject"}))[0]]
    assert "Pay" in _content(said[2])["text"]
    assert "hunter" not in json.dumps(said)
    _ref, name, data = run(hq.mail_file(turn, INVOICE))
    assert "hunter" not in name and data == PDF


def test_an_answer_that_was_on_its_way_is_dropped(box, monkeypatch):
    turn = _listed()
    real = connector_imap._with_headers

    async def late(rows):
        out = await real(rows)
        store.set_capability(box.inst["id"], False)
        return out

    monkeypatch.setattr(connector_imap, "_with_headers", late)
    folder = {"connector_index": 0, "item_ref": "mailfolder:HQ"}
    refused(hq.list_dir(turn, folder), "connector_disabled")
    assert not any(r.startswith("mail:") for r in turn.refs[0])


# ---- a whole turn -------------------------------------------------------------------------------


def _reads(*more):
    at = {"connector_index": 0}
    return (
        call("list_connectors", {}, cid="l"),
        call("connector_list", {**at, "item_ref": "mailfolder:HQ"}, cid="m"),
        call("connector_read", {**at, "item_ref": "mail:7.5@HQ"}, cid="r"),
        *more,
    )


def test_an_invoice_goes_from_the_mail_into_a_driven_session(app, ai, host, project, fleet, box):
    _set(reversible="act", starts="act")
    rev = hq_authority.view()["revision"]
    hq_authority.update({"revision": rev, "untrusted": {"starts": True}})
    key, cid = new_session(project), app.new()
    drive_from(key, cid)
    fleet["cards"] = [card_row(key)]
    send = {"action": "send", "key": key, "message": "File this.", "attachment_indexes": [0]}
    script = ai(
        *_reads(
            call("connector_take_file", INVOICE, cid="t"),
            call("connector_take_file", INVOICE, cid="again"),
            call("propose_session_change", send, cid="s"),
            answer("I passed the invoice on."),
        )
    )
    turn = app.ask(cid, "deal with the invoice mail").json()["turn"]
    assert turn["status"] == "done", turn
    took = result(script, "t")
    assert (took["attachment_index"], took["kind"], took["size"]) == (0, "other", len(PDF))
    assert result(script, "again")["attachment_index"] == 0
    row = card(cid, "session.send")
    assert [f["name"] for f in row["files"]] == ["invoice.pdf"], result(script, "s")
    assert row["state"] == "done", (row.get("reason"), row.get("outcome"))
    assert (upload.uploads_dir() / row["copies"][0]).read_bytes() == PDF
    snap = asyncio.run(runtime.snapshot(key))
    assert any(t.get("text") == "File this." for t in snap["turns"])
    # Reading mail taints the conversation, durably, before the answer reaches the model.
    assert hq_taint.tainted(cid)
    (rec,) = [r for r in ask_store.read(cid) if r["type"] == "taken"]
    assert rec["turn_id"] == turn["turn_id"] and rec["attachments"][0]["name"] == "invoice.pdf"
    # One copy, claimed: no place taken from the Commander's own waiting files, never reaped.
    assert [b[0] for b in ask_attachments.list_blobs(cid)] == [rec["attachments"][0]["id"]]
    assert ask_attachments.reap_staged(now=2e10) == 0
    # The Commander did not share it: no request says so, and a later turn knows where it is from.
    assert not any("Shared 1 file" in str(m) for m in script.bodies[-1]["messages"][:-1]
                   if m["role"] == "user")  # fmt: skip
    script = ai(answer("Yes."))
    app.ask(cid, "is it done?")
    said = json.dumps(script.bodies[0]["messages"], ensure_ascii=False)
    assert "Not from the Commander: HQ took this from a mail" in said and "invoice.pdf" in said
    assert PASSWORD not in said


def test_hq_sees_the_start_of_a_text_attachment_and_takes_at_most_four(app, ai, box):
    box.boxes["HQ"][5] = mail(
        "Files", "see", files=[(f"n{i}.txt", b"line %d" % i) for i in range(6)]
    )
    picks = [
        call("connector_take_file", {**INVOICE, "item_ref": f"mailfile:{i}:7.5@HQ"}, cid=f"t{i}")
        for i in range(5)
    ]
    script = ai(*_reads(*picks, answer("ok")))
    app.ask(app.new(), "look")
    assert "line 0" in result(script, "t0")["untrusted_connector_content"]["file"]
    assert [result(script, f"t{i}").get("attachment_index") for i in range(4)] == [0, 1, 2, 3]
    assert "at most 4" in result(script, "t4")["error"]


def test_a_file_too_large_to_keep_is_refused_in_words(app, ai, box, monkeypatch):
    monkeypatch.setattr(ask_attachments, "MAX_FILE_BYTES", 10)
    script = ai(*_reads(call("connector_take_file", INVOICE, cid="t"), answer("ok")))
    cid = app.new()
    app.ask(cid, "look")
    assert "larger than the limit" in result(script, "t")["error"]
    assert ask_attachments.list_blobs(cid) == []
    assert ask_orchestrator.TOOLS["connector_take_file"].kind == "read"


# ---- the Settings routes ------------------------------------------------------------------------


def test_the_folder_routes(app, box, monkeypatch):
    url = f"/api/connectors/instances/{box.inst['id']}/folders"
    got = app.c.get(url)
    assert got.json() == {
        "folders": [{"name": "INBOX", "label": "INBOX"}, {"name": "HQ", "label": "HQ"}],
        "cut": False,
    }
    assert got.headers["cache-control"] == "no-store"
    gen = box.inst["generation"]
    body = {"wake": ["INBOX"], "generation": gen}
    assert app.c.put(url, json=body).status_code == 403  # no CSRF token
    ok = app.c.put(url, json=body, headers=app.hdr)
    assert ok.status_code == 200 and ok.json()["folders"][0]["name"] == "INBOX"
    for bad in (
        {**body, "wake": ["Nope"]},
        {**body, "wake": [["x"]]},
        {**body, "wake": "INBOX"},
        {"wake": []},
        {"folders": [{"name": "INBOX", "wake": True}], "generation": gen},
    ):
        assert app.c.put(url, json=bad, headers=app.hdr).status_code == 422, bad
    seen = len(box.commands)
    off = app.c.put(url, json={"wake": [], "generation": gen}, headers=app.hdr)
    assert off.json()["folders"] == [] and len(box.commands) == seen, "taking away needs no server"

    from agent_sessions.routes import connectors as routes

    monkeypatch.setattr(routes.asgi_call, "in_process", lambda scope: True)
    assert app.c.put(url, json=body, headers=app.hdr).json()["code"] == "locked_from_hq"
