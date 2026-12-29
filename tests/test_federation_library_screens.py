"""What the Library sharing screens read (#2128 P2), on top of P1's server.

* the share dialog's preview: the item and everything that goes along, after the same scan a grant
  runs, sharing nothing;
* the owner's list says how many items go along with each grant;
* the receiver's list names every local item a peer keeps in sync (`mirrored`);
* exporting a mirror to a file labels it *shared by <peer>* in the bundle's `source` only.
"""

# ruff: noqa: F811 — fixtures imported from the other federation test modules
from __future__ import annotations

import asyncio

import pytest

from agent_sessions.federation import library, store
from agent_sessions.playbooks import store as playbook_store
from agent_sessions.sharebundle import format as fmt
from agent_sessions.sharebundle import service as bundle_service
from test_federation_library import (  # noqa: F401
    ROLE_SKILLS,
    SECRET,
    _store_secret,
    accept,
    catch_up,
    lib,
    mid,
    quiet,
    seed_playbook,
    share,
    skill,
)
from test_federation_routes import _client, _login
from test_federation_sharing import paired


@pytest.fixture
def anyio_backend():
    return "asyncio"


def test_the_preview_lists_what_goes_along_and_shares_nothing(auth_cfg, lib):
    seed_playbook("brief-kit")
    with _client(auth_cfg) as c:
        headers = _login(c, auth_cfg)
        r = c.get(
            "/api/federation/library/preview",
            params={"kind": "playbook", "id": "brief-kit"},
            headers=headers,
        )
        assert r.status_code == 200, r.text
        body = r.json()
        assert (body["kind"], body["id"], body["title"]) == (
            "playbook",
            "brief-kit",
            "Research brief",
        )
        assert sorted((i["kind"], i["id"]) for i in body["items"]) == sorted(
            [("playbook", "brief-kit"), *(("skill", s) for s in ROLE_SKILLS)]
        )
        assert r.headers["cache-control"] == "no-store"
        # Nothing was shared by asking.
        assert c.get("/api/federation/library/grants", headers=headers).json() == {"grants": []}
        # Only a skill or a playbook, by a valid id.
        for params in ({"kind": "template", "id": "x"}, {"kind": "skill", "id": "../x"}, {}):
            r = c.get("/api/federation/library/preview", params=params, headers=headers)
            assert r.status_code == 422, (params, r.text)


def test_the_preview_runs_the_scan_and_names_the_place_never_the_value(auth_cfg, lib):
    _store_secret()
    skill("leaky", f"# leaky\n\nfine line\nuse {SECRET} to deploy\n")
    with _client(auth_cfg) as c:
        headers = _login(c, auth_cfg)
        r = c.get(
            "/api/federation/library/preview",
            params={"kind": "skill", "id": "leaky"},
            headers=headers,
        )
        assert r.status_code == 422
        assert r.json()["code"] == "refused"
        assert '"SKILL.md" line 4' in r.json()["detail"]
        assert SECRET not in r.text


def test_the_preview_needs_a_session(auth_cfg, lib):
    with _client(auth_cfg) as c:
        r = c.get("/api/federation/library/preview", params={"kind": "skill", "id": "x"})
        assert r.status_code in (401, 403)


@pytest.mark.anyio
async def test_the_screens_read_what_goes_along_what_is_mirrored_and_the_export_label(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        seed_playbook("brief-kit")
        made = await share(p, "playbook", "brief-kit")
        await catch_up(p)
        await accept(p, made)
        pb = mid(p, "brief-kit", "playbook")
        mirrored = {(i["item_kind"], i["local_id"]) for i in p.b.store.library_mirror_items()}
        assert ("playbook", pb) in mirrored
        # A synced mirror is not editable here: the screens offer its local copy instead.
        monkeypatch.setattr(store, "Store", lambda *a, **k: p.b.store)
        assert playbook_store.get_playbook(pb)["editable"] is False
        assert playbook_store.get_playbook("brief-kit")["editable"] is True

        # The label: only for an exported item a peer keeps in sync, with the peer's name.
        label = await asyncio.to_thread(
            library.mirror_source, [{"kind": "playbook", "id": pb}], p.b.store
        )
        assert label == "shared by alpha"
        assert (
            await asyncio.to_thread(
                library.mirror_source, [{"kind": "playbook", "id": "brief-kit"}], p.b.store
            )
            is None
        )
        assert await asyncio.to_thread(library.mirror_source, "junk", p.b.store) is None

        # The file carries the mirror's content as an ordinary item; the label is its source.
        _name, data = await asyncio.to_thread(
            bundle_service.export, [{"kind": "playbook", "id": pb}], label
        )
        bundle = fmt.read(data)
        assert bundle.source == "shared by alpha"
        assert {i.id for i in bundle.items if i.kind == "playbook"} == {pb}

        # A detached copy is an ordinary item: no label.
        await asyncio.to_thread(p.b.store.stop_library_mirror, p.a.peer_id, made.grant_id)
        assert playbook_store.get_playbook(pb)["editable"] is True
        assert (
            await asyncio.to_thread(
                library.mirror_source, [{"kind": "playbook", "id": pb}], p.b.store
            )
            is None
        )


def test_a_long_list_of_peer_names_keeps_the_label_inside_the_bound(monkeypatch):
    class Peer:
        def __init__(self, n: int) -> None:
            self.peer_id = chr(ord("a") + n) * 32
            self.name = f"instance-with-a-long-name-{n}"

    peers = [Peer(n) for n in range(6)]

    class Fake:
        def library_mirror_items(self):
            return [
                {"item_kind": "skill", "local_id": "peer-aaaaaaaa-x", "peer_id": p.peer_id}
                for p in peers
            ]

        def list_peers(self):
            return peers

    label = library.mirror_source([{"kind": "skill", "id": "peer-aaaaaaaa-x"}], Fake())
    assert label is not None and label.startswith("shared by ") and len(label) <= fmt.SOURCE_MAX
