# ruff: noqa: F811 — the shared fixtures are used by name
"""HQ files into the Commander's Nextcloud (#2875): whole turns against a fake server, in the
default mode. Pinned here: switched off nothing is offered; HQ names folders and files by refs of
this turn only and writes inside chosen folders only; each step is one line with Undo that names
the account; Undo works from the record of a confirmed step, after a restart too, and says so when
something changed since; a lost answer offers none; and after mail was read, a turn HQ starts
itself files only what it took from a mail."""

from __future__ import annotations

import asyncio
import json
from urllib.parse import urlsplit

import pytest

from agent_sessions import (
    asgi_call,
    ask_attachments,
    ask_operations,
    ask_orchestrator,
    ask_proposals,
    ask_storage,
    ask_store,
    connector_http,
    hq_authority,
    hq_mail_limit,
    prompts,
    template_secrets,
)
from agent_sessions.connectors import kinds, store
from agent_sessions.connectors.adapters import nextcloud
from drive_harness import cards, result
from test_ask_operations import _confirm, ai, answer, call, live  # noqa: F401
from test_connector_imap import imap  # noqa: F401
from test_connectors_nextcloud import HOST_IP, ORIGIN, _ready
from test_connectors_nextcloud_write import DOC, approved, cloud  # noqa: F401
from test_hq_authority import _operator
from test_hq_mail import INVOICE, PDF, box  # noqa: F401
from test_hq_mail_limit import _mail_turn, default_mode  # noqa: F401
from test_hq_proactive import _run_real
from test_hq_undo import _cards, _settled, _undo

BASE = "/api/connectors/instances"
INTO = f"folder:{DOC}/"


def step(args: dict, cid: str = "p"):
    return call("propose_storage", {"connector_index": 0, **args}, cid=cid)


LIST = call("list_connectors", {}, cid="l")


def look(ref: str = INTO, cid: str = "d"):
    return call("connector_list", {"connector_index": 0, "item_ref": ref}, cid=cid)


@pytest.fixture
def inst(live, cloud, approved):
    got = _ready()
    r = live.c.put(
        f"{BASE}/{got['id']}/write-folders",
        json={"folders": [DOC], "generation": got["generation"]},
        headers=live.hdr,
    )
    assert r.status_code == 200, r.text
    assert r.json()["write_folders"] == [DOC]
    return got


def ask(live, ai, *steps, files: tuple[tuple[str, bytes], ...] = ()):
    script = ai(*steps, answer("ok"))
    cid = live.new()
    ids = []
    for name, data in files:
        aid = ask_attachments.new_aid()
        ask_attachments.publish(cid, aid, name, data)
        ids.append(aid)
    r = live.ask(cid, "file it", **({"attachments": ids} if ids else {}))
    assert r.status_code == 200, r.text
    return cid, script


def undo(live, cid, n: int = 0) -> dict:
    """Tap Undo on card ``n`` and wait: the undo's own card."""
    card = _cards(live, cid)[n]
    before = len(_cards(live, cid))
    r = _undo(live, card["action_id"])
    assert r.status_code == 202, r.text
    return _settled(live, cid, before + 1)[-1]


# ---- the grant, and off -------------------------------------------------------------------------


def test_approved_nothing_is_chosen_until_he_chooses_it(live, ai, cloud):
    assert kinds.STORAGE_WRITE_APPROVED is True
    got = _ready()
    assert store.public(got, store._bundled())["write_folders"] == []
    _cid, script = ask(live, ai, LIST, step({"action": "make_folder", "folder_ref": INTO}))
    assert "error" in result(script, "p")
    assert cloud.writes == []


def test_switched_off_nothing_is_offered_and_nothing_can_be_chosen(live, ai, cloud, monkeypatch):
    monkeypatch.setattr(kinds, "STORAGE_WRITE_APPROVED", False)
    got = _ready()
    assert "write_folders" not in store.public(got, store._bundled())
    offered = [t["function"]["name"] for t in ask_orchestrator.tool_specs()]
    assert ask_storage.TOOL not in offered and "connector_list" in offered
    _cid, script = ask(live, ai, LIST, step({"action": "make_folder", "folder_ref": INTO}))
    assert "files_into" not in json.dumps(result(script, "l"))
    assert result(script, "p")["error"] == prompts.for_model(ask_storage.NOT_YET)
    url = f"{BASE}/{got['id']}/write-folders"
    assert live.c.get(url).status_code == 409
    body = {"folders": [DOC], "generation": got["generation"]}
    assert live.c.put(url, json=body, headers=live.hdr).status_code == 409
    assert cloud.writes == []


# ---- choosing the folders --------------------------------------------------------------------


def test_the_page_shows_the_accounts_folders_and_who_else_sees_them(live, cloud, inst):
    url = f"{BASE}/{inst['id']}/write-folders"
    cloud.put("Group", None)
    cloud.put("From Ann", None)
    cloud.shared = {"Documents": "out", "From Ann": "SRGDNVCK", "Group": "RGMCK"}

    def names(path):
        r = live.c.get(url, params={"path": path})
        assert r.status_code == 200, r.text
        return {f["path"]: f["shared"] for f in r.json()["folders"]}

    assert names("") == {"Documents": True, "From Ann": True, "Group": True, "Private": False}
    assert names("Documents") == {DOC: True}, "a folder inside a shared one is shared"
    assert names(DOC) == {f"{DOC}/2026": True}, "files are not folders"
    assert names("Private") == {}
    assert live.c.get(url, params={"path": "../x"}).status_code == 409
    assert live.c.get(url, params={"path": "Nope"}).status_code == 502
    assert live.c.get(url).json() == {"chosen": [{"path": DOC, "gone": False, "shared": True}]}

    def save(folders, gen=inst["generation"]):
        body = {"folders": folders, "generation": gen}
        return live.c.put(url, json=body, headers=live.hdr)

    assert save([DOC, "Private"]).json()["write_folders"] == [DOC, "Private"]
    for bad in ([DOC, "Nope"], [f"{DOC}/bill.pdf"], [""], [DOC, DOC], "x"):
        assert save(bad).status_code == 422, bad
    del cloud.tree["Private"]
    gone = live.c.get(url).json()["chosen"][1]
    assert gone == {"path": "Private", "gone": True, "shared": False}
    assert save(["Private"]).status_code == 200, "one already chosen needs no look"
    assert save([]).json()["write_folders"] == []
    assert "write_folders" not in store.read()["instances"][0]


def test_hq_can_never_choose_a_folder(live, cloud, inst):
    r = asyncio.run(
        asgi_call.call(
            live.app,
            _operator(live),
            "PUT",
            f"{BASE}/{inst['id']}/write-folders",
            {"folders": ["Private"], "generation": inst["generation"]},
        )
    )
    assert r.status == 403
    assert store.read()["instances"][0]["write_folders"] == [DOC]


# ---- filing ----------------------------------------------------------------------------------


def test_a_shared_file_is_filed_and_undo_puts_it_aside(live, ai, cloud, inst):
    cid, script = ask(
        live, ai, LIST,
        step({"action": "upload", "attachment_index": 0, "folder_ref": INTO}),
        files=(("rent.pdf", PDF),),
    )  # fmt: skip
    (row,) = result(script, "l")["connectors"]
    assert row["files_into"] == [{"ref": INTO, "path": f"/{DOC}"}]
    assert row["account"], "HQ can say whose files these are"
    got = result(script, "p")
    assert got["ran"] == "done", got
    assert got["item_ref"] == f"doc:{DOC}/rent.pdf"
    assert cloud.tree[f"{DOC}/rent.pdf"]["data"] == PDF
    (card,) = _cards(live, cid)
    assert card["line"] is True and card["can_undo"] is True
    assert "account “" in card["summary"] and "Documents / Accounting / rent.pdf" in card["summary"]
    assert card["files"] == [{"name": "rent.pdf", "kind": "other", "size": len(PDF)}]

    done = undo(live, cid)
    assert (done["state"], done["line"]) == ("done", True), done
    assert "HQ undone / rent.pdf" in done["summary"]
    assert f"{DOC}/rent.pdf" not in cloud.tree
    assert cloud.tree[f"{DOC}/HQ undone/rent.pdf"]["data"] == PDF, "put aside, never deleted"
    assert _undo(live, card["action_id"]).status_code == 409


def test_a_folder_a_file_in_it_and_a_rename_in_one_turn(live, ai, cloud, inst):
    bill = f"doc:{DOC}/bill.pdf"
    cid, script = ask(
        live, ai, LIST, look(),
        step({"action": "make_folder", "folder_ref": INTO, "name": "2027"}, "a"),
        step({"action": "move", "item_ref": bill, "folder_ref": f"{INTO}2027/"}, "b"),
        step({"action": "move", "item_ref": f"doc:{DOC}/2027/bill.pdf", "name": "a.pdf"}, "c"),
    )  # fmt: skip
    assert [result(script, c)["ran"] for c in "abc"] == ["done"] * 3
    assert f"{DOC}/2027/a.pdf" in cloud.tree and f"{DOC}/bill.pdf" not in cloud.tree
    # The rename first, then the move, then the folder, which is empty again by then.
    assert "moved back to" in undo(live, cid, 2)["summary"]
    assert "holds something" not in undo(live, cid, 1)["summary"]
    assert f"{DOC}/bill.pdf" in cloud.tree
    assert undo(live, cid, 0)["state"] == "done"
    assert f"{DOC}/HQ undone/2027" in cloud.tree


@pytest.mark.parametrize(
    "args",
    [
        {"action": "upload", "attachment_index": 0, "folder_ref": "folder:Private/"},
        {"action": "make_folder", "folder_ref": "folder:Documents/", "name": "x"},
        {"action": "make_folder", "folder_ref": INTO, "name": "a/b"},
        {"action": "make_folder", "folder_ref": INTO, "name": ".htaccess"},
        {"action": "make_folder", "folder_ref": INTO, "name": ".."},
        {"action": "make_folder", "folder_ref": INTO},
        {"action": "move", "item_ref": INTO, "name": "renamed"},  # the chosen folder itself
        {"action": "move", "item_ref": "doc:Private/diary.txt", "folder_ref": INTO},
        {"action": "move", "item_ref": f"doc:{DOC}/bill.pdf", "folder_ref": "folder:Private/"},
        {"action": "move", "item_ref": f"doc:{DOC}/bill.pdf"},
        {"action": "move", "item_ref": f"doc:{DOC}/never-listed.pdf", "name": "x"},
        {"action": "upload", "attachment_index": 1, "folder_ref": INTO},
        {"action": "upload", "attachment_index": True, "folder_ref": INTO},
        {"action": "delete", "item_ref": f"doc:{DOC}/bill.pdf"},
    ],
)
def test_nothing_outside_a_chosen_folder_or_this_turns_refs(live, ai, cloud, inst, args):
    cid, script = ask(
        live, ai, LIST, look("folder:", "0"), look("folder:Documents/", "1"),
        look("folder:Private/", "2"), look(cid="3"), step(args), files=(("rent.pdf", PDF),),
    )  # fmt: skip
    assert "refused" in result(script, "p")["error"], result(script, "p")
    assert cloud.writes == [] and cards(cid) == []


def test_nothing_new_is_made_where_undo_puts_things(live, ai, cloud, inst):
    """Undo could not move it out of there again (Hermes on #2880)."""
    undone = f"{INTO}HQ undone/"
    cloud.put(f"{DOC}/HQ undone", None)
    cloud.put(f"{DOC}/HQ undone/old", None)
    cloud.put(f"{DOC}/HQ undone/old.pdf", b"old")
    cid, script = ask(
        live, ai, LIST, look(cid="1"), look(undone, "2"),
        step({"action": "make_folder", "folder_ref": INTO, "name": "hq Undone"}, "a"),
        step({"action": "upload", "attachment_index": 0, "folder_ref": INTO}, "b"),
        step({"action": "upload", "attachment_index": 0, "folder_ref": undone, "name": "r.pdf"},
             "c"),
        step({"action": "make_folder", "folder_ref": f"{undone}old/", "name": "x"}, "d"),
        step({"action": "move", "item_ref": f"doc:{DOC}/HQ undone/old.pdf", "folder_ref": INTO},
             "e"),
        files=(("HQ undone", PDF),),
    )  # fmt: skip
    for c in "abcd":
        assert "the folder Undo puts files into" in result(script, c)["error"], c
    assert result(script, "e")["ran"] == "done", "taking something out again is an ordinary move"
    assert len(cloud.writes) == 1 and len(cards(cid)) == 1
    assert undo(live, cid)["state"] == "done"
    assert f"{DOC}/HQ undone/old.pdf" in cloud.tree


def test_a_taken_name_is_said_and_nothing_is_replaced(live, ai, cloud, inst):
    cid, script = ask(
        live, ai, LIST,
        step({"action": "upload", "attachment_index": 0, "folder_ref": INTO, "name": "bill.pdf"}),
        files=(("rent.pdf", PDF),),
    )  # fmt: skip
    got = result(script, "p")
    assert got["ran"] == "failed" and "already there" in got["outcome"] and "item_ref" not in got
    assert cloud.tree[f"{DOC}/bill.pdf"]["data"] == b"%PDF bill"
    assert "can_undo" not in _cards(live, cid)[0]


def test_a_lost_answer_says_so_and_offers_no_undo(live, ai, cloud, inst):
    cloud.after = 504
    cid, script = ask(
        live, ai, LIST,
        step({"action": "make_folder", "folder_ref": INTO, "name": "2027"}, "a"),
        step({"action": "upload", "attachment_index": 0, "folder_ref": INTO}, "b"),
        files=(("rent.pdf", PDF),),
    )  # fmt: skip
    for c in "ab":
        assert "answer was lost" in result(script, c)["outcome"]
    for card, entry in zip(_cards(live, cid), cards(cid), strict=True):
        assert "can_undo" not in card and "made" not in entry
        assert _undo(live, card["action_id"]).status_code == 422


def test_an_unknown_end_is_never_called_done(live, ai, cloud, inst):
    cloud.write = lambda request, rel: __import__("httpx").Response(502)
    cid, script = ask(
        live, ai, LIST, step({"action": "make_folder", "folder_ref": INTO, "name": "2027"})
    )
    assert result(script, "p")["ran"] == "unconfirmed"
    assert len(cloud.writes) == 1
    assert "can_undo" not in _cards(live, cid)[0]


@pytest.mark.parametrize("during", ["the look", "the token fetch of the write"])
def test_a_grant_that_ends_before_the_request_stops_it(live, ai, cloud, inst, monkeypatch, during):
    def he_changes_the_mode():
        rev = hq_authority.view()["revision"]
        hq_authority.update({"revision": rev, "mode": "advanced"})

    looks, token = nextcloud.facts, connector_http._credential
    write, writing = connector_http._write_once, []

    async def facts(bound, path):
        got = await looks(bound, path)
        he_changes_the_mode()
        return got

    async def write_once(*a, **kw):
        writing.append(True)
        return await write(*a, **kw)

    def credential(bound):
        if writing:
            he_changes_the_mode()
        return token(bound)

    if during == "the look":
        monkeypatch.setattr(nextcloud, "facts", facts)
    else:
        monkeypatch.setattr(connector_http, "_write_once", write_once)
        monkeypatch.setattr(connector_http, "_credential", credential)
    cid, script = ask(
        live, ai, LIST, step({"action": "make_folder", "folder_ref": INTO, "name": "2027"})
    )
    assert result(script, "p")["ran"] is False, result(script, "p")
    assert cloud.writes == []
    assert cards(cid)[0]["state"] == "pending"


def test_another_account_or_a_folder_taken_back_makes_a_card_out_of_date(live, ai, cloud, inst):
    hq_authority.update({"revision": hq_authority.view()["revision"], "mode": "advanced"})
    make = step({"action": "make_folder", "folder_ref": INTO, "name": "2027"})
    cid, _script = ask(live, ai, LIST, make)
    (card,) = _cards(live, cid)
    assert card["state"] == "pending", "in Advanced it asks, as anything external does"
    store.set_write_folders(inst["id"], [], inst["generation"], set())
    r = _confirm(live, card["action_id"])
    assert r.status_code == 202, r.text
    assert _settled(live, cid, 1)[0]["state"] == "stale"
    assert cloud.writes == []


def test_a_file_replaced_while_the_card_waited_is_not_moved(live, ai, cloud, inst):
    hq_authority.update({"revision": hq_authority.view()["revision"], "mode": "advanced"})
    rename = step({"action": "move", "item_ref": f"doc:{DOC}/bill.pdf", "name": "b.pdf"})
    cid, _script = ask(live, ai, LIST, look(), rename)
    cloud.put(f"{DOC}/bill.pdf", b"%PDF another one")
    assert _confirm(live, _cards(live, cid)[0]["action_id"]).status_code == 202
    card = _settled(live, cid, 1)[0]
    assert card["state"] == "failed" and "changed since" in card["summary"]
    assert cloud.writes == []


def test_a_file_that_is_a_secret_by_now_is_not_filed(live, ai, cloud, inst):
    hq_authority.update({"revision": hq_authority.view()["revision"], "mode": "advanced"})
    file = step({"action": "upload", "attachment_index": 0, "folder_ref": INTO})
    cid, _script = ask(live, ai, LIST, file, files=(("rent.pdf", PDF),))
    (f,) = cards(cid)[0]["files"]
    ask_attachments.write_meta(cid, f["id"], "rent.pdf", "text", secret=True)
    assert _confirm(live, _cards(live, cid)[0]["action_id"]).status_code == 202
    card = _settled(live, cid, 1)[0]
    assert card["state"] == "failed" and "secret" in card["summary"]
    assert cloud.writes == []


# ---- Undo -------------------------------------------------------------------------------------


@pytest.fixture
def filed(live, ai, cloud, inst):
    cid, script = ask(
        live, ai, LIST,
        step({"action": "upload", "attachment_index": 0, "folder_ref": INTO}),
        files=(("rent.pdf", PDF),),
    )  # fmt: skip
    assert result(script, "p")["ran"] == "done"
    return cid


def test_undo_after_a_restart_under_a_taken_name(live, cloud, filed):
    ask_operations._TASKS.clear()
    nextcloud._BUSY.clear()
    cloud.put(f"{DOC}/HQ undone", None)
    cloud.put(f"{DOC}/HQ undone/rent.pdf", b"an older one")
    assert "HQ undone / rent (2).pdf" in undo(live, filed)["summary"]
    assert cloud.tree[f"{DOC}/HQ undone/rent.pdf"]["data"] == b"an older one"
    assert cloud.tree[f"{DOC}/HQ undone/rent (2).pdf"]["data"] == PDF


def _change(live, cloud, inst):
    cloud.put(f"{DOC}/rent.pdf", b"his edit")


def _gone(live, cloud, inst):
    cloud.tree["Private/rent.pdf"] = cloud.tree.pop(f"{DOC}/rent.pdf")


def _another_file(live, cloud, inst):
    del cloud.tree[f"{DOC}/rent.pdf"]
    cloud.put(f"{DOC}/rent.pdf", PDF)


def _folder_removed(live, cloud, inst):
    store.set_write_folders(inst["id"], [], inst["generation"], set())


def _a_file_in_the_way(live, cloud, inst):
    cloud.put(f"{DOC}/HQ undone", b"a file")


@pytest.mark.parametrize(
    ("change", "said"),
    [
        (_change, "changed since"),
        (_gone, "isn't there any more"),
        (_another_file, "changed since"),
        (_folder_removed, "may not file into that folder now"),
        (_a_file_in_the_way, "can't be used there"),
    ],
)
def test_undo_leaves_alone_what_changed_since(live, cloud, inst, filed, change, said):
    change(live, cloud, inst)
    before = {p: n["data"] for p, n in cloud.tree.items()}
    done = undo(live, filed)
    assert done["state"] == "failed" and said in done["summary"], done
    assert {p: n["data"] for p, n in cloud.tree.items()} == before
    assert _cards(live, filed)[0]["can_undo"] is True, "it stays offered"


def test_undo_never_reaches_another_account(live, cloud, inst, filed):
    doc = store.patch(inst["id"], {"account": "helper", "token": "other-pass"})
    assert "write_folders" not in doc
    r = _undo(live, _cards(live, filed)[0]["action_id"])
    assert r.status_code == 409 and "no longer available" in r.json()["detail"]


def test_a_folder_that_got_something_since_stays(live, ai, cloud, inst):
    cid, _s = ask(
        live, ai, LIST, step({"action": "make_folder", "folder_ref": INTO, "name": "2027"})
    )
    cloud.put(f"{DOC}/2027/his.txt", b"x")
    done = undo(live, cid)
    assert done["state"] == "failed" and "something else was put into" in done["summary"]
    assert f"{DOC}/2027/his.txt" in cloud.tree


def test_a_record_that_no_longer_passes_the_guard_or_its_shape_offers_nothing(filed, monkeypatch):
    (entry,) = cards(filed)
    assert entry["made"]["path"] == f"{DOC}/rent.pdf"
    monkeypatch.setattr(template_secrets, "redaction_values", lambda: ["Accounting"])
    got = ask_proposals._update(filed, entry["id"], reason="")
    assert "made" not in got
    for bad in ({"path": "../x"}, {"path": ""}, {"file_id": ""}, {"etag": "x"}, {"dir": 1},
                {"connection": "x"}, {"extra": 1}):  # fmt: skip
        with pytest.raises(ValueError, match="filing record"):
            ask_store._admit_made("storage.upload", {**entry["made"], **bad}, [])
    with pytest.raises(ValueError, match="filing record"):
        ask_store._admit_made("project.rename", entry["made"], [])


# ---- after mail --------------------------------------------------------------------------------


def test_a_turn_hq_started_after_mail_files_only_what_came_by_mail(
    live, ai, cloud, inst, box, monkeypatch
):
    at = {"connector_index": 1}  # the mailbox was connected second

    async def both(host, port):
        return [HOST_IP if host == urlsplit(ORIGIN).hostname else "127.0.0.1"]

    monkeypatch.setattr(connector_http, "_resolve", both)
    c = _mail_turn(live)
    mine = ask_attachments.new_aid()
    desc = ask_attachments.publish(c, mine, "from mail invoice.pdf", b"private", waits=False)
    real = ask_orchestrator._propose_storage

    async def with_another_file(turn, args):
        if all(a["id"] != mine for a in turn.attachments):
            turn.attachments = [*turn.attachments, desc]
        return await real(turn, args)

    tool = ask_orchestrator.TOOLS[ask_storage.TOOL]
    monkeypatch.setitem(
        ask_orchestrator.TOOLS, ask_storage.TOOL,
        type(tool)(**{**vars(tool), "run": with_another_file}),
    )  # fmt: skip
    script = ai(
        LIST,
        call("connector_list", {**at, "item_ref": "mailfolder:HQ"}, cid="m"),
        call("connector_read", {**at, "item_ref": "mail:7.5@HQ"}, cid="r"),
        call("connector_take_file", {**INVOICE, **at}, cid="t"),
        look(),
        step({"action": "make_folder", "folder_ref": INTO, "name": "2027"}, "mk"),
        step({"action": "upload", "attachment_index": 0, "folder_ref": INTO}, "up"),
        step({"action": "upload", "attachment_index": 1, "folder_ref": INTO}, "other"),
        step({"action": "move", "item_ref": f"doc:{DOC}/bill.pdf", "name": "x.pdf"}, "mv"),
        answer("Filed."),
    )
    got, _turn = _run_real(live, "mail")
    assert got == c and hq_mail_limit.applies(c, "initiative")
    assert result(script, "mk")["ran"] == "done", result(script, "mk")
    assert result(script, "up")["ran"] == "done", result(script, "up")
    for refused in ("other", "mv"):
        assert prompts.for_model(hq_mail_limit.REASON) in result(script, refused)["error"]
    assert cloud.tree[f"{DOC}/invoice.pdf"]["data"] == PDF
    assert f"{DOC}/bill.pdf" in cloud.tree
    assert [e["op"] for e in cards(c)] == ["storage.folder", "storage.upload"]

    # Undo is the Commander's own tap: the limit doesn't stop it.
    assert undo(live, c, 1)["state"] == "done"
    assert f"{DOC}/HQ undone/invoice.pdf" in cloud.tree


def test_an_upload_admitted_before_other_mail_state_is_asked_again(live, ai, cloud, inst):
    """The entry itself carries where its file came from, so the check at the effect needs
    nothing from the turn."""
    cid, _s = ask(
        live, ai, LIST,
        step({"action": "upload", "attachment_index": 0, "folder_ref": INTO}),
        files=(("mail.pdf", PDF),),
    )  # fmt: skip
    (entry,) = cards(cid)
    assert all("mail" not in f for f in entry["files"])
    hq_mail_limit.mark(cid)
    assert hq_mail_limit.refusal(cid, "initiative", entry) == prompts.for_model(
        hq_mail_limit.REASON
    )
    assert hq_mail_limit.refusal(cid, None, entry) == ""
