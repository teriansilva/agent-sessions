"""Copyable deep links to a shared repository and its items (#2709, `shared-repos.md`).

The host copies ``<grantee's browser base>/library/artifacts/repositories/from/<its own
fingerprint>/<repo>[/items/<item>]``; the receiver files the host under that same fingerprint, so
the link names the receiver's existing route. Opening an item from a link is the existing open
(``POST …/open``: login, CSRF, Origin), which now looks the item up on the host when the mirror does
not hold it yet, bounded to that one repository. The link is an address, never a capability.
"""

# ruff: noqa: F811 — the fixtures are imported from test_federation_repos
from __future__ import annotations

import asyncio
import time

import pytest
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

from agent_sessions import artifact_store, repo_store
from agent_sessions.federation import channel as ch
from agent_sessions.federation import endpoints, noise, repo_remote, repos, store
from federation_helpers import until
from test_api import _client
from test_federation_grants import trusted
from test_federation_repos import (  # noqa: F401 — fixtures
    _fresh,
    artifact_count,
    client,
    give,
    hosted,
    origin,
    proj,
)
from test_federation_sharing import paired


@pytest.fixture
def anyio_backend():
    return "asyncio"


ITEM_PATH = "/library/artifacts/repositories/from/{peer}/{repo}/items/{item}"


# ── the receiver: a cold link to one item ────────────────────────────


@pytest.mark.anyio
async def test_a_never_mirrored_item_is_found_on_the_host_and_copied_once(
    tmp_path, monkeypatch, origin, proj
):
    """The link is opened before this instance ever read the host's list: the open reads
    `repo.list` once, finds the item on the first `repo.items` page, and copies it. Opened again
    (a reload, a second tab) it is the same copy."""
    repo, item, _sha = hosted(origin, proj, body=b"%PDF-1.4 cold link")
    async with paired(tmp_path, monkeypatch) as p:
        await give(p, repo["id"])  # no hint: beta's mirror knows nothing of it
        assert p.b.store.get_remote_repo(p.a.peer_id, repo["id"]) is None
        before = artifact_count()
        first, second = await asyncio.gather(
            repo_remote.open_item(p.b, p.a.peer_id, repo["id"], item["id"]),
            repo_remote.open_item(p.b, p.a.peer_id, repo["id"], item["id"]),
        )
        assert first["state"] == second["state"] == "copying"
        key = artifact_store.provenance_key(p.a.peer_id, repo["id"], item["id"], 1)
        assert list(p.b.repo_copies) == [key]  # one copy for the revision, not two
        await until(lambda: p.b.repo_copies[key].state != "copying", timeout=20)
        copy = p.b.repo_copies[key]
        assert copy.state == "done", copy.error
        assert artifact_count() == before + 1
        again = await repo_remote.open_item(p.b, p.a.peer_id, repo["id"], item["id"])
        assert again["state"] == "done" and again["artifact_id"] == copy.artifact_id
        assert artifact_count() == before + 1
        view = repo_remote.item_view(p.b, p.a.peer_id, repo["id"], item["id"])
        assert view["paired"] and view["connected"]
        assert view["repo"]["name"] == "design-assets" and view["repo"]["level"] == "read"
        assert view["item"]["item_id"] == item["id"]
        assert view["item"]["here"]["artifact_id"] == copy.artifact_id
        assert view["kept"]["artifact_id"] == copy.artifact_id and view["kept"]["rev"] == 1


@pytest.mark.anyio
async def test_a_copy_already_here_reopens_from_a_link_after_its_record_is_gone(
    tmp_path, monkeypatch, origin, proj
):
    """#2709 review: the item was copied from a link, then the finished copy's record went (a
    restart, or `COPY_RECORD_KEEP_S`) while the mirror still does not hold the item. Opening the
    link again finds the item, reuses the copy (no new artifact) and the page's read names the
    item and the finished copy again, not neither."""
    repo, item, _sha = hosted(origin, proj, body=b"%PDF-1.4 reopened")
    async with paired(tmp_path, monkeypatch) as p:
        await give(p, repo["id"])
        await repo_remote.open_item(p.b, p.a.peer_id, repo["id"], item["id"])
        key = artifact_store.provenance_key(p.a.peer_id, repo["id"], item["id"], 1)
        await until(lambda: p.b.repo_copies[key].state != "copying", timeout=20)
        artifact_id = p.b.repo_copies[key].artifact_id
        assert p.b.repo_copies[key].state == "done" and artifact_id
        p.b.repo_copies.clear()  # the record is gone; the bytes are not
        # …and the item stays outside the mirrored window (past `ITEMS_MAX` on a large repository).
        monkeypatch.setattr(p.b.store, "list_remote_repo_items", lambda *_a, **_k: [])
        cold = repo_remote.item_view(p.b, p.a.peer_id, repo["id"], item["id"])
        assert cold["item"] is None and cold["copy"] is None and cold["kept"]["rev"] == 1
        before = artifact_count()
        again = await repo_remote.open_item(p.b, p.a.peer_id, repo["id"], item["id"])
        assert again == {"state": "done", "artifact_id": artifact_id, "url": again["url"]}
        assert artifact_count() == before
        view = repo_remote.item_view(p.b, p.a.peer_id, repo["id"], item["id"])
        assert view["item"]["item_id"] == item["id"]
        assert view["item"]["here"]["artifact_id"] == artifact_id
        assert view["copy"]["state"] == "done" and view["copy"]["artifact_id"] == artifact_id


@pytest.mark.anyio
async def test_no_grant_reads_no_access_and_a_kept_copy_stays_usable(
    tmp_path, monkeypatch, origin, proj
):
    repo, item, _sha = hosted(origin, proj)
    async with paired(tmp_path, monkeypatch) as p:
        grant = await give(p, repo["id"])
        opened = await repo_remote.open_item(p.b, p.a.peer_id, repo["id"], item["id"])
        key = artifact_store.provenance_key(p.a.peer_id, repo["id"], item["id"], 1)
        if opened["state"] == "copying":
            await until(lambda: p.b.repo_copies[key].state != "copying", timeout=20)
        aid = artifact_store.find_import(key)["id"]
        # the host ends access: the mirror follows and the next open asks the host, which refuses
        await asyncio.to_thread(repos.revoke, p.a.store, grant.grant_id)
        p.a.notify_repo_changed(p.b.peer_id)
        await until(lambda: p.b.store.get_remote_repo(p.a.peer_id, repo["id"]) is None)
        with pytest.raises(repo_remote.CopyFailed) as exc:
            await repo_remote.open_item(p.b, p.a.peer_id, repo["id"], item["id"])
        assert exc.value.code == "no_access"
        view = repo_remote.item_view(p.b, p.a.peer_id, repo["id"], item["id"])
        assert view["repo"] is None and view["item"] is None
        assert view["kept"]["artifact_id"] == aid  # revoking prevents a new fetch, not the copy
        assert artifact_store.get(aid) is not None
        # an expired grant reads the same (`no_grant` covers both)
        grant2 = await give(p, repo["id"], expires_in=60)
        monkeypatch.setattr(repos, "_clock", lambda: time.time() + 120)
        with pytest.raises(repo_remote.CopyFailed) as exc:
            await repo_remote.open_item(p.b, p.a.peer_id, repo["id"], "9999-9999-9999-9999")
        assert exc.value.code == "no_access"
        assert grant2.level == "read"


@pytest.mark.anyio
async def test_an_item_the_host_deleted_reads_gone_after_one_bounded_look(
    tmp_path, monkeypatch, origin, proj
):
    repo, item, _sha = hosted(origin, proj)
    async with paired(tmp_path, monkeypatch) as p:
        await give(p, repo["id"])
        repo_store.remove_item(repo["id"], item["id"])
        # let any background refresh (a hint, the connect's catch-up) finish before counting
        await asyncio.sleep(0.3)
        await until(lambda: not p.b._repos_refreshing, timeout=20)
        calls: list[str] = []
        real = ch.Channel.call

        async def counted(self, verb, *a, **kw):
            calls.append(verb)
            return await real(self, verb, *a, **kw)

        monkeypatch.setattr(ch.Channel, "call", counted)
        with pytest.raises(repo_remote.CopyFailed) as exc:
            await repo_remote.open_item(p.b, p.a.peer_id, repo["id"], item["id"])
        assert exc.value.code == "gone"
        # One items page (the repository is small); never a manifest or a blob. (`repo.list` and
        # `repo.changed` also ride the channel in the background, so they are not counted.)
        assert [c for c in calls if c not in ("repo.list", "repo.changed")] == ["repo.items"]


@pytest.mark.anyio
async def test_the_page_ceiling_reads_unavailable_not_gone(tmp_path, monkeypatch, origin, proj):
    """Running out of pages bounds the walk; it is no proof the host deleted the item."""
    repo, item, _sha = hosted(origin, proj)
    async with paired(tmp_path, monkeypatch) as p:
        await give(p, repo["id"])
        await asyncio.sleep(0.3)
        await until(lambda: not p.b._repos_refreshing, timeout=20)
        monkeypatch.setattr(repo_remote, "ITEM_PAGES_MAX", 0)
        with pytest.raises(repo_remote.CopyFailed) as exc:
            await repo_remote.locate(p.b, p.a.peer_id, repo["id"], "9999-9999-9999-9999")
        assert exc.value.code == "unavailable"


@pytest.mark.anyio
async def test_an_unpaired_host_is_refused_before_any_call(tmp_path, monkeypatch, origin, proj):
    repo, item, _sha = hosted(origin, proj)
    async with paired(tmp_path, monkeypatch) as p:
        stranger = "a" * 32
        with pytest.raises(repo_remote.CopyFailed) as exc:
            await repo_remote.open_item(p.b, stranger, repo["id"], item["id"])
        assert exc.value.code == "unpaired"
        view = repo_remote.item_view(p.b, stranger, repo["id"], item["id"])
        assert view["paired"] is False and view["peer_name"] == "" and view["repo"] is None
        assert repo_remote.item_view(p.b, "not-an-id", repo["id"], item["id"]) is None


@pytest.mark.anyio
async def test_an_offline_host_reads_offline(tmp_path, monkeypatch, origin, proj):
    repo, item, _sha = hosted(origin, proj)
    async with paired(tmp_path, monkeypatch) as p:
        await give(p, repo["id"])
        p.net.down.add("alpha")
        await p.a.stop()
        await until(lambda: p.b.channel_for(p.a.peer_id) is None)
        with pytest.raises(repo_remote.CopyFailed) as exc:
            await repo_remote.open_item(p.b, p.a.peer_id, repo["id"], item["id"])
        assert exc.value.code == "peer_offline"
        view = repo_remote.item_view(p.b, p.a.peer_id, repo["id"], item["id"])
        assert view["paired"] and view["connected"] is False


# ── a large repository: what the first state costs ───────────────────

LARGE = 5000


class _BigHost:
    """A host with one repository of ``LARGE`` items, paged like `repos.repo_items` (newest
    first, `ITEMS_LIMIT_MAX` a page); every call is counted."""

    def __init__(self, repo_id: str, delay: float = 0.0) -> None:
        self.repo_id, self.delay, self.calls = repo_id, delay, []
        self.items = [
            {
                "item_id": f"{n + 1000:04d}-1000-1000-1001",
                "title": f"item {n}",
                "why": "",
                "kind": "file",
                "revision": 1,
                "files": 1,
                "bytes": 10,
                "added_by": "host",
                "updated_at": float(LARGE - n),
            }
            for n in range(LARGE)
        ]

    async def call(self, verb, args=None, **kw):
        self.calls.append(verb)
        await asyncio.sleep(self.delay)
        if verb == "repo.list":
            return {
                "repositories": [
                    {
                        "repo_id": self.repo_id,
                        "name": "big",
                        "description": "",
                        "level": "read",
                        "expires_at": time.time() + 3600,
                        "revision": 1,
                        "items": LARGE,
                        "bytes": 10 * LARGE,
                        "quota_bytes": 2**31,
                        "updated_at": 1.0,
                    }
                ]
            }
        if verb == "repo.items":
            start = int(args.get("cursor") or 0)
            page = self.items[start : start + repos.ITEMS_LIMIT_MAX]
            nxt = start + len(page)
            return {
                "items": page,
                "total": LARGE,
                "next_cursor": str(nxt) if nxt < LARGE else None,
            }
        raise AssertionError(f"the first state never needs {verb}")


class _Receiver:
    def __init__(self, st, host) -> None:
        self.store, self._host = st, host
        self.repo_copies: dict = {}
        self.repo_copy_slots: dict = {}
        self.started: list = []

    def channel_for(self, peer_id):
        return self._host

    def refresh_remote_repos(self, peer_id):
        pass

    def own(self, coro):
        self.started.append(coro)
        coro.close()  # the copy itself is not what is measured


@pytest.mark.parametrize("position", [0, 250, LARGE - 1])
def test_the_first_state_of_a_cold_link_on_a_large_repository_is_bounded(tmp_path, position):
    """P1's measurement: a cold link to one item of a 5000-item repository. The first state (the
    open's answer, `copying`) costs one `repo.list` plus the pages up to the item, never a
    manifest or a blob, and never another repository. Printed with `-s`."""
    st = store.Store(tmp_path / "fed")
    peer = trusted(st)
    rid = "1111-2222-3333-4444"
    host = _BigHost(rid, delay=0.002)  # ~2 ms a round trip, a LAN
    fed = _Receiver(st, host)
    item_id = host.items[position]["item_id"]
    t0 = time.perf_counter()
    first = asyncio.run(repo_remote.open_item(fed, peer.peer_id, rid, item_id))
    took = time.perf_counter() - t0
    pages = position // repos.ITEMS_LIMIT_MAX + 1
    assert first["state"] == "copying" and len(fed.started) == 1
    assert host.calls == ["repo.list"] + ["repo.items"] * pages
    print(
        f"\n#2709 cold link, {LARGE} items, item at {position}: first state in "
        f"{took * 1000:.1f} ms, {len(host.calls)} peer calls ({pages} items pages)"
    )
    # warm: the mirror holds the repository row now, so no second `repo.list`
    host.calls.clear()
    fed.repo_copies.clear()
    asyncio.run(repo_remote.open_item(fed, peer.peer_id, rid, item_id))
    assert host.calls == ["repo.items"] * pages


def test_a_stale_mirror_revision_reads_the_list_once_and_retries(tmp_path):
    st = store.Store(tmp_path / "fed")
    peer = trusted(st)
    rid = "1111-2222-3333-4444"
    host = _BigHost(rid)
    fed = _Receiver(st, host)
    asyncio.run(repo_remote.refresh_list(fed, peer.peer_id))
    real = host.call
    refused = [True]

    async def once_stale(verb, args=None, **kw):
        if verb == "repo.items" and refused[0]:
            refused[0] = False
            host.calls.append(verb)
            raise ch.CallError(repos.NO_GRANT)
        return await real(verb, args, **kw)

    host.call = once_stale
    host.calls.clear()
    asyncio.run(repo_remote.open_item(fed, peer.peer_id, rid, host.items[3]["item_id"]))
    assert host.calls == ["repo.items", "repo.list", "repo.items"]


def test_a_host_that_refuses_twice_reads_no_access(tmp_path):
    st = store.Store(tmp_path / "fed")
    peer = trusted(st)
    rid = "1111-2222-3333-4444"
    host = _BigHost(rid)

    async def refuse(verb, args=None, **kw):
        host.calls.append(verb)
        if verb == "repo.list":
            return {"repositories": []}
        raise ch.CallError(repos.NO_GRANT)

    host.call = refuse
    fed = _Receiver(st, host)
    with pytest.raises(repo_remote.CopyFailed) as exc:
        asyncio.run(repo_remote.open_item(fed, peer.peer_id, rid, host.items[0]["item_id"]))
    assert exc.value.code == "no_access" and host.calls == ["repo.list"]


# ── the routes ────────────────────────────────────────────────────────


def test_the_item_view_is_a_login_only_read_and_open_answers_by_code(client, origin, proj):
    repo, item, _sha = hosted(origin, proj)
    peer = trusted(client.fed.store)
    path = f"/api/federation/remote-repos/{peer.peer_id}/{repo['id']}/items/{item['id']}"
    view = client.get(path)
    assert view.status_code == 200, view.text
    assert view.json()["paired"] and view.json()["connected"] is False
    stranger = client.get(path.replace(peer.peer_id, "b" * 32)).json()
    assert stranger["paired"] is False and stranger["peer_name"] == ""
    assert client.get(path.replace(item["id"], "nope")).status_code == 404
    assert client.post(f"{path}/open").status_code == 403  # no CSRF: the open is a write
    offline = client.post(f"{path}/open", headers=client.write)
    assert offline.status_code == 503 and offline.json()["code"] == "peer_offline"
    unpaired = client.post(f"{path.replace(peer.peer_id, 'b' * 32)}/open", headers=client.write)
    assert unpaired.status_code == 404 and unpaired.json()["code"] == "unpaired"
    logged_out = _client_logged_out(client)
    assert logged_out.get(path).status_code == 401


def _client_logged_out(signed_in):
    from fastapi.testclient import TestClient

    return TestClient(signed_in.app, base_url="https://testserver")


def test_signing_in_returns_to_the_exact_item_path(auth_cfg):
    target = ITEM_PATH.format(peer="m" * 32, repo="1111-2222-3333-4444", item="5555-6666-7777-8888")
    c = _client(auth_cfg)
    assert target in c.get(f"/login?next={target}").text
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2", "next": target},
        headers={"Origin": auth_cfg.origin},
        follow_redirects=False,
    )
    assert r.status_code == 303 and r.headers["location"] == target


# ── the host: the link it copies ──────────────────────────────────────


@pytest.mark.parametrize(
    "eps,base",
    [
        ([{"t": "direct", "url": "wss://lab.example.org/ws/fed"}], "https://lab.example.org"),
        (
            [{"t": "direct", "url": "wss://lab.example.org:8443/battlelab/ws/fed"}],
            "https://lab.example.org:8443/battlelab",
        ),
        ([{"t": "direct", "url": "ws://10.0.0.5:7681/ws/fed"}], "http://10.0.0.5:7681"),
        (
            [
                {"t": "relay", "url": "wss://relay.example/relay/ws", "name": "onyx-9780"},
                {"t": "direct", "url": "wss://box.example/p/ws/fed"},
            ],
            "https://box.example/p",
        ),
        ([{"t": "relay", "url": "wss://relay.example/relay/ws", "name": "onyx-9780"}], None),
        ([], None),
        ([{"t": "direct", "url": "https://not-a-ws.example/ws/fed"}], None),
    ],
)
def test_a_browser_base_comes_from_a_direct_endpoint_only(eps, base):
    assert endpoints.browser_base(eps) == base


def test_the_access_list_names_this_instances_fingerprint_and_each_grantees_base(
    client, origin, proj
):
    repo, _item, _sha = hosted(origin, proj)
    st = client.fed.store
    direct = st.trust(
        noise.public_bytes(X25519PrivateKey.generate()),
        name="lab",
        endpoints=[{"t": "direct", "url": "wss://lab.example.org/bl/ws/fed"}],
    )
    relayed = st.trust(
        noise.public_bytes(X25519PrivateKey.generate()),
        name="office",
        endpoints=[{"t": "relay", "url": "wss://relay.example/relay/ws", "name": "onyx-9780"}],
    )
    for peer in (direct, relayed):
        made = client.post(
            f"/api/federation/repos/{repo['id']}/access",
            json={"peer_id": peer.peer_id},
            headers=client.write,
        )
        assert made.status_code == 201, made.text
    listed = client.get(f"/api/federation/repos/{repo['id']}/access").json()
    assert listed["host_peer_id"] == client.fed.peer_id
    bases = {g["peer_name"]: g["link_base"] for g in listed["grants"]}
    assert bases == {"lab": "https://lab.example.org/bl", "office": None}
    # ids, never names: a rename changes nothing the link is made of
    repo_store.update(repo["id"], name="renamed-assets")
    again = client.get(f"/api/federation/repos/{repo['id']}/access").json()
    assert again["host_peer_id"] == listed["host_peer_id"]
    assert {g["repo_id"] for g in again["grants"]} == {repo["id"]}
    assert {g["repo_name"] for g in again["grants"]} == {"renamed-assets"}


@pytest.mark.anyio
async def test_the_receiver_files_the_host_under_the_fingerprint_the_host_puts_in_the_link(
    tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        # alpha builds links with its own id; beta's peer table has alpha under exactly that id
        peer = p.b.store.get(p.a.peer_id)
        assert peer is not None and peer.trusted
        assert p.a.peer_id == p.a.peer_id.lower() and len(p.a.peer_id) == 32
