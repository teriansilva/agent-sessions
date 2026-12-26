"""Writing into the Commander's Nextcloud (#2875): upload, make a folder, move and rename.

Against a fake Nextcloud with its own rules for preconditions:

* switched off: nothing can be chosen and no write gets the credential;
* nothing is ever overwritten, also when a name is taken between the look and the write, and no
  method that deletes exists;
* only inside the folders chosen now, both ends of a move, and never a chosen folder itself;
* `done` means the server said HQ made it, and it was checked; after a lost answer the result is
  looked up, never repeated, and never counts as HQ's own;
* one write at a time per connector, under one deadline.
"""

from __future__ import annotations

import asyncio
from urllib.parse import quote, unquote, urlsplit

import httpx
import pytest

from agent_sessions import connector_http
from agent_sessions.connectors import kinds, service, store
from agent_sessions.connectors.adapters import nextcloud
from test_connectors_nextcloud import (
    HOST_IP,
    ORIGIN,
    PASSWORD,
    ROOT,
    UID,
    Nextcloud,
    _configured,
    _ready,
)

DOC = "Documents/Accounting"


def run(coro):
    return asyncio.run(coro)


class Writable(Nextcloud):
    """A tree of files and folders with ids and versions, and Nextcloud's answers to writes."""

    def __init__(self) -> None:
        super().__init__()
        self.tree: dict[str, dict] = {}
        self.n = 0
        for d in ("Documents", DOC, f"{DOC}/2026", "Private"):
            self.put(d, None)
        self.put(f"{DOC}/bill.pdf", b"%PDF bill")
        self.put("Private/diary.txt", b"dear diary")
        self.writes: list[httpx.Request] = []
        self.before = None  # called right before a write is judged: someone else was faster
        self.after = None  # the answer after the write took effect, instead of its own
        self.careless = False  # a server that ignores every precondition
        self.shared: dict[str, str] = {}  # folder: "out" (he shares it), else its permissions

    def put(self, path: str, data: bytes | None) -> None:
        self.n += 1
        old = self.tree.get(path)
        self.tree[path] = {"data": data, "id": old["id"] if old else self.n, "v": self.n}

    def handler(self, request: httpx.Request) -> httpx.Response:
        path = unquote(request.url.raw_path.decode().split("?", 1)[0])
        rel = path.removeprefix(ROOT).rstrip("/")
        if not self._auth_ok(request) or path.startswith("/ocs/"):
            return super().handler(request)
        self.requests.append(request)
        if request.method == "PROPFIND":
            return self.look(rel, request.headers["depth"])
        if request.method == "GET":
            node = self.tree.get(rel)
            return httpx.Response(200, content=node["data"]) if node else httpx.Response(404)
        self.writes.append(request)
        if self.before:
            self.before()
        got = self.write(request, rel)
        if self.after is not None and got.status_code < 300:
            if isinstance(self.after, Exception):
                raise self.after
            return httpx.Response(self.after)
        return got

    def look(self, rel: str, depth: str) -> httpx.Response:
        if rel and rel not in self.tree:
            return httpx.Response(404)
        seen = [rel]
        if depth == "1":
            seen += [p for p in self.tree if p.rpartition("/")[0] == rel]
        body = (
            '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">'
            + "".join(self.one(p) for p in seen)
            + "</d:multistatus>"
        )
        return httpx.Response(207, content=body.encode())

    def one(self, rel: str) -> str:
        node = self.tree.get(rel) or {"data": None, "id": 0, "v": 0}
        is_dir = node["data"] is None
        share = self.shared.get(rel, "")
        types = "<oc:share-type>0</oc:share-type>" if share == "out" else ""
        return (
            f"<d:response><d:href>{quote(ROOT + rel)}</d:href><d:propstat><d:prop>"
            f"<d:resourcetype>{'<d:collection/>' if is_dir else ''}</d:resourcetype>"
            f"<d:getetag>&quot;v{node['v']}&quot;</d:getetag><oc:fileid>{node['id']}</oc:fileid>"
            f"<oc:permissions>{'RGDNVCK' if share in ('', 'out') else share}</oc:permissions>"
            f"<oc:share-types>{types}</oc:share-types>"
            "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
        )

    def write(self, request: httpx.Request, rel: str) -> httpx.Response:
        h, there = request.headers, rel in self.tree
        if rel.rpartition("/")[0] not in self.tree:
            return httpx.Response(409)
        if request.method == "PUT":
            if there and h.get("if-none-match") == "*" and not self.careless:
                return httpx.Response(412)
            self.put(rel, request.content)
            return httpx.Response(204 if there else 201)
        if request.method == "MKCOL":
            if there:
                return httpx.Response(405)
            self.put(rel, None)
            return httpx.Response(201)
        assert request.method == "MOVE"
        if not there:
            return httpx.Response(404)
        to = unquote(urlsplit(h["destination"]).path).removeprefix(ROOT).rstrip("/")
        if h.get("if-match") not in (None, f'"v{self.tree[rel]["v"]}"'):
            return httpx.Response(412)
        taken = to in self.tree
        if taken and h.get("overwrite") == "F":
            return httpx.Response(412)
        for p in [p for p in self.tree if p == rel or p.startswith(rel + "/")]:
            self.tree[to + p[len(rel) :]] = self.tree.pop(p)
        return httpx.Response(204 if taken else 201)


@pytest.fixture
def cloud(monkeypatch):
    fake = Writable()

    async def resolve(host, port):
        return [HOST_IP]

    monkeypatch.setattr(connector_http, "_resolve", resolve)
    monkeypatch.setattr(connector_http, "_TRANSPORT", httpx.MockTransport(fake.handler))
    return fake


@pytest.fixture
def approved(monkeypatch):
    monkeypatch.setattr(kinds, "STORAGE_WRITE_APPROVED", True)


def chosen(*folders: str) -> connector_http.Bound:
    from dataclasses import replace

    inst = _ready()
    store.set_write_folders(inst["id"], list(folders), inst["generation"], set(folders))
    return replace(service._bound(inst), principal=UID)


def fid(cloud, path: str) -> dict:
    node = cloud.tree[path]
    return {"file_id": str(node["id"]), "etag": f'"v{node["v"]}"'}


# ---- off until approved ----------------------------------------------------------------------


def test_switched_off_a_store_that_says_otherwise_changes_nothing(cloud, monkeypatch):
    # On since the Commander's own comment on #2875 (171084); this is the switch itself.
    assert kinds.STORAGE_WRITE_APPROVED is True
    monkeypatch.setattr(kinds, "STORAGE_WRITE_APPROVED", False)
    inst = _ready()
    with pytest.raises(store.Refused, match="not available yet"):
        store.set_write_folders(inst["id"], [DOC], inst["generation"], {DOC})
    monkeypatch.setattr(kinds, "STORAGE_WRITE_APPROVED", True)
    bound = chosen(DOC)
    monkeypatch.setattr(kinds, "STORAGE_WRITE_APPROVED", False)
    before = len(cloud.requests)
    with pytest.raises(connector_http.ConnectorError) as e:
        run(nextcloud.upload(bound, f"{DOC}/new.txt", b"x"))
    assert e.value.code == "write_disabled"
    assert len(cloud.requests) == before, "no request left"


def test_there_is_no_method_that_deletes_copies_or_edits_properties():
    assert {m for m, _h in connector_http.WRITES["nextcloud"].values()} == {"PUT", "MKCOL", "MOVE"}
    assert kinds.STORAGE_WRITERS == {"nextcloud"}
    assert connector_http.METHODS["nextcloud"] == {"GET", "PROPFIND"}


# ---- the folders ------------------------------------------------------------------------------


def test_folders_are_ones_the_server_named_for_the_current_account(cloud, approved):
    inst = _ready()
    assert "write_folders" not in store.read()["instances"][0], "an older build reads this store"

    def save(paths, *, gen=inst["generation"], listed=frozenset({DOC})):
        return store.set_write_folders(inst["id"], paths, gen, set(listed))

    for bad in ("", "../x", "a//b", None, 3):
        with pytest.raises(store.Refused):
            save([bad], listed={bad})
    with pytest.raises(store.Refused, match="reload the list"):
        save(["Private"])
    with pytest.raises(store.Refused, match="changed"):
        save([DOC], gen=inst["generation"] + 1)
    assert save([DOC])["write_folders"] == [DOC]
    # Another account: a folder of the same name there is no consent.
    store.patch(inst["id"], {"account": "ben", "token": PASSWORD})
    assert "write_folders" not in store.read()["instances"][0]


def test_only_inside_the_chosen_folders_and_removing_one_counts_at_once(cloud, approved):
    bound = chosen(DOC, f"{DOC}/2026")
    before = dict(cloud.tree)
    for path in ("Private/x.txt", "x.txt", "Documents/x.txt", "Documents/AccountingX/x", DOC):
        with pytest.raises(connector_http.ConnectorError) as e:
            run(nextcloud.upload(bound, path, b"x"))
        assert e.value.code == "write_disabled", path
    bill = fid(cloud, f"{DOC}/bill.pdf")
    for src, to in (
        (f"{DOC}/bill.pdf", "Private/bill.pdf"),
        ("Private/diary.txt", f"{DOC}/diary.txt"),
        (f"{DOC}/2026", f"{DOC}/2027"),  # a chosen folder itself
    ):
        with pytest.raises(connector_http.ConnectorError) as e:
            run(nextcloud.move(bound, src, to, **bill))
        assert e.value.code == "write_disabled", src
    for path in ("", "../Private/x", f"{DOC}/../../Private/x"):
        with pytest.raises(connector_http.ConnectorError):
            run(nextcloud.upload(bound, path, b"x"))
    store.set_write_folders(bound.instance_id, [], bound.generation, set())
    with pytest.raises(connector_http.ConnectorError):
        run(nextcloud.upload(bound, f"{DOC}/new.txt", b"x"))
    assert cloud.tree == before and not cloud.writes


def test_a_folder_removed_between_the_look_and_the_write_stops_the_write(cloud, approved):
    bound = chosen(DOC)
    real, seen = connector_http._write_once, []

    async def late(*a, **k):
        store.set_write_folders(bound.instance_id, [], bound.generation, set())
        seen.append(1)
        return await real(*a, **k)

    connector_http._write_once = late
    try:
        got = run(nextcloud.upload(bound, f"{DOC}/new.txt", b"x"))
    finally:
        connector_http._write_once = real
    assert seen and got == {"outcome": "failed", "code": "write_disabled"} and not cloud.writes


def test_a_write_binding_reaches_no_other_path_and_does_not_need_reading(cloud, approved):
    from dataclasses import replace

    bound = chosen(DOC)
    store.set_capability(bound.instance_id, False)
    assert run(nextcloud.upload(bound, f"{DOC}/a.txt", b"x"))["outcome"] == "done"
    mine = replace(bound, for_write=(f"{DOC}/a.txt",))
    other = nextcloud._dav_path(UID, "Private/diary.txt", folder=False)
    with pytest.raises(connector_http.ConnectorError, match="not a path of this write"):
        run(connector_http._request(mine, "GET", other, reply="text"))
    with pytest.raises(connector_http.ConnectorError, match="not a path of this write"):
        run(connector_http._write_once(mine, "upload", other, content=b"x"))


# ---- upload -----------------------------------------------------------------------------------


def test_an_upload_is_done_once_the_same_bytes_were_read_back(cloud, approved):
    bound = chosen(DOC)
    data = bytes(range(256)) * 8000  # over the 1 MiB a normal reply may have
    got = run(nextcloud.upload(bound, f"{DOC}/2026/Müll #1 %2F.pdf", data))
    assert got["outcome"] == "done" and got["size"] == len(data)
    assert cloud.tree[f"{DOC}/2026/Müll #1 %2F.pdf"]["data"] == data
    (put,) = cloud.writes
    assert put.headers["if-none-match"] == "*" and str(put.url).startswith(f"https://{HOST_IP}")
    assert put.headers["host"] == urlsplit(ORIGIN).netloc


def test_a_taken_name_is_never_overwritten_not_even_in_a_race(cloud, approved):
    bound = chosen(DOC)
    path = f"{DOC}/bill.pdf"
    assert run(nextcloud.upload(bound, path, b"other")) == {"outcome": "failed", "code": "exists"}
    assert not cloud.writes, "seen before anything was sent"
    cloud.before = lambda: cloud.put(f"{DOC}/race.pdf", b"theirs")
    got = run(nextcloud.upload(bound, f"{DOC}/race.pdf", b"mine"))
    assert got == {"outcome": "failed", "code": "exists"}
    assert cloud.tree[f"{DOC}/race.pdf"]["data"] == b"theirs"


def test_a_server_that_replaced_something_is_never_reported_as_done(cloud, approved):
    bound = chosen(DOC)
    cloud.careless = True
    cloud.before = lambda: cloud.put(f"{DOC}/race.pdf", b"theirs")
    got = run(nextcloud.upload(bound, f"{DOC}/race.pdf", b"mine"))
    assert got == {"outcome": "unconfirmed", "code": "not_new"}


def test_other_bytes_on_the_server_are_never_reported_as_done(cloud, approved, monkeypatch):
    bound = chosen(DOC)

    def damaged(request, rel):
        cloud.put(rel, request.content[:-1])
        return httpx.Response(201)

    monkeypatch.setattr(cloud, "write", damaged)
    got = run(nextcloud.upload(bound, f"{DOC}/a.txt", b"xyz"))
    assert got == {"outcome": "unconfirmed", "code": "mismatch"}


@pytest.mark.parametrize("answer", [httpx.ReadTimeout("x"), httpx.RemoteProtocolError("x"), 502])
def test_a_lost_answer_is_looked_up_and_nothing_is_sent_twice(cloud, approved, answer):
    bound = chosen(DOC)
    cloud.after = answer
    src = f"{DOC}/bill.pdf"
    for got in (
        run(nextcloud.upload(bound, f"{DOC}/a.txt", b"x")),
        run(nextcloud.make_folder(bound, f"{DOC}/New")),
        run(nextcloud.move(bound, src, f"{DOC}/b.pdf", **fid(cloud, src))),
    ):
        assert got["outcome"] == "present", "there, but not proven to be HQ's"
    assert len(cloud.writes) == 3


def test_the_same_thing_made_by_someone_else_is_never_taken_for_hqs_own(
    cloud, approved, monkeypatch
):
    bound = chosen(DOC)
    real = cloud.write

    def raced(request, rel):
        # Theirs lands first, with the same content; HQ's request is refused, and that is lost.
        cloud.put(rel, request.content if request.method == "PUT" else None)
        assert real(request, rel).status_code in (405, 412)
        raise httpx.ReadTimeout("x")

    monkeypatch.setattr(cloud, "write", raced)
    assert run(nextcloud.upload(bound, f"{DOC}/same.txt", b"x"))["outcome"] == "present"
    assert run(nextcloud.make_folder(bound, f"{DOC}/Same"))["outcome"] == "present"


def test_one_write_at_a_time_and_one_deadline_for_all_of_it(cloud, approved, monkeypatch):
    bound = chosen(DOC)
    monkeypatch.setattr(nextcloud, "OPERATION_TIMEOUT_S", 0.3)
    real = connector_http._request
    slow = {"on": "PROPFIND"}

    async def request(b, method, *a, **k):
        if method == slow["on"]:
            await asyncio.sleep(5)
        return await real(b, method, *a, **k)

    monkeypatch.setattr(connector_http, "_request", request)

    async def two():
        first = asyncio.create_task(nextcloud.upload(bound, f"{DOC}/a.txt", b"x"))
        await asyncio.sleep(0.05)
        with pytest.raises(connector_http.ConnectorError) as busy:
            await nextcloud.make_folder(bound, f"{DOC}/New")
        with pytest.raises(connector_http.ConnectorError) as late:
            await first
        return busy.value.code, late.value.code

    assert run(two()) == ("busy", "timeout")
    assert not cloud.writes, "too late before the write: nothing was sent"
    slow["on"] = "GET"  # the read-back
    got = run(nextcloud.upload(bound, f"{DOC}/a.txt", b"x"))
    assert got == {"outcome": "unconfirmed", "code": "no_answer"} and len(cloud.writes) == 1

    async def stopped():
        task = asyncio.create_task(nextcloud.upload(bound, f"{DOC}/b.txt", b"x"))
        await asyncio.sleep(0.05)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    run(stopped())
    slow["on"] = ""
    assert run(nextcloud.upload(bound, f"{DOC}/c.txt", b"x"))["outcome"] == "done", "free again"


def test_what_cannot_be_confirmed_says_so(cloud, approved, monkeypatch):
    bound = chosen(DOC)

    def lost(request, rel):
        raise httpx.ReadTimeout("x")

    monkeypatch.setattr(cloud, "write", lost)
    src = f"{DOC}/bill.pdf"
    for got in (
        run(nextcloud.upload(bound, f"{DOC}/a.txt", b"x")),
        run(nextcloud.make_folder(bound, f"{DOC}/New")),
        run(nextcloud.move(bound, src, f"{DOC}/b.pdf", **fid(cloud, src))),
    ):
        assert got["outcome"] == "unconfirmed"


@pytest.mark.parametrize(
    ("status", "code"),
    [(401, "rejected"), (403, "forbidden"), (423, "locked"), (507, "no_space"), (302, "redirect")],
)
def test_a_refused_write_changed_nothing_and_says_why(cloud, approved, monkeypatch, status, code):
    bound = chosen(DOC)
    monkeypatch.setattr(cloud, "write", lambda request, rel: httpx.Response(status))
    got = run(nextcloud.upload(bound, f"{DOC}/a.txt", b"x"))
    assert got == {"outcome": "failed", "code": code}


def test_a_missing_parent_and_a_file_over_the_limit(cloud, approved):
    bound = chosen(DOC)
    got = run(nextcloud.upload(bound, f"{DOC}/none/a.txt", b"x"))
    assert got == {"outcome": "failed", "code": "no_folder"}
    with pytest.raises(connector_http.ConnectorError) as e:
        run(nextcloud.upload(bound, f"{DOC}/a.bin", b"x" * (connector_http.FILE_MAX + 1)))
    assert e.value.code == "too_large"


# ---- folders, moves -----------------------------------------------------------------------------


def test_a_folder_is_made_once(cloud, approved):
    bound = chosen(DOC)
    got = run(nextcloud.make_folder(bound, f"{DOC}/2027"))
    assert got["outcome"] == "done" and cloud.tree[f"{DOC}/2027"]["data"] is None
    again = run(nextcloud.make_folder(bound, f"{DOC}/2027"))
    assert again == {"outcome": "failed", "code": "exists"}


def test_a_file_and_a_folder_move_and_come_back(cloud, approved):
    bound = chosen(DOC)
    src, to = f"{DOC}/bill.pdf", f"{DOC}/2026/bill.pdf"
    got = run(nextcloud.move(bound, src, to, **fid(cloud, src)))
    assert got["outcome"] == "done" and src not in cloud.tree
    back = run(nextcloud.move(bound, to, src, file_id=got["file_id"], etag=got["etag"]))
    assert back["outcome"] == "done" and cloud.tree[src]["data"] == b"%PDF bill"
    folder = f"{DOC}/2026"
    cloud.put(f"{folder}/in.txt", b"in")
    got = run(nextcloud.move(bound, folder, f"{DOC}/Old", **fid(cloud, folder)))
    assert got["outcome"] == "done" and cloud.tree[f"{DOC}/Old/in.txt"]["data"] == b"in"


@pytest.mark.parametrize("answer", [None, 504])
def test_a_folder_swapped_right_before_the_move_is_never_called_done(cloud, approved, answer):
    """A folder's request carries no version, so the server moves whatever stands there."""
    bound, src, to = chosen(DOC), f"{DOC}/2026", f"{DOC}/Old"
    read = fid(cloud, src)

    def swapped():
        del cloud.tree[src]
        cloud.put(src, None)

    cloud.before, cloud.after = swapped, answer
    got = run(nextcloud.move(bound, src, to, **read))
    assert got["outcome"] == "unconfirmed" and "file_id" not in got
    assert to in cloud.tree and len(cloud.writes) == 1, "moved once, and nothing more is done"


def test_a_move_never_replaces_and_never_moves_what_changed(cloud, approved):
    bound = chosen(DOC)
    src = f"{DOC}/bill.pdf"
    read = fid(cloud, src)
    cloud.put(f"{DOC}/taken.pdf", b"theirs")
    move = lambda to, at=read: run(nextcloud.move(bound, src, to, **at))  # noqa: E731
    assert move(f"{DOC}/taken.pdf") == {"outcome": "failed", "code": "exists"}
    assert move(src) == {"outcome": "failed", "code": "same_place"}
    # Taken, or changed, between the look and the write: the server's preconditions decide.
    cloud.before = lambda: cloud.put(f"{DOC}/race.pdf", b"theirs")
    assert move(f"{DOC}/race.pdf") == {"outcome": "failed", "code": "exists"}
    assert cloud.tree[f"{DOC}/race.pdf"]["data"] == b"theirs"
    cloud.before = lambda: cloud.put(src, b"edited")
    assert move(f"{DOC}/new.pdf") == {"outcome": "failed", "code": "changed"}
    cloud.before = None
    assert move(f"{DOC}/new.pdf") == {"outcome": "failed", "code": "changed"}, "edited since"
    # Another file under the same name.
    cloud.tree[src]["id"] = 999
    assert move(f"{DOC}/new.pdf") == {"outcome": "failed", "code": "changed"}
    assert cloud.tree[src]["data"] == b"edited"


def test_only_a_plain_version_reaches_the_request(cloud, approved):
    bound = chosen(DOC)
    from dataclasses import replace

    a, b = f"{DOC}/bill.pdf", f"{DOC}/b.pdf"
    mine = replace(bound, for_write=(a, b), for_read=False)
    dav = [nextcloud._dav_path(UID, p, folder=False) for p in (a, b)]
    for bad in ("*", '"a", "b"', '"a\r\nX: y"', ""):
        with pytest.raises(connector_http.ConnectorError):
            run(connector_http._write_once(mine, "move", dav[0], to=dav[1], if_match=bad))
    for op in ("delete", "copy", "DELETE"):
        with pytest.raises(connector_http.ConnectorError):
            run(connector_http._write_once(mine, op, dav[0]))
    assert not cloud.writes


def test_the_configured_store_without_a_folder_writes_nothing(cloud, approved):
    from dataclasses import replace

    inst = _configured()
    bound = replace(service._bound(inst), principal=UID)
    with pytest.raises(connector_http.ConnectorError):
        run(nextcloud.upload(bound, f"{DOC}/a.txt", b"x"))
