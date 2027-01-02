# ruff: noqa: F811 — the shared fixtures are used by name
"""The connectors against a REAL Nextcloud and a REAL IMAP server (#2869, #2875).

Every other connector test meets a fake that has the rules we believe the servers have. Here the
servers are real, disposable and made for the run (`scripts/connectors-real-servers`, CI only), and
what they hold afterwards is read by a client of the test's own, never through BattleLab:

* the server itself refuses to replace anything, also when BattleLab's own look saw nothing;
* a whole turn files, moves and renames, and each Undo puts things back or aside;
* 10 MB there and back fit the time limit on a slow line;
* reading a mailbox changes nothing in it: no flag, no message, no folder;
* a turn HQ started itself after mail files what came by mail and moves nothing.

Skipped without ``BATTLELAB_TEST_REAL_SERVERS`` (a file the script writes).
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import imaplib
import json
import os
import socket
import ssl
import threading
import time
import xml.etree.ElementTree as ET
from dataclasses import replace
from urllib.parse import quote, unquote, urlsplit

import httpx
import pytest

from agent_sessions import connector_http, connector_imap, hq_mail_limit, prompts
from agent_sessions.connectors import kinds, service, store
from agent_sessions.connectors.adapters import nextcloud
from drive_harness import cards, result
from smtp_fake import NAME
from test_ask_operations import ai, answer, call, live  # noqa: F401
from test_connector_imap import mail
from test_hq_mail_limit import _mail_turn, default_mode  # noqa: F401
from test_hq_proactive import _run_real
from test_hq_storage import ask, step, undo

SERVERS = os.environ.get("BATTLELAB_TEST_REAL_SERVERS", "")
pytestmark = pytest.mark.skipif(
    not SERVERS, reason="needs scripts/connectors-real-servers (CI only)"
)

BASE = "/api/connectors/instances"
PDF = b"%PDF-1.4 a real invoice\x00\n" * 50
UMLAUT = "Entw&APw-rfe"
MAILBOX = "jordan@example.org"


def run(coro):
    return asyncio.run(coro)


@pytest.fixture(scope="module")
def servers() -> dict:
    with open(SERVERS) as f:
        return json.load(f)


# ---- Nextcloud ---------------------------------------------------------------------------------


class Cloud:
    """The account's files, as the server itself has them."""

    def __init__(self, origin: str, account: str, password: str):
        self.origin, self.account, self.password = origin, account, password
        self.root = f"/remote.php/dav/files/{account}/"
        self.http = httpx.Client(
            base_url=origin, auth=(account, password), timeout=60, trust_env=False
        )

    def _do(self, method: str, path: str, *want: int, **kw) -> httpx.Response:
        r = self.http.request(method, self.root + quote(path), **kw)
        assert r.status_code in want, (method, path, r.status_code, r.text[:300])
        return r

    def folder(self, path: str) -> None:
        self._do("MKCOL", path, 201)

    def put(self, path: str, data: bytes) -> None:
        self._do("PUT", path, 201, 204, content=data)

    def get(self, path: str) -> bytes:
        return self._do("GET", path, 200).content

    def tree(self, path: str) -> set[str]:
        """Every path below ``path``, a folder with a trailing slash."""
        out: set[str] = set()
        root = ET.fromstring(self._do("PROPFIND", path, 207, headers={"Depth": "1"}).content)
        for r in root.findall("{DAV:}response"):
            rel = unquote(r.findtext("{DAV:}href") or "").removeprefix(self.root)
            if rel.rstrip("/") == path:
                continue
            out.add(rel.removeprefix(path + "/"))
            if rel.endswith("/"):
                below = self.tree(rel.rstrip("/"))
                out |= {f"{rel.removeprefix(path + '/')}{b}" for b in below}
        return out

    def share(self, path: str, to: str) -> None:
        r = self.http.post(
            "/ocs/v2.php/apps/files_sharing/api/v1/shares",
            headers={"OCS-APIRequest": "true"},
            data={"path": f"/{path}", "shareType": 0, "shareWith": to, "permissions": 1},
        )
        assert r.status_code == 200, r.text[:300]


@pytest.fixture
def cloud(servers, monkeypatch, request) -> Cloud:
    """The account with one fresh folder of this test's own (``cloud.home``)."""
    monkeypatch.setattr(kinds, "STORAGE_WRITE_APPROVED", True)
    s = servers["nextcloud"]
    c = Cloud(s["origin"], "jordan", s["jordan"])
    c.home = "t-" + hashlib.sha256(request.node.name.encode()).hexdigest()[:8]
    c.folder(c.home)
    c.put(f"{c.home}/bill.pdf", b"%PDF bill")
    return c


def connect_cloud(live, cloud: Cloud, *, origin: str = "") -> dict:
    """What the Commander does in Settings, over the same routes."""
    r = live.c.post(BASE, json={"manifest_id": "nextcloud"}, headers=live.hdr)
    assert r.status_code == 201, r.text
    url = f"{BASE}/{r.json()['id']}"
    body = {"origin": origin or cloud.origin, "account": cloud.account, "token": cloud.password}
    r = live.c.patch(url, json=body, headers=live.hdr)
    assert r.status_code == 200, r.text
    r = live.c.post(f"{url}/test", json={}, headers=live.hdr)
    assert r.status_code == 200 and r.json()["status"] == "ok", r.text
    assert r.json()["login"] == cloud.account, r.text
    r = live.c.post(f"{url}/capabilities", json={"read": True}, headers=live.hdr)
    assert r.status_code == 200, r.text
    return r.json()


def bound(live, iid: str) -> connector_http.Bound:
    (inst,) = [i for i in store.read()["instances"] if i["id"] == iid]
    return replace(service._bound(inst), principal=inst["tested"]["login"])


LIST = call("list_connectors", {}, cid="l")
#: The top of the files: what gives HQ the refs of the folders in it.
TOP = call("connector_list", {"connector_index": 0, "item_ref": "folder:"}, cid="top")


def look(folder: str, cid: str = "d", index: int = 0):
    args = {"connector_index": index, "item_ref": f"folder:{folder}/"}
    return call("connector_list", args, cid=cid)


def test_a_turn_files_moves_and_renames_and_every_step_is_undone(live, ai, cloud):
    home, into = cloud.home, f"folder:{cloud.home}/"
    connect_cloud(live, cloud)
    cid, script = ask(
        live, ai, LIST, TOP, look(home),
        step({"action": "upload", "attachment_index": 0, "folder_ref": into}, "up"),
        step({"action": "make_folder", "folder_ref": into, "name": "März 2027"}, "mk"),
        step({"action": "move", "item_ref": f"doc:{home}/bill.pdf",
              "folder_ref": f"{into}März 2027/"}, "mv"),
        step({"action": "move", "item_ref": f"doc:{home}/März 2027/bill.pdf",
              "name": "Strom & Gas #1.pdf"}, "rn"),
        files=(("Miete 100%.pdf", PDF),),
    )  # fmt: skip
    for c in ("up", "mk", "mv", "rn"):
        assert result(script, c).get("ran") == "done", (c, result(script, c))
    assert cloud.tree(home) == {
        "Miete 100%.pdf", "März 2027/", "März 2027/Strom & Gas #1.pdf",
    }  # fmt: skip
    assert cloud.get(f"{home}/Miete 100%.pdf") == PDF
    assert cloud.get(f"{home}/März 2027/Strom & Gas #1.pdf") == b"%PDF bill"

    for n in (3, 2, 1, 0):
        done = undo(live, cid, n)
        assert done["state"] == "done", (n, done)
    assert cloud.tree(home) == {
        "bill.pdf", "HQ undone/", "HQ undone/Miete 100%.pdf", "HQ undone/März 2027/",
    }  # fmt: skip
    assert cloud.get(f"{home}/HQ undone/Miete 100%.pdf") == PDF, "put aside, never deleted"
    assert cloud.get(f"{home}/bill.pdf") == b"%PDF bill"


def test_undo_leaves_alone_what_changed_since(live, ai, cloud):
    home, into = cloud.home, f"folder:{cloud.home}/"
    connect_cloud(live, cloud)
    cid, script = ask(
        live, ai, LIST, TOP,
        step({"action": "upload", "attachment_index": 0, "folder_ref": into}, "up"),
        files=(("rent.pdf", PDF),),
    )  # fmt: skip
    assert result(script, "up")["ran"] == "done", result(script, "up")
    # Seen on this server: a file changed again within about a second kept its version, so that
    # change looks like none (known limit, docs/invariants/connectors.md).
    time.sleep(1.1)
    cloud.put(f"{home}/rent.pdf", b"he wrote something into it")
    done = undo(live, cid)
    assert done["state"] != "done", (done, cloud.tree(home), cloud.get(f"{home}/rent.pdf"))
    assert cloud.get(f"{home}/rent.pdf") == b"he wrote something into it"


def test_the_server_itself_refuses_to_replace_anything(live, cloud, monkeypatch):
    """BattleLab's own look before a write is only for a clearer answer. Here it sees nothing, as
    when someone else is faster, and the request's own condition has to do it."""
    home = cloud.home
    cloud.put(f"{home}/taken.pdf", b"his own")
    cloud.folder(f"{home}/taken")
    b = bound(live, connect_cloud(live, cloud)["id"])
    real = nextcloud.facts

    def blind(path: str):
        first = [True]

        async def facts(at, p):
            if p == path and first[0]:
                first[0] = False
                return None
            return await real(at, p)

        monkeypatch.setattr(nextcloud, "facts", facts)

    was = run(real(b, f"{home}/bill.pdf"))
    assert was["file_id"] and was["etag"], was
    pin = {"file_id": was["file_id"], "etag": was["etag"]}
    before = cloud.tree(home)

    blind(f"{home}/taken.pdf")
    got = run(nextcloud.upload(b, f"{home}/taken.pdf", b"HQ's"))
    assert got["outcome"] == "failed", got
    blind(f"{home}/taken")
    got = run(nextcloud.make_folder(b, f"{home}/taken"))
    assert got["outcome"] == "failed", got
    blind(f"{home}/taken.pdf")
    got = run(nextcloud.move(b, f"{home}/bill.pdf", f"{home}/taken.pdf", **pin))
    assert got["outcome"] == "failed", got
    assert cloud.get(f"{home}/taken.pdf") == b"his own"
    assert cloud.get(f"{home}/bill.pdf") == b"%PDF bill"

    # The file changed right after the look: `If-Match` has to stop the move.
    async def stale(at, p):
        now = await real(at, p)
        return {**now, "etag": was["etag"]} if now and p == f"{home}/bill.pdf" else now

    cloud.put(f"{home}/bill.pdf", b"%PDF bill, corrected")
    monkeypatch.setattr(nextcloud, "facts", stale)
    got = run(nextcloud.move(b, f"{home}/bill.pdf", f"{home}/moved.pdf", **pin))
    assert got["outcome"] == "failed", got
    assert cloud.tree(home) == before
    assert cloud.get(f"{home}/bill.pdf") == b"%PDF bill, corrected"


def test_saving_over_and_deleting_need_the_version_that_stands_there(live, cloud, monkeypatch):
    home = cloud.home
    b = bound(live, connect_cloud(live, cloud)["id"])
    real = nextcloud.facts

    def seen(path: str) -> dict:
        now = run(real(b, path))
        return {"file_id": now["file_id"], "etag": now["etag"]}

    bill = f"{home}/bill.pdf"
    first = seen(bill)
    assert run(nextcloud.replace_file(b, bill, b"%PDF new", **first))["outcome"] == "done"
    assert cloud.get(bill) == b"%PDF new"

    # BattleLab's own look is told the old version still stands: the request's `If-Match` decides.
    async def stale(at, p):
        now = await real(at, p)
        return {**now, "etag": first["etag"]} if now and p == bill else now

    monkeypatch.setattr(nextcloud, "facts", stale)
    assert run(nextcloud.replace_file(b, bill, b"%PDF bad", **first))["code"] == "changed"
    assert run(nextcloud.delete(b, bill, **first))["code"] == "changed"
    monkeypatch.setattr(nextcloud, "facts", real)
    assert cloud.get(bill) == b"%PDF new"

    # A folder is never deleted. Even taken for a file, with its real version, the server refuses.
    cloud.folder(f"{home}/old")
    was = seen(f"{home}/old")
    cloud.put(f"{home}/old/his.txt", b"his")
    now = seen(f"{home}/old")
    assert was != now
    assert run(nextcloud.delete(b, f"{home}/old", **now))["code"] == "refused"

    async def as_file(at, p):
        got = await real(at, p)
        return {**got, "dir": False} if got else got

    monkeypatch.setattr(nextcloud, "facts", as_file)
    assert run(nextcloud.delete(b, f"{home}/old", **now))["code"] == "changed"
    monkeypatch.setattr(nextcloud, "facts", real)
    assert cloud.get(f"{home}/old/his.txt") == b"his"
    assert run(nextcloud.delete(b, bill, **seen(bill)))["outcome"] == "done"
    assert run(real(b, bill)) is None


class SlowLine:
    """A TCP proxy that lets ``rate`` bytes a second through, each way."""

    def __init__(self, origin: str, rate: int):
        at = urlsplit(origin)
        self.to, self.rate = (at.hostname, at.port), rate
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.origin = f"http://127.0.0.1:{self.listener.getsockname()[1]}"
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self) -> None:
        with contextlib.suppress(OSError):
            while True:
                near, _ = self.listener.accept()
                far = socket.create_connection(self.to)
                for a, b in ((near, far), (far, near)):
                    threading.Thread(target=self._pump, args=(a, b), daemon=True).start()

    def _pump(self, a: socket.socket, b: socket.socket) -> None:
        with contextlib.suppress(OSError):
            while data := a.recv(16_384):
                time.sleep(len(data) / self.rate)
                b.sendall(data)
            b.shutdown(socket.SHUT_WR)

    def close(self) -> None:
        self.listener.close()


def test_ten_megabytes_there_and_back_fit_a_slow_line(live, cloud):
    slow = SlowLine(cloud.origin, 2_000_000 // 8)
    try:
        inst = connect_cloud(live, cloud, origin=slow.origin)
        data = os.urandom(connector_http.FILE_MAX)
        start = time.monotonic()
        got = run(nextcloud.upload(bound(live, inst["id"]), f"{cloud.home}/big.pdf", data))
        took = time.monotonic() - start
    finally:
        slow.close()
    print(f"\n{len(data)} bytes at 2 Mbit/s: {took:.0f} s of {nextcloud.OPERATION_TIMEOUT_S:.0f}")
    assert got["outcome"] == "done", (got, took)
    assert took > 60, "the line was not slow"
    assert cloud.get(f"{cloud.home}/big.pdf") == data


# ---- the mailbox -------------------------------------------------------------------------------


class Box:
    """The mailbox, over a second session of the test's own."""

    def __init__(self, s: dict):
        self.s, self.context = s, ssl.create_default_context(cafile=s["ca"])
        self.context.check_hostname = False  # the test's own client connects by address

    def _signed_in(self) -> imaplib.IMAP4_SSL:
        """The server drops a connection now and then on an overloaded runner. This is the test's
        own way in, never the code under test, so it tries again."""
        for left in (2, 1, 0):
            try:
                c = imaplib.IMAP4_SSL(
                    "127.0.0.1", self.s["imaps"], ssl_context=self.context, timeout=60
                )
                c.login(MAILBOX, self.s["password"])
                return c
            except (imaplib.IMAP4.abort, OSError):
                if not left:
                    raise
                time.sleep(3)
        raise AssertionError("unreachable")

    @contextlib.contextmanager
    def session(self):
        c = self._signed_in()
        try:
            yield c
        finally:
            with contextlib.suppress(Exception):
                c.logout()

    def add(self, folder: str, *messages: bytes) -> None:
        with self.session() as c:
            c.create(folder)
            for m in messages:
                ok, said = c.append(folder, None, None, m)
                assert ok == "OK", said

    def state(self) -> dict:
        """Every folder with its counters, and every message's flags."""
        out = {}
        with self.session() as c:
            for row in c.list()[1]:
                name = row.decode().rsplit(' "/" ', 1)[-1].strip('"')
                said = c.status(f'"{name}"', "(MESSAGES UIDNEXT UIDVALIDITY UNSEEN)")[1]
                assert c.select(f'"{name}"', readonly=True)[0] == "OK", name
                out[name] = (said, c.uid("FETCH", "1:*", "(FLAGS)")[1])
        return out


@pytest.fixture(scope="module")
def filled(servers) -> Box:
    box = Box(servers["imap"])
    box.add("INBOX", mail("Private", "my own things"))
    box.add(
        "HQ",
        mail("Meter reading", "42 kWh"),
        mail("Invoice", "Please pay.", files=[("invoice.pdf", PDF)]),
    )
    box.add(UMLAUT, mail("Draft", "pay later"))
    return box


@pytest.fixture
def box(filled, monkeypatch) -> Box:
    """Reachable under the certificate's name, which only this test's lookup knows."""
    real = connector_http._resolve

    async def resolve(host, port):
        return ["127.0.0.1"] if host == NAME else await real(host, port)

    monkeypatch.setattr(kinds, "MAIL_APPROVED", True)
    monkeypatch.setattr(connector_http, "_resolve", resolve)
    monkeypatch.setattr(connector_imap, "_CA_FILE", filled.s["ca"])
    return filled


def connect_box(live, box: Box, scheme: str = "imaps") -> dict:
    r = live.c.post(BASE, json={"manifest_id": "imap"}, headers=live.hdr)
    assert r.status_code == 201, r.text
    url = f"{BASE}/{r.json()['id']}"
    body = {"origin": f"{scheme}://{NAME}:{box.s[scheme]}", "account": MAILBOX,
            "token": box.s["password"]}  # fmt: skip
    r = live.c.patch(url, json=body, headers=live.hdr)
    assert r.status_code == 200, r.text
    r = live.c.post(f"{url}/test", json={}, headers=live.hdr)
    assert r.status_code == 200 and r.json()["status"] == "ok", r.text
    r = live.c.post(f"{url}/capabilities", json={"read": True}, headers=live.hdr)
    assert r.status_code == 200, r.text
    return r.json()


def shown(script, cid: str) -> dict:
    return result(script, cid)["untrusted_connector_content"]


@pytest.mark.parametrize("scheme", ["imaps", "imap"])
def test_reading_a_mailbox_changes_nothing_in_it(live, ai, box, scheme):
    before = box.state()
    inst = connect_box(live, box, scheme)
    listed = live.c.get(f"{BASE}/{inst['id']}/folders").json()["folders"]
    assert {(f["name"], f["label"]) for f in listed} >= {
        ("INBOX", "INBOX"), ("HQ", "HQ"), (UMLAUT, "Entwürfe"),
    }  # fmt: skip
    b = bound(live, inst["id"])
    page = run(connector_imap.messages(b, "HQ"))
    validity, uid = page["validity"], page["messages"][0]["uid"]
    at = {"connector_index": 0}
    script = ai(
        LIST,
        call("connector_list", {**at, "item_ref": "mailfolder:HQ"}, cid="m"),
        call("connector_read", {**at, "item_ref": f"mail:{validity}.{uid}@HQ"}, cid="r"),
        call("connector_take_file", {**at, "item_ref": f"mailfile:0:{validity}.{uid}@HQ"},
             cid="t"),
        call("connector_search", {**at, "kind": "mail", "query": "pay"}, cid="s"),
        call("connector_list", {**at, "item_ref": "mailfolder:INBOX"}, cid="in"),
        answer("ok"),
    )  # fmt: skip
    cid = live.new()
    assert live.ask(cid, "what came in?").status_code == 200
    rows = shown(script, "m")["newest_first"]
    assert [m["subject"] for m in rows] == ["Invoice", "Meter reading"]
    assert shown(script, "r")["text"] == "Please pay."
    assert result(script, "t")["size"] == len(PDF), result(script, "t")
    found = {(m["folder"], m["subject"]) for m in shown(script, "s")["items"]}
    assert found == {("HQ", "Invoice"), ("Entwürfe", "Draft")}, "every folder is searched"
    assert "folders_not_searched" not in shown(script, "s")
    assert "Private" in [m["subject"] for m in shown(script, "in")["newest_first"]]
    assert box.state() == before
    assert "\\Seen" not in repr(before), "nothing was read before either, so the check means it"


def test_new_mail_is_noticed_by_its_number_and_once(live, box):
    box.add("Watched", mail("old", "x"))
    b = bound(live, connect_box(live, box)["id"])
    first = run(connector_imap.news(b, {"Watched": None}))["Watched"]
    box.add("Watched", mail("new", "y"), mail("newer", "z"))
    before = box.state()
    place = (first["validity"], first["last"])
    then = run(connector_imap.news(b, {"Watched": place}))["Watched"]
    assert len(then["new"]) == 2, (first, then)
    again = run(connector_imap.news(b, {"Watched": (then["validity"], then["last"])}))["Watched"]
    assert again["new"] == []
    assert box.state() == before


def test_a_server_the_system_does_not_trust_never_gets_the_password(live, box, monkeypatch):
    monkeypatch.setattr(connector_imap, "_CA_FILE", None)
    r = live.c.post(BASE, json={"manifest_id": "imap"}, headers=live.hdr)
    url = f"{BASE}/{r.json()['id']}"
    body = {"origin": f"imaps://{NAME}:{box.s['imaps']}", "account": MAILBOX,
            "token": box.s["password"]}  # fmt: skip
    live.c.patch(url, json=body, headers=live.hdr)
    signed_in = []
    monkeypatch.setattr(connector_imap, "_sign_in", lambda *a: signed_in.append(a))
    r = live.c.post(f"{url}/test", json={}, headers=live.hdr)
    assert r.json()["status"] != "ok", r.text
    assert signed_in == []


# ---- both --------------------------------------------------------------------------------------


def test_a_turn_hq_started_after_mail_files_the_bill_and_moves_nothing(live, ai, cloud, box):
    home, into = cloud.home, f"folder:{cloud.home}/"
    connect_cloud(live, cloud)
    inst = connect_box(live, box)
    page = run(connector_imap.messages(bound(live, inst["id"]), "HQ"))
    invoice = f"{page['validity']}.{page['messages'][0]['uid']}@HQ"
    at = {"connector_index": 1}
    c = _mail_turn(live)
    script = ai(
        LIST,
        call("connector_list", {**at, "item_ref": "mailfolder:HQ"}, cid="m"),
        call("connector_read", {**at, "item_ref": f"mail:{invoice}"}, cid="r"),
        call("connector_take_file", {**at, "item_ref": f"mailfile:0:{invoice}"}, cid="t"),
        TOP,
        look(home),
        step({"action": "upload", "attachment_index": 0, "folder_ref": into}, "up"),
        step({"action": "move", "item_ref": f"doc:{home}/bill.pdf", "name": "x.pdf"}, "mv"),
        answer("Filed."),
    )
    got, _turn = _run_real(live, "mail")
    assert got == c and hq_mail_limit.applies(c, "initiative")
    assert result(script, "up").get("ran") == "done", result(script, "up")
    assert prompts.for_model(hq_mail_limit.REASON) in result(script, "mv")["error"]
    assert cloud.tree(home) == {"bill.pdf", "invoice.pdf"}
    assert cloud.get(f"{home}/invoice.pdf") == PDF
    assert [e["op"] for e in cards(c)] == ["storage.upload"]
    assert undo(live, c)["state"] == "done"
    assert cloud.tree(home) == {"bill.pdf", "HQ undone/", "HQ undone/invoice.pdf"}
