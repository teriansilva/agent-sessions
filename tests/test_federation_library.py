"""Library items shared with a paired instance (#2128 P1: `use` for skills and playbooks).

Three layers, as in the other federation test modules:

* the store: schema 6 and its migration, the grants, the mirror map, detach;
* two real `service.Federation` instances over a real peer channel in one process (`paired`):
  the owner's verbs, the receiver's catch-up, staging, review, apply, the journal and the gate.
  Both instances share this process's Library stores (the env is per process), which is exactly
  what the reserved mirror ids allow: the owner's `brief` and the receiver's
  `peer-<alpha>-brief` live side by side;
* the operator routes, and two running apps through them.

Every race is forced (a hook between two steps, a held lock), never slept for.
"""

# ruff: noqa: F811 — fixtures imported from the other federation test modules
from __future__ import annotations

import asyncio
import base64
import hashlib
import os
import sqlite3
import threading
import time
from pathlib import Path

import pytest

from agent_sessions import fileedit, skill_bundles, specialists_store, variables
from agent_sessions.federation import channel as ch
from agent_sessions.federation import (
    library,
    library_gate,
    library_ids,
    library_sync,
    service,
    store,
    verbs,
)
from agent_sessions.gallery import library as gallery_library
from agent_sessions.gallery import skills as skill_library
from agent_sessions.gallery import storage as gallery_storage
from agent_sessions.playbooks import loader
from agent_sessions.playbooks import store as playbook_store
from agent_sessions.sharebundle import format as fmt
from agent_sessions.sharebundle import service as bundle_service
from agent_sessions.sharebundle import template_kinds
from federation_helpers import until
from test_federation_routes import Instance, _client, _login, _wait  # noqa: F401
from test_federation_sharing import _pair_instances, paired

BUNDLED = Path(loader.__file__).resolve().parent / "bundled" / "research-brief"
ROLE_SKILLS = ("research-with-citations", "research-review")
SECRET = "s3cr3t-Value-for-the-deploy-0042"
GID = "g" * 22
CONTENT = "c" * 64


@pytest.fixture
def anyio_backend():
    return "asyncio"


def _install(root: Path, monkeypatch) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("HOME", str(root / "home"))
    monkeypatch.setenv("AGENT_SESSIONS_HOME", str(root / "app"))
    monkeypatch.setenv("AGENT_SESSIONS_PLAYBOOKS_DIR", str(root / "playbooks"))
    monkeypatch.setenv("AGENT_SESSIONS_PLAYBOOK_SECRETS", str(root / "playbook-secrets"))
    monkeypatch.setenv("AGENT_SESSIONS_TEMPLATES", str(root / "cfg" / "templates.json"))
    monkeypatch.setenv("AGENT_SESSIONS_TEMPLATE_VARS", str(root / "cfg" / "vars.json"))
    monkeypatch.setenv("AGENT_SESSIONS_TEMPLATE_SECRETS_KEY", str(root / "cfg" / "secrets.key"))
    monkeypatch.setenv("AGENT_SESSIONS_SPECIALISTS_DB", str(root / "cfg" / "specialists.db"))
    (root / "home").mkdir(exist_ok=True)
    empty = root / "bundled"
    empty.mkdir(exist_ok=True)
    monkeypatch.setattr(loader, "BUNDLED_ROOT", empty)
    specialists_store.reset_schema_cache_for_test()
    return root


@pytest.fixture
def lib(tmp_path, monkeypatch):
    assert fileedit.install_lease_signal_handler()
    library.forget_builds()
    root = _install(tmp_path / "lib", monkeypatch)
    yield root
    library.forget_builds()
    library_sync._after_write = None


# ── Library helpers ───────────────────────────────────────────────────
def skill(sid: str, body: str = "") -> str:
    gallery_library.create_skill(sid, {"SKILL.md": body or f"# {sid}\n\nDo {sid} well.\n"})
    return skill_library.get(sid)["revision"]


def playbook_files(pid: str, name: str | None = None) -> dict[str, str]:
    out = {}
    for path in BUNDLED.rglob("*"):
        if path.is_file():
            out[str(path.relative_to(BUNDLED))] = path.read_text()
    toml = out["playbook.toml"].replace('id = "research-brief"', f'id = "{pid}"', 1)
    if name is not None:
        lines = toml.split("\n")
        first = next(i for i, line in enumerate(lines) if line.startswith("name = "))
        lines[first] = f'name = "{name}"'
        toml = "\n".join(lines)
    out["playbook.toml"] = toml
    return out


def seed_playbook(pid: str = "brief-kit") -> str:
    for sid in ROLE_SKILLS:
        skill(sid)
    return playbook_store.create_playbook(playbook_files(pid))["revision"]


def role_skills(pid: str) -> list[str]:
    detail = playbook_store.get_playbook(pid)
    return sorted(
        {
            s
            for f in detail["flows"]
            for st in f["steps"]
            for s in st.get("role", {}).get("skills", [])
        }
    )


def hand_edit_skill(sid: str, text: str) -> None:
    """An edit on disk: the owner's skill revision is its tree digest, so this moves it."""
    path = gallery_storage.skills_root() / sid / "SKILL.md"
    path.write_text(text)


def mid(p, owner_id: str, kind: str = "skill") -> str:
    return library_ids.mirror_id(kind, p.a.peer_id, owner_id)


def skill_ids() -> set[str]:
    return {s["id"] for s in skill_library.listing()["skills"]}


def specialist(title: str, skills: list[dict]) -> dict:
    return specialists_store.create(
        {
            "title": title,
            "summary": "",
            "engine": "codex",
            "model": "gpt-test",
            "effort": None,
            "capacity": 1,
            "skills": skills,
        }
    )


# ── federation helpers ────────────────────────────────────────────────
async def share(p, kind: str, item_id: str, **kwargs) -> store.LibraryGrant:
    return await asyncio.to_thread(
        library.grant_item,
        p.a.store,
        kind=kind,
        item_id=item_id,
        peer_id=p.b.peer_id,
        **kwargs,
    )


async def quiet(p, monkeypatch) -> None:
    """Stop beta's own catch-ups (its rounds and the owner's hints): the test drives them."""

    async def nothing() -> None:
        return None

    monkeypatch.setattr(p.b, "_dial_round", nothing)
    monkeypatch.setattr(p.b, "library_hint", lambda peer_id: None)
    await until(lambda: not p.b._library_syncing, timeout=20)


async def catch_up(p) -> None:
    await library_sync.catch_up(p.b, p.a.peer_id)


def staged(p, grant: store.LibraryGrant) -> store.LibraryStaged | None:
    return p.b.store.library_staged(p.a.peer_id, grant.grant_id)


def mirror(p, grant: store.LibraryGrant) -> store.LibraryMirror | None:
    return p.b.store.library_mirror(p.a.peer_id, grant.grant_id)


async def accept(p, grant: store.LibraryGrant) -> dict:
    s = staged(p, grant)
    assert s is not None
    return await library_sync.apply(p.b, p.a.peer_id, grant.grant_id, s.digest, reviewed=True)


def fetch_args(grant, content, offset=0, digest=None) -> dict:
    out = {"grant_id": grant.grant_id, "revision": grant.revision, "content": content}
    out["offset"] = offset
    if digest is not None:
        out["digest"] = digest
    return out


def big_skill(sid: str, salt: str = "") -> str:
    """A skill larger than one chunk: three files under the library's per-file limit."""
    files = {"SKILL.md": f"# {sid}\n\nRead the references.{salt}\n"}
    for name in ("a", "b"):
        files[f"references/{name}.md"] = big_text(1700)
    gallery_library.create_skill(sid, files)
    return skill_library.get(sid)["revision"]


def big_text(n: int) -> str:
    """Plain prose: no random runs, nothing credential-shaped."""
    return "".join(f"Line {i}: keep the citations short and the summary plain.\n" for i in range(n))


# ── the store ─────────────────────────────────────────────────────────


def test_schema_7_is_taken_by_a_store_at_5_through_6_in_place_after_a_complete_backup(tmp_path):
    d = tmp_path / "fed"
    d.mkdir()
    db = d / store.DB_FILE
    con = sqlite3.connect(db)
    for statements in (
        store._SCHEMA_V1,
        store._SCHEMA_V2,
        store._SCHEMA_V3,
        store._SCHEMA_V4,
        store._SCHEMA_V5,
    ):
        for stmt in statements:
            con.execute(stmt)
    con.execute(
        "INSERT INTO peers (peer_id, public_key, name, state, endpoints, revision, created_at,"
        " updated_at) VALUES ('P', x'01', 'old', 'trusted', '[]', 1, 0, 0)"
    )
    con.execute("PRAGMA user_version=5")
    con.commit()
    con.close()
    st = store.Store(d)
    assert st.list_library_grants() == [] and st.library_mirrors() == []
    con = sqlite3.connect(db)
    assert con.execute("PRAGMA user_version").fetchone()[0] == store.SCHEMA_VERSION == 12
    tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert {
        "variable_grants",  # schema 6 (#2500), taken on the way
        "library_grants",
        "library_mirrors",
        "library_mirror_items",
        "library_mirror_uses",
        "library_staged",
        "library_applies",
        "library_journal",
        "library_proposals",  # schema 10 (#2128 P3)
        "library_outbox",
    } <= tables
    assert con.execute("SELECT name FROM peers").fetchone()[0] == "old"
    con.close()
    backups = list(d.glob("federation.db.bak-v5-*"))
    assert backups
    old = sqlite3.connect(backups[0])
    assert old.execute("PRAGMA user_version").fetchone()[0] == 5  # taken BEFORE the migration
    old.close()


def test_a_store_at_6_takes_schema_7_after_a_backup_and_an_older_build_refuses_it(tmp_path):
    """The order #2500 then #2128: a file at schema 6 (delivered secrets) takes the steps after it
    (7, 8 for #2518, 9 for #2500 P3 and 10 for edit proposals) in place, after a complete
    backup; its schema-6 rows stay. A build that knows 6 at most refuses the migrated file
    untouched."""
    d = tmp_path / "fed"
    d.mkdir()
    db = d / store.DB_FILE
    con = sqlite3.connect(db)
    for statements in (
        store._SCHEMA_V1,
        store._SCHEMA_V2,
        store._SCHEMA_V3,
        store._SCHEMA_V4,
        store._SCHEMA_V5,
        store._SCHEMA_V6,
    ):
        for stmt in statements:
            con.execute(stmt)
    con.execute(
        "INSERT INTO peers (peer_id, public_key, name, state, endpoints, revision, created_at,"
        " updated_at) VALUES ('P', x'01', 'old', 'trusted', '[]', 1, 0, 0)"
    )
    con.execute("PRAGMA user_version=6")
    con.commit()
    con.close()
    st = store.Store(d)
    assert st.list_library_grants() == []
    con = sqlite3.connect(db)
    assert con.execute("PRAGMA user_version").fetchone()[0] == store.SCHEMA_VERSION
    tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert {"variable_grants", "library_grants", "library_journal"} <= tables
    assert con.execute("SELECT name FROM peers").fetchone()[0] == "old"
    con.close()
    backups = list(d.glob("federation.db.bak-v6-*"))
    assert backups
    old = sqlite3.connect(backups[0])
    assert old.execute("PRAGMA user_version").fetchone()[0] == 6
    old.close()
    # An older build (it knows 6 at most) refuses the newer file and changes nothing.
    before = db.read_bytes()
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(store, "SCHEMA_VERSION", 6)
        with pytest.raises(store.StoreUnsupported):
            store.Store(d).list_peers()
    assert db.read_bytes() == before


def test_the_database_refuses_a_library_kind_level_or_apply_mode_it_does_not_know(tmp_path):
    st = store.Store(tmp_path)
    st.list_peers()
    with st._write() as con:
        for bad in (
            ("x", "skill", "a", "peer:P", "own", "review"),
            ("y", "notebook", "a", "peer:P", "use", "review"),
            ("z", "skill", "a", "peer:P", "use", "sometimes"),
        ):
            with pytest.raises(sqlite3.IntegrityError):
                con.execute(
                    "INSERT INTO library_grants (grant_id, item_kind, item_id, principal, level,"
                    " apply_mode, revision, state, created_at) VALUES (?,?,?,?,?,?,1,'live',0)",
                    bad,
                )


# ── the verb table ────────────────────────────────────────────────────


def test_the_library_verbs_take_a_grant_reference_and_nothing_else():
    fetch = verbs.PEER["library.fetch"]
    assert fetch.handle is library.library_fetch and fetch.modes == frozenset({ch.MODE_PEER})
    good = {"grant_id": GID, "revision": 2, "content": CONTENT, "offset": 0}
    assert fetch.validate(dict(good)) == {**good, "digest": None}
    for bad in (
        {**good, "content": "C" * 64},
        {**good, "content": "c" * 63},
        {**good, "digest": "nope"},
        {**good, "offset": -1},
        {**good, "offset": 1.5},
        {**good, "offset": True},
        {**good, "path": "/etc/passwd"},
        {**good, "item_id": "brief"},
        {**good, "revision": 0},
        {k: v for k, v in good.items() if k != "content"},
    ):
        with pytest.raises(ch.BadArgs):
            fetch.validate(dict(bad))
    lst = verbs.PEER["library.list"]
    assert lst.validate({}) == {"after": None, "limit": library.LIST_LIMIT_MAX}
    for bad in ({"limit": 0}, {"limit": 51}, {"after": "x"}, {"kind": "skill"}):
        with pytest.raises(ch.BadArgs):
            lst.validate(dict(bad))
    changed = verbs.PEER["library.changed"]
    assert changed.validate({}) == {}
    with pytest.raises(ch.BadArgs):
        changed.validate({"grant_id": GID, "content": CONTENT})  # a hint carries no data


# ── the owner's grants ────────────────────────────────────────────────


@pytest.mark.anyio
async def test_granting_checks_the_item_the_level_and_the_peer(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        skill("brief")
        made = await share(p, "skill", "brief")
        assert (made.item_kind, made.item_id, made.level, made.expires_at) == (
            "skill",
            "brief",
            "use",
            None,  # no expiry by default
        )
        with pytest.raises(library.LibraryError) as err:
            await share(p, "skill", "brief")
        assert err.value.status == 409
        for kwargs, code in (
            ({"kind": "memory", "item_id": "x"}, "invalid"),
            ({"kind": "specialist", "item_id": "missing"}, "unavailable"),
            ({"kind": "template", "item_id": "missing"}, "unavailable"),
            ({"kind": "skill", "item_id": "../x"}, "invalid"),
            ({"kind": "skill", "item_id": "missing"}, "unavailable"),
        ):
            with pytest.raises(library.LibraryError) as err:
                await asyncio.to_thread(
                    library.grant_item, p.a.store, peer_id=p.b.peer_id, **kwargs
                )
            assert err.value.code == code
        skill("other")
        with pytest.raises(library.LibraryError) as err:
            await share(p, "skill", "other", level="admin")
        assert "use or edit" in err.value.detail
        with pytest.raises(library.LibraryError):
            await share(p, "skill", "other", expires_in=10)
        timed = await share(p, "skill", "other", expires_in=3600)
        assert timed.expires_at is not None
        with pytest.raises(library.LibraryError) as err:
            await asyncio.to_thread(
                library.grant_item, p.a.store, kind="skill", item_id="other", peer_id="a" * 32
            )
        assert err.value.status == 404


@pytest.mark.anyio
async def test_revoking_a_peer_ends_its_library_grants_in_the_same_transaction(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        skill("brief")
        made = await share(p, "skill", "brief")
        p.pause_owner_rounds(monkeypatch)
        await asyncio.to_thread(p.a.store.revoke, p.b.peer_id)
        ended = p.a.store.get_library_grant(made.grant_id)
        assert (ended.state, ended.end_reason) == ("revoked", "peer_revoked")
        assert p.a.store.list_library_grants() == []


# ── a share arrives as a mirror, after review ─────────────────────────


@pytest.mark.anyio
async def test_a_shared_skill_is_staged_then_applied_under_a_reserved_id_only_on_accept(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        rev = skill("brief")
        made = await share(p, "skill", "brief")
        await catch_up(p)
        m = mirror(p, made)
        assert (m.state, m.item_kind, m.owner_item_id, m.applied, m.local_id) == (
            "shared",
            "skill",
            "brief",
            None,
            None,
        )
        waiting = staged(p, made)
        assert waiting is not None and waiting.content == m.content
        local = mid(p, "brief")
        assert local.startswith("peer-") and library_ids.is_mirror_shape(local)
        # Review mode: nothing an agent reads changes until the operator accepts.
        assert local not in skill_ids()
        review = await asyncio.to_thread(library_sync.review, p.b.store, p.a.peer_id, made.grant_id)
        assert [(i["kind"], i["local_id"], i["change"]) for i in review["items"]] == [
            ("skill", local, "new")
        ]
        assert review["items"][0]["files"][0]["change"] == "added"
        assert "Do brief well." in review["items"][0]["files"][0]["diff"]
        assert review["pinned"] == []
        out = await accept(p, made)
        assert out["applied"]
        assert skill_library.get(local)["revision"] == rev  # the owner's exact bytes
        m = mirror(p, made)
        assert m.applied == m.content and m.local_id == local
        assert staged(p, made) is None
        assert p.b.store.is_synced_mirror("skill", local)
        assert [r["local_id"] for r in p.b.store.library_mirror_items(p.a.peer_id)] == [local]
        # Caught up: nothing is fetched or staged again for the same content.
        await catch_up(p)
        assert staged(p, made) is None


@pytest.mark.anyio
async def test_a_playbook_travels_with_its_role_skills_rewritten_to_the_mirrors(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        seed_playbook("brief-kit")
        made = await share(p, "playbook", "brief-kit")
        await catch_up(p)
        await accept(p, made)
        pb = mid(p, "brief-kit", "playbook")
        assert role_skills(pb) == sorted(mid(p, s) for s in ROLE_SKILLS)
        for s in ROLE_SKILLS:
            assert skill_library.get(mid(p, s))["revision"] == skill_library.get(s)["revision"]
        assert role_skills("brief-kit") == sorted(ROLE_SKILLS)  # the owner's own is untouched
        items = {
            (r["item_kind"], r["owner_item_id"]): r["local_id"]
            for r in p.b.store.library_mirror_items()
        }
        assert items[("playbook", "brief-kit")] == pb
        assert p.b.store.library_mirror_uses(p.a.peer_id, made.grant_id) == sorted(
            [("playbook", "brief-kit"), *(("skill", s) for s in ROLE_SKILLS)]
        )


@pytest.mark.anyio
async def test_an_owner_save_is_staged_and_nothing_changes_here_before_it_is_accepted(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        rev = seed_playbook("brief-kit")
        made = await share(p, "playbook", "brief-kit")
        await catch_up(p)
        await accept(p, made)
        pb = mid(p, "brief-kit", "playbook")
        before = playbook_store.get_playbook(pb)["revision"]
        playbook_store.update_playbook("brief-kit", rev, playbook_files("brief-kit", "Renamed kit"))
        await catch_up(p)
        waiting = staged(p, made)
        assert waiting is not None
        assert playbook_store.get_playbook(pb)["revision"] == before  # nothing yet
        review = await asyncio.to_thread(library_sync.review, p.b.store, p.a.peer_id, made.grant_id)
        changed = [i for i in review["items"] if i["change"] == "changed"]
        assert [i["local_id"] for i in changed] == [pb]
        assert "Renamed kit" in changed[0]["files"][0]["diff"]
        await accept(p, made)
        assert playbook_store.get_playbook(pb)["name"] == "Renamed kit"


@pytest.mark.anyio
async def test_the_owner_hints_and_the_receiver_catches_up_by_itself(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        skill("brief")
        made = await share(p, "skill", "brief")  # the owner's next round sees the new grant
        await until(lambda: staged(p, made) is not None, timeout=20)


# ── ids: a mirror never collides with a local item ────────────────────


def test_a_mirror_id_is_valid_for_its_kind_and_shortened_with_a_digest():
    peer = "ABCDEFGH234567" + "A" * 18
    assert library_ids.mirror_id("skill", peer, "brief") == "peer-abcdefgh-brief"
    long = "a" * 60
    for kind, limit in library_ids.MAX_LEN.items():
        got = library_ids.mirror_id(kind, peer, long)
        assert len(got) <= limit and library_ids.is_mirror_shape(got, kind)
        assert got != library_ids.mirror_id(kind, peer, long, attempt=1)
    assert library_ids.local_base("peer-abcdefgh-brief") == "brief"
    assert library_ids.local_base("brief") == "brief"
    assert not library_ids.is_mirror_shape("peer-brief")


def test_a_local_item_can_never_be_created_in_the_reserved_shape(lib):
    with pytest.raises(playbook_store.Conflict):
        gallery_library.create_skill("peer-abcdefgh-brief", {"SKILL.md": "# x\n"})
    with pytest.raises(playbook_store.Conflict):
        playbook_store.create_playbook(playbook_files("peer-abcdefgh-kit"))
    # The mirror path itself takes ONLY that shape.
    with pytest.raises(playbook_store.Conflict):
        skill_library.save("brief", {"SKILL.md": "# x\n"}, mirror=True)
    # A file exported from a mirror elsewhere imports as an unlinked copy under the owner's id.
    skill_library.save("peer-abcdefgh-brief", {"SKILL.md": "# brief\n"}, mirror=True)
    _, data = bundle_service.export([{"kind": "skill", "id": "peer-abcdefgh-brief"}])
    plan = bundle_service.preview(data)
    dest = {i["key"]: i["dest"] for i in plan["items"]}
    assert dest["skill:peer-abcdefgh-brief"] == "brief"


@pytest.mark.anyio
async def test_a_mirror_never_takes_a_local_items_id(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        skill("brief")
        squatter = mid(p, "brief")
        # An item already in the shape (a detached copy of an earlier share, say).
        skill_library.save(squatter, {"SKILL.md": "# mine\n\nKeep me.\n"}, mirror=True)
        mine = skill_library.get(squatter)["revision"]
        made = await share(p, "skill", "brief")
        await catch_up(p)
        await accept(p, made)
        local = mirror(p, made).local_id
        assert local != squatter and library_ids.is_mirror_shape(local)
        assert skill_library.get(squatter)["revision"] == mine


# ── ending a share never deletes work ─────────────────────────────────


@pytest.mark.anyio
async def test_a_revoke_and_an_unpairing_leave_detached_usable_copies(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        monkeypatch.setenv("AGENT_SESSIONS_FEDERATION_DIR", str(p.b.store.directory))
        seed_playbook("brief-kit")
        skill("solo")
        kit = await share(p, "playbook", "brief-kit")
        solo = await share(p, "skill", "solo")
        await catch_up(p)
        await accept(p, kit)
        await accept(p, solo)
        pb = mid(p, "brief-kit", "playbook")
        # A synced mirror is changed by its owner only.
        current = playbook_store.get_playbook(pb)["revision"]
        with pytest.raises(playbook_store.StoreError) as err:
            playbook_store.update_playbook(pb, current, playbook_files(pb, "Mine now"))
        assert err.value.status == 409 and "make a local copy" in str(err.value)
        # The owner revokes the playbook: its copies become ordinary local items.
        await asyncio.to_thread(library.revoke_grant, p.a.store, kit.grant_id)
        await catch_up(p)
        m = mirror(p, kit)
        assert (m.state, m.end_reason) == ("detached", "ended")
        assert not p.b.store.is_synced_mirror("playbook", pb)
        assert playbook_store.get_playbook(pb)["revision"] == current  # still there
        assert playbook_store.update_playbook(pb, current, playbook_files(pb, "Mine now"))
        for s in ROLE_SKILLS:
            assert skill_library.get(mid(p, s))  # kept, unsynced
            assert not p.b.store.is_synced_mirror("skill", mid(p, s))
        assert p.b.store.is_synced_mirror("skill", mid(p, "solo"))
        # Unpairing here detaches everything the peer shared, in the revoke's transaction.
        await asyncio.to_thread(p.b.store.revoke, p.a.peer_id)
        m = mirror(p, solo)
        assert (m.state, m.end_reason) == ("detached", "peer_revoked")
        assert p.b.store.library_mirror_items() == []
        assert skill_library.get(mid(p, "solo"))


@pytest.mark.anyio
async def test_stop_syncing_detaches_and_a_still_listed_grant_stays_detached(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        rev = skill("brief")
        made = await share(p, "skill", "brief")
        await catch_up(p)
        await accept(p, made)
        p.b.store.stop_library_mirror(p.a.peer_id, made.grant_id)
        hand_edit_skill("brief", "# brief\n\nA new way.\n")
        library.forget_builds()
        await catch_up(p)
        m = mirror(p, made)
        assert m.state == "detached" and staged(p, made) is None
        assert skill_library.get(mid(p, "brief"))["revision"] == rev


# ── transfers ─────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_a_revoked_or_expired_grant_gets_no_bytes_even_in_the_middle_of_a_transfer(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        p.pause_owner_rounds(monkeypatch)
        big_skill("big")
        made = await share(p, "skill", "big")
        built = await asyncio.to_thread(library.build, "skill", "big")
        assert built.size > library.CHUNK_BYTES  # more than one chunk
        first = await p.call("library.fetch", fetch_args(made, built.content))
        assert first["offset"] == 0 and first["size"] == built.size
        await asyncio.to_thread(library.revoke_grant, p.a.store, made.grant_id)
        assert (
            await p.refused(
                "library.fetch",
                fetch_args(
                    made, built.content, len(base64.b64decode(first["data"])), first["digest"]
                ),
            )
            == "no_grant"
        )
        # An expiry on the owner's clock ends one the same way, at use.
        timed = await share(p, "skill", "big", expires_in=60)
        assert (await p.call("library.fetch", fetch_args(timed, built.content)))["offset"] == 0
        monkeypatch.setattr(library, "_clock", lambda: time.time() + 61)
        assert await p.refused("library.fetch", fetch_args(timed, built.content)) == "no_grant"
        page = await p.call("library.list", {})
        assert page["grants"] == []


@pytest.mark.anyio
async def test_a_chunk_built_before_a_revoke_is_not_sent(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        p.pause_owner_rounds(monkeypatch)
        skill("brief")
        made = await share(p, "skill", "brief")
        built = await asyncio.to_thread(library.build, "skill", "brief")
        real = library.chunk

        def chunk_then_revoke(b, offset, **kwargs):
            out = real(b, offset, **kwargs)
            p.a.store.revoke_library_grant(made.grant_id)
            return out

        monkeypatch.setattr(library, "chunk", chunk_then_revoke)
        assert await p.refused("library.fetch", fetch_args(made, built.content)) == "no_grant"


def test_every_chunk_answer_is_measured_against_the_budget(monkeypatch):
    data = os.urandom(600 * 1024)
    built = library.Built(
        kind="skill",
        item_id="x",
        title="x",
        content=CONTENT,
        digest=hashlib.sha256(data).hexdigest(),
        data=data,
        items=[],
        scanned_with="",
    )
    answer = library.chunk(built, 0)
    assert len(ch.encode_answer({"ok": True, "result": answer})) <= library.BUDGET
    monkeypatch.setattr(library, "BUDGET", 60 * 1024)
    small = library.chunk(built, 0)
    assert len(ch.encode_answer({"ok": True, "result": small})) <= 60 * 1024
    assert len(base64.b64decode(small["data"])) < len(base64.b64decode(answer["data"]))


@pytest.mark.anyio
async def test_an_owner_save_between_two_chunks_is_stale_and_two_revisions_are_never_assembled(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        p.pause_owner_rounds(monkeypatch)
        big_skill("big")
        made = await share(p, "skill", "big")
        await asyncio.to_thread(p.b.store.swap_library_mirrors, p.a.peer_id, [])
        page = await p.call("library.list", {})
        entry = page["grants"][0]
        await asyncio.to_thread(
            p.b.store.swap_library_mirrors, p.a.peer_id, [library_sync._entry(entry)]
        )
        m = mirror(p, made)
        real = library_sync._chunk
        calls = []

        def edit_after_first(*args):
            out = real(*args)
            calls.append(len(out))
            if len(calls) == 1:
                hand_edit_skill("big", "# big\n\nRead them again.\n")
            return out

        monkeypatch.setattr(library_sync, "_chunk", edit_after_first)
        channel = p.b.channel_for(p.a.peer_id)
        with pytest.raises(library_sync.Stale):
            await library_sync.fetch(channel, p.a.peer_id, m, entry["size"])
        assert len(calls) == 1  # the second chunk was refused as stale, nothing assembled
        monkeypatch.setattr(library_sync, "_chunk", real)
        # The catch-up starts again from the new listing and stages the NEW revision only.
        await catch_up(p)
        waiting = staged(p, made)
        now = await asyncio.to_thread(library.build, "skill", "big")
        assert waiting.content == now.content != entry["content"]
        assert waiting.digest == now.digest


@pytest.mark.anyio
@pytest.mark.parametrize("damage", ["flip", "oversize", "digest", "offset"])
async def test_a_tampered_or_oversized_chunk_refuses_the_whole_update_and_stages_nothing(
    lib, tmp_path, monkeypatch, damage
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        p.pause_owner_rounds(monkeypatch)
        skill("brief")
        made = await share(p, "skill", "brief")
        real = library.chunk

        def tampered(b, offset, **kwargs):
            out = dict(real(b, offset, **kwargs))
            raw = bytearray(base64.b64decode(out["data"]))
            if damage == "flip":
                raw[len(raw) // 2] ^= 0x01
            elif damage == "oversize":
                raw += b"x" * (library.CHUNK_BYTES * 2)
            elif damage == "digest":
                out["digest"] = "d" * 64
            else:
                out["offset"] = offset + 1
            out["data"] = base64.b64encode(bytes(raw)).decode()
            return out

        monkeypatch.setattr(library, "chunk", tampered)
        await catch_up(p)
        assert staged(p, made) is None
        assert mirror(p, made).applied is None
        staged_dir = p.b.store.directory / library_sync.STAGED_DIR
        assert not staged_dir.exists() or not [f for f in staged_dir.iterdir() if f.is_file()]
        assert not library_sync._TRANSFERS.peers and library_sync._TRANSFERS.buffered == 0


@pytest.mark.anyio
async def test_an_abandoned_transfer_is_dropped_on_both_sides(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        p.pause_owner_rounds(monkeypatch)
        big_skill("big")
        made = await share(p, "skill", "big")
        built = await asyncio.to_thread(library.build, "skill", "big")
        first = await p.call("library.fetch", fetch_args(made, built.content))
        # The owner drops a build nobody fetched from for its idle limit: the next chunk of
        # that file is stale (a new export is a new file), never bytes of another one.
        monkeypatch.setattr(library, "BUILD_IDLE_S", 0.0)
        later = time.time() + 5  # a new export of the same items is a new file (its own time)
        monkeypatch.setattr(bundle_service, "_now", lambda: later)
        await asyncio.sleep(0.01)
        n = len(base64.b64decode(first["data"]))
        assert (
            await p.refused("library.fetch", fetch_args(made, built.content, n, first["digest"]))
            == "stale"
        )
        # The receiver drops a transfer that makes no progress for its idle limit.
        monkeypatch.setattr(library_sync, "TRANSFER_IDLE_S", -1.0)
        await catch_up(p)
        assert staged(p, made) is None
        assert not library_sync._TRANSFERS.peers and library_sync._TRANSFERS.count == 0


@pytest.mark.anyio
async def test_a_late_chunk_after_the_peer_was_unpaired_is_no_grant(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        p.pause_owner_rounds(monkeypatch)  # the channel stays open: the per-call check decides
        skill("brief")
        made = await share(p, "skill", "brief")
        built = await asyncio.to_thread(library.build, "skill", "brief")
        await asyncio.to_thread(p.a.store.revoke, p.b.peer_id)
        assert await p.refused("library.fetch", fetch_args(made, built.content)) == "no_grant"


@pytest.mark.anyio
async def test_at_most_one_transfer_per_peer_and_a_bound_on_all_of_them(lib, tmp_path, monkeypatch):
    with library_sync._transfer_slot("P", 10):
        with pytest.raises(library_sync.Refused):
            with library_sync._transfer_slot("P", 10):
                pass
        monkeypatch.setattr(library_sync, "BUFFERED_MAX", 15)
        with pytest.raises(library_sync.Refused):
            with library_sync._transfer_slot("Q", 10):
                pass
    assert library_sync._TRANSFERS.count == 0 and library_sync._TRANSFERS.buffered == 0


# ── secrets ───────────────────────────────────────────────────────────


def _store_secret() -> None:
    variables.create(
        {
            "name": "deploy_token",
            "kind": "secret",
            "definition": {"label": "Token"},
            "value": SECRET,
        }
    )


@pytest.mark.anyio
async def test_a_skill_holding_a_stored_secret_is_refused_and_names_the_place_not_the_value(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        _store_secret()
        skill("leaky", f"# leaky\n\nfine line\nuse {SECRET} to deploy\n")
        with pytest.raises(library.LibraryError) as err:
            await share(p, "skill", "leaky")
        assert err.value.code == "refused"
        assert '"SKILL.md" line 4' in err.value.detail and "stored secrets" in err.value.detail
        assert SECRET not in err.value.detail
        # A credential shape, never stored, is refused too.
        skill("shaped", "# shaped\n\nkey: ghp_" + "Ab3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0dF3hJ" + "\n")
        with pytest.raises(library.LibraryError) as err:
            await share(p, "skill", "shaped")
        assert "looks like a credential" in err.value.detail


@pytest.mark.anyio
async def test_a_secret_stored_after_the_grant_stops_metadata_and_bytes_on_the_owner(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        p.pause_owner_rounds(monkeypatch)
        skill("later", "# later\n\nthe word is orangeumbrellaharbor here\n")
        made = await share(p, "skill", "later")
        built = await asyncio.to_thread(library.build, "skill", "later")
        variables.create(
            {
                "name": "harbor_word",
                "kind": "secret",
                "definition": {"label": "Word"},
                "value": "orangeumbrellaharbor",
            }
        )
        page = await p.call("library.list", {})
        assert page["grants"] == [
            {
                "grant_id": made.grant_id,
                "revision": made.revision,
                "kind": "skill",
                "level": "use",
                "expires_at": None,
                "unavailable": True,
            }
        ]  # no id, no title, no content revision
        assert await p.refused("library.fetch", fetch_args(made, built.content)) == "unavailable"
        await catch_up(p)
        assert staged(p, made) is None


@pytest.mark.anyio
async def test_an_unreadable_secret_inventory_sends_nothing(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        p.pause_owner_rounds(monkeypatch)
        skill("brief")
        made = await share(p, "skill", "brief")
        built = await asyncio.to_thread(library.build, "skill", "brief")

        def unreadable():
            raise template_kinds.Refused("the secret check can't run")

        monkeypatch.setattr(template_kinds, "secret_inventory", unreadable)
        assert await p.refused("library.list", {}) == "unavailable"
        assert await p.refused("library.fetch", fetch_args(made, built.content)) == "unavailable"
        with pytest.raises(library.LibraryError) as err:
            await share(p, "skill", "brief")
        assert err.value.status == 503


@pytest.mark.anyio
async def test_a_playbook_secrets_file_is_never_part_of_what_travels(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        seed_playbook("brief-kit")
        marker = "DEPLOY-FILE-CONTENT-never-shared-7781"
        secret_dir = Path(os.environ["AGENT_SESSIONS_PLAYBOOK_SECRETS"]) / "brief-kit"
        secret_dir.mkdir(parents=True)
        (secret_dir / "deploy.env").write_text(f"TOKEN={marker}\n")
        made = await share(p, "playbook", "brief-kit")
        await catch_up(p)
        data = library_sync._read_staged(p.b.store, staged(p, made))
        assert marker.encode() not in data
        assert all("secret" not in i.id for i in fmt.read(data).items)


# ── review, auto-apply and pins ───────────────────────────────────────


@pytest.mark.anyio
async def test_an_update_that_moves_a_pinned_revision_waits_for_review_even_under_auto_apply(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        skill("brief")
        made = await share(p, "skill", "brief")
        await catch_up(p)
        p.b.store.set_library_apply_mode(p.a.peer_id, made.grant_id, "auto")
        await catch_up(p)  # auto-apply, nothing pinned yet
        local = mid(p, "brief")
        pinned_rev = skill_library.get(local)["revision"]
        assert mirror(p, made).applied is not None
        spec = specialist("Release captain", [{"id": local, "revision": pinned_rev}])
        hand_edit_skill("brief", "# brief\n\nSomething new.\n")
        library.forget_builds()
        await catch_up(p)
        assert staged(p, made) is not None  # held: still waiting
        assert skill_library.get(local)["revision"] == pinned_rev
        review = await asyncio.to_thread(library_sync.review, p.b.store, p.a.peer_id, made.grant_id)
        assert [(d["id"], d["title"], d["in_share"]) for d in review["pinned"]] == [
            (spec["id"], "Release captain", False)
        ]
        with pytest.raises(library_sync.Held) as held:
            await library_sync.apply(
                p.b, p.a.peer_id, made.grant_id, staged(p, made).digest, reviewed=False
            )
        assert held.value.pinned[0]["skills"] == [local]
        await accept(p, made)  # the operator's acceptance lets it through; the pin path decides
        assert skill_library.get(local)["revision"] != pinned_rev
        with pytest.raises(skill_bundles.BundleRefused):
            skill_bundles.prove_pins([{"id": local, "revision": pinned_rev}])


@pytest.mark.anyio
async def test_pinned_dependents_are_found_before_the_first_write_outside_the_closure_too(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        seed_playbook("brief-kit")
        made = await share(p, "playbook", "brief-kit")
        await catch_up(p)
        await accept(p, made)
        local = mid(p, ROLE_SKILLS[0])
        specialist("Outside", [{"id": local, "revision": skill_library.get(local)["revision"]}])
        hand_edit_skill(ROLE_SKILLS[0], "# changed\n\nNew guidance.\n")
        library.forget_builds()
        p.b.store.set_library_apply_mode(p.a.peer_id, made.grant_id, "auto")
        writes = []
        library_sync._after_write = lambda kind, local_id: writes.append(local_id)
        await catch_up(p)
        assert writes == []  # held before the first write
        assert p.b.store.open_library_applies() == []
        assert staged(p, made) is not None


# ── one closure, one transaction ──────────────────────────────────────


class Crash(BaseException):
    """A process dying between two writes: no `except Exception` runs."""


async def _two_dependents(p) -> tuple:
    """A mirrored skill used by two dependents: the mirrored playbook (in the closure) and a
    LOCAL specialist outside it. Then the owner changes both the skill and the playbook."""
    rev = seed_playbook("brief-kit")
    made = await share(p, "playbook", "brief-kit")
    await catch_up(p)
    await accept(p, made)
    shared = mid(p, ROLE_SKILLS[0])
    old = skill_library.get(shared)["revision"]
    pb = mid(p, "brief-kit", "playbook")
    old_pb = playbook_store.get_playbook(pb)["revision"]
    specialist("Local captain", [{"id": shared, "revision": old}])
    hand_edit_skill(ROLE_SKILLS[0], "# changed\n\nNew guidance.\n")
    playbook_store.update_playbook("brief-kit", rev, playbook_files("brief-kit", "New kit"))
    library.forget_builds()
    await catch_up(p)
    assert staged(p, made) is not None
    return made, shared, old, pb, old_pb


@pytest.mark.anyio
async def test_a_closure_that_fails_after_writing_a_shared_skill_restores_it_from_the_journal(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        made, shared, old, pb, old_pb = await _two_dependents(p)
        seen = []

        def fail_after_the_skill(kind, local_id):
            seen.append((kind, local_id, skill_library.get(shared)["revision"]))
            if local_id == shared:
                raise RuntimeError("the disk went away")

        library_sync._after_write = fail_after_the_skill
        with pytest.raises(RuntimeError):
            await accept(p, made)
        assert seen and seen[0][1] == shared and seen[0][2] != old  # it WAS written
        library_sync._after_write = None
        assert skill_library.get(shared)["revision"] == old  # restored
        assert playbook_store.get_playbook(pb)["revision"] == old_pb
        assert p.b.store.open_library_applies() == []
        # Neither dependent resolves the new skill: the specialist's pin still proves, and the
        # mirrored playbook is the previous one.
        skill_bundles.prove_pins([{"id": shared, "revision": old}])
        assert staged(p, made) is not None  # kept for a retry
        await accept(p, made)
        assert playbook_store.get_playbook(pb)["name"] == "New kit"


@pytest.mark.anyio
async def test_a_crash_between_a_write_and_the_commit_rolls_back_before_federation_serves(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        made, shared, old, pb, old_pb = await _two_dependents(p)

        def crash(kind, local_id):
            if local_id == shared:
                raise Crash()

        library_sync._after_write = crash
        digest = staged(p, made).digest
        with pytest.raises(Crash):
            await asyncio.to_thread(
                library_sync._apply_blocking,
                p.b.store,
                p.a.peer_id,
                made.grant_id,
                digest,
                reviewed=True,
            )
        library_sync._after_write = None
        assert skill_library.get(shared)["revision"] != old  # half applied, as a crash leaves it
        assert len(p.b.store.open_library_applies()) == 1
        directory = p.b.store.directory
    # A restart over the same store: the journal is rolled back in `start`, before the door
    # opens or the dialer runs.
    again = service.Federation(directory=directory, addresses=[])
    monkeypatch.setattr(library_sync, "recover", _failing_recover)
    again.start()
    assert not again.library_ready() and not again.accepting()
    await again.stop()
    monkeypatch.undo()
    _install(tmp_path / "lib", monkeypatch)  # undo() dropped the install's env too
    again = service.Federation(directory=directory, addresses=[])
    again.start()
    try:
        assert again.library_ready()
        assert skill_library.get(shared)["revision"] == old
        assert playbook_store.get_playbook(pb)["revision"] == old_pb
        assert again.store.open_library_applies() == []
    finally:
        await again.stop()


@pytest.mark.anyio
@pytest.mark.parametrize("withdrawal", ["stop", "reject", "review", "unpair"])
async def test_a_withdrawal_while_an_apply_writes_undoes_it_and_nothing_stays_readable(
    lib, tmp_path, monkeypatch, withdrawal
):
    """Stop syncing, Reject, switching back to review (for an automatic apply) and an
    unpairing each withdraw the authorization of an apply already writing: its commit record
    refuses, every written mirror is restored, and the bytes are the previous ones."""
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        # The marker file is shared by both instances of this process: alpha's own round
        # would run `recover` on ITS store and take a marker beta still needs down.
        p.pause_owner_rounds(monkeypatch)
        made, shared, old, pb, old_pb = await _two_dependents(p)
        digest = staged(p, made).digest
        if withdrawal == "review":
            p.b.store.set_library_apply_mode(p.a.peer_id, made.grant_id, "auto")
            # No pin to hold the automatic apply for review: the withdrawal alone stops it.
            spec = specialists_store.list_all()[0]
            specialists_store.set_archived(spec["id"], True, expect_revision=spec["revision"])

        def withdraw(kind, local_id):
            if local_id != shared:
                return
            if withdrawal == "stop":
                p.b.store.stop_library_mirror(p.a.peer_id, made.grant_id)
            elif withdrawal == "reject":
                p.b.store.reject_library_update(p.a.peer_id, made.grant_id, digest)
            elif withdrawal == "review":
                p.b.store.set_library_apply_mode(p.a.peer_id, made.grant_id, "review")
            else:
                p.b.store.revoke(p.a.peer_id)

        library_sync._after_write = withdraw
        with pytest.raises(library_sync.SyncError) as err:
            await library_sync.apply(
                p.b, p.a.peer_id, made.grant_id, digest, reviewed=withdrawal != "review"
            )
        library_sync._after_write = None
        assert err.value.code == "gone"
        assert skill_library.get(shared)["revision"] == old  # the bytes, not just the rows
        assert playbook_store.get_playbook(pb)["revision"] == old_pb
        assert p.b.store.open_library_applies() == [] and not library_gate.marked()


@pytest.mark.anyio
async def test_a_withdrawal_before_the_gate_is_read_inside_it_and_nothing_is_written(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        made, shared, old, pb, old_pb = await _two_dependents(p)
        digest = staged(p, made).digest
        held = threading.Event()
        release = threading.Event()

        def hold_gate():
            with library_gate.applying():
                held.set()
                release.wait(5)

        t = threading.Thread(target=hold_gate)
        t.start()
        held.wait()
        writes = []
        library_sync._after_write = lambda kind, local_id: writes.append(local_id)
        parked = asyncio.ensure_future(
            library_sync.apply(p.b, p.a.peer_id, made.grant_id, digest, reviewed=True)
        )
        await asyncio.sleep(0.2)  # the apply is parked at the gate
        p.b.store.stop_library_mirror(p.a.peer_id, made.grant_id)
        release.set()
        with pytest.raises(library_sync.SyncError) as err:
            await parked
        t.join()
        assert err.value.code == "gone" and writes == []
        assert skill_library.get(shared)["revision"] == old


@pytest.mark.anyio
async def test_a_failed_commit_record_is_undone_before_any_reader_gets_the_gate(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        # The marker file is shared by both instances of this process: alpha's own round
        # would run `recover` on ITS store and take a marker beta still needs down.
        p.pause_owner_rounds(monkeypatch)
        made, shared, old, pb, old_pb = await _two_dependents(p)
        written = {}

        def note(kind, local_id):
            if local_id == shared:
                written["rev"] = skill_library.get(shared)["revision"]

        def failing_commit(*args, **kwargs):
            raise sqlite3.OperationalError("disk I/O error")

        library_sync._after_write = note
        monkeypatch.setattr(p.b.store, "commit_library_apply", failing_commit)
        with pytest.raises(sqlite3.OperationalError):
            await accept(p, made)
        library_sync._after_write = None
        assert written["rev"] != old  # it had been written
        assert skill_library.get(shared)["revision"] == old
        assert playbook_store.get_playbook(pb)["revision"] == old_pb
        assert p.b.store.open_library_applies() == [] and not library_gate.marked()
        skill_bundles.prove_pins([{"id": shared, "revision": old}])
        with pytest.raises(skill_bundles.BundleRefused):
            skill_bundles.prove_pins([{"id": shared, "revision": written["rev"]}])


@pytest.mark.anyio
async def test_a_rollback_that_fails_keeps_readers_and_applies_out_until_it_is_recovered(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        # The marker file is shared by both instances of this process: alpha's own round
        # would run `recover` on ITS store and take a marker beta still needs down.
        p.pause_owner_rounds(monkeypatch)
        made, shared, old, pb, old_pb = await _two_dependents(p)

        def fail(kind, local_id):
            if local_id == shared:
                raise RuntimeError("the disk went away")

        real_rollback = library_sync.rollback

        def broken_rollback(st, journal):
            raise OSError("still away")

        library_sync._after_write = fail
        monkeypatch.setattr(library_sync, "rollback", broken_rollback)
        with pytest.raises(library_sync.Blocked):
            await accept(p, made)
        library_sync._after_write = None
        assert library_gate.marked() and not p.b.library_ready()
        # No reader runs the half-written closure, and no other apply starts.
        monkeypatch.setattr(library_gate, "WAIT_S", 0.2)
        with pytest.raises(skill_bundles.BundleRefused) as refused:
            skill_bundles.prove_pins([{"id": shared, "revision": old}])
        assert refused.value.transient
        with pytest.raises(library_sync.SyncError):
            await accept(p, made)
        # The disk is back: the round's recovery undoes it and lets readers in again.
        monkeypatch.setattr(library_sync, "rollback", real_rollback)
        await p.b._library_round()
        assert p.b.library_ready() and not library_gate.marked()
        assert skill_library.get(shared)["revision"] == old
        assert playbook_store.get_playbook(pb)["revision"] == old_pb
        skill_bundles.prove_pins([{"id": shared, "revision": old}])


@pytest.mark.anyio
async def test_an_apply_queued_behind_a_failed_one_neither_runs_nor_clears_its_marker(
    lib, tmp_path, monkeypatch
):
    """Apply B passes the early check and queues at the gate while apply A prepares. A writes,
    fails, and cannot be undone: the marker stays up. B, once it has the gate, must refuse
    (`Blocked`) and leave the marker up, so no reader resolves A's uncommitted bytes before
    `recover`."""
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        # The marker file is shared by both instances of this process: alpha's own round
        # would run `recover` on ITS store and take a marker beta still needs down.
        p.pause_owner_rounds(monkeypatch)
        made, shared, old, pb, old_pb = await _two_dependents(p)
        skill("solo")
        solo = await share(p, "skill", "solo")
        await catch_up(p)
        assert staged(p, solo) is not None
        results: dict = {}
        real_mark = library_gate.mark
        b_started = threading.Event()

        def run_b():
            b_started.set()
            try:
                results["b"] = library_sync._apply_blocking(
                    p.b.store, p.a.peer_id, solo.grant_id, staged(p, solo).digest, reviewed=True
                )
            except Exception as exc:  # noqa: BLE001 — the outcome is the assertion
                results["b"] = exc

        tb = threading.Thread(target=run_b)

        def mark_after_b_queued():
            tb.start()
            b_started.wait()
            time.sleep(0.3)  # B is past its early check, waiting for the gate A holds
            real_mark()

        def fail(kind, local_id):
            if local_id == shared:
                raise RuntimeError("the disk went away")

        def broken_rollback(st, journal):
            raise OSError("still away")

        real_rollback = library_sync.rollback
        monkeypatch.setattr(library_gate, "mark", mark_after_b_queued)
        monkeypatch.setattr(library_sync, "rollback", broken_rollback)
        library_sync._after_write = fail
        with pytest.raises(library_sync.Blocked):
            await asyncio.to_thread(
                library_sync._apply_blocking,
                p.b.store,
                p.a.peer_id,
                made.grant_id,
                staged(p, made).digest,
                reviewed=True,
            )
        tb.join(10)
        library_sync._after_write = None
        monkeypatch.setattr(library_gate, "mark", real_mark)
        assert isinstance(results["b"], library_sync.Blocked)
        assert library_gate.marked()  # B did not clear A's marker
        assert len(p.b.store.open_library_applies()) == 1
        assert mirror(p, solo).applied is None  # B wrote nothing
        monkeypatch.setattr(library_gate, "WAIT_S", 0.2)
        with pytest.raises(skill_bundles.BundleRefused):
            skill_bundles.prove_pins(
                [{"id": shared, "revision": skill_library.get(shared)["revision"]}]
            )
        # Recovery undoes A; then B's update applies normally.
        monkeypatch.setattr(library_sync, "rollback", real_rollback)
        assert library_sync.recover(p.b.store)
        assert not library_gate.marked()
        assert skill_library.get(shared)["revision"] == old
        await accept(p, solo)
        assert mirror(p, solo).applied is not None


@pytest.mark.anyio
@pytest.mark.parametrize("where", ["journal", "marker"])
async def test_a_failure_before_the_first_write_takes_the_marker_down_again(
    lib, tmp_path, monkeypatch, where
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        # The marker file is shared by both instances of this process: alpha's own round
        # would run `recover` on ITS store and take a marker beta still needs down.
        p.pause_owner_rounds(monkeypatch)
        made, shared, old, pb, old_pb = await _two_dependents(p)
        writes = []
        library_sync._after_write = lambda kind, local_id: writes.append(local_id)
        if where == "journal":

            def busy(*args, **kwargs):
                raise store.StoreBusy()

            monkeypatch.setattr(p.b.store, "open_library_apply", busy)
            expected = store.StoreBusy
        else:
            real_mark = library_gate.mark

            def half_mark():
                real_mark()  # the file exists...
                raise OSError("...and the flush failed")

            monkeypatch.setattr(library_gate, "mark", half_mark)
            expected = OSError
        with pytest.raises(expected):
            await accept(p, made)
        library_sync._after_write = None
        assert writes == [] and not library_gate.marked()
        assert p.b.store.open_library_applies() == []
        assert p.b.library_ready()
        skill_bundles.prove_pins([{"id": shared, "revision": old}])


@pytest.mark.anyio
async def test_the_ordinary_round_recovers_a_stray_marker(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        # The marker file is shared by both instances of this process: alpha's own round
        # would run `recover` on ITS store and take a marker beta still needs down.
        p.pause_owner_rounds(monkeypatch)
        rev = skill("brief")
        made = await share(p, "skill", "brief")
        await catch_up(p)
        await accept(p, made)
        local = mid(p, "brief")
        library_gate.mark()  # left by a process that died before its journal was opened
        monkeypatch.setattr(library_gate, "WAIT_S", 0.2)
        with pytest.raises(skill_bundles.BundleRefused):
            skill_bundles.prove_pins([{"id": local, "revision": rev}])
        await p.b._library_round()
        assert not library_gate.marked()
        skill_bundles.prove_pins([{"id": local, "revision": rev}])


def _failing_recover(st):
    raise OSError("the library can't be written")


@pytest.mark.anyio
async def test_a_launch_waits_for_an_apply_and_never_reads_half_a_closure(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        made, shared, old, pb, old_pb = await _two_dependents(p)
        outcomes = []

        def launch_during_the_apply(kind, local_id):
            if local_id != shared:
                return
            # The skill is written and the playbook is not: a launch now must not read it.
            try:
                with library_gate.reading(timeout=0.3):
                    outcomes.append("read")
            except library_gate.Updating:
                outcomes.append("waited, then refused")
            try:
                skill_bundles.prove_pins([{"id": shared, "revision": old}])
                outcomes.append("launched")
            except skill_bundles.BundleRefused as exc:
                outcomes.append(("refused", exc.transient, str(exc)))

        monkeypatch.setattr(library_gate, "WAIT_S", 0.3)
        library_sync._after_write = launch_during_the_apply
        await accept(p, made)
        library_sync._after_write = None
        assert outcomes[0] == "waited, then refused"
        assert outcomes[1] == ("refused", True, library_gate.UPDATING)
        # After the commit a launch reads the whole new closure (and its pin decides).
        held = threading.Event()

        def hold_gate():
            with library_gate.applying():
                held.set()
                time.sleep(0.4)

        t = threading.Thread(target=hold_gate)
        t.start()
        held.wait()
        start = time.monotonic()
        new = skill_library.get(shared)["revision"]
        monkeypatch.setattr(library_gate, "WAIT_S", 5.0)
        await asyncio.to_thread(skill_bundles.prove_pins, [{"id": shared, "revision": new}])
        assert time.monotonic() - start >= 0.3  # it WAITED for the apply, then read
        t.join()


@pytest.mark.anyio
async def test_a_launch_that_pins_no_mirror_never_touches_the_gate(lib, monkeypatch):
    rev = skill("plain")
    with library_gate.applying():
        await asyncio.to_thread(skill_bundles.prove_pins, [{"id": "plain", "revision": rev}])


# ── catch-up ──────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_a_reconnect_catches_up_from_the_list(lib, tmp_path, monkeypatch):
    monkeypatch.setattr(service, "BACKOFF_MIN_S", 0.05)
    monkeypatch.setattr(service, "BACKOFF_MAX_S", 0.2)
    async with paired(tmp_path, monkeypatch) as p:
        skill("brief")
        made = await share(p, "skill", "brief")
        await until(lambda: staged(p, made) is not None, timeout=20)
        await accept(p, made)
        applied = mirror(p, made).applied
        # The channel goes away; the owner changes the skill while it is down.
        p.net.down.update({"alpha", "beta"})
        p.a.channel_for(p.b.peer_id).close("test")
        await until(lambda: p.b.channel_for(p.a.peer_id) is None)

        # No hint can say so: only the reconnect's own catch-up can find the change.
        async def no_hint(fed) -> None:
            return None

        monkeypatch.setattr(library, "announce", no_hint)
        hand_edit_skill("brief", "# brief\n\nChanged while you were away.\n")
        library.forget_builds()
        p.net.down.clear()
        await until(lambda: p.b.channel_for(p.a.peer_id) is not None, timeout=30)
        await until(
            lambda: staged(p, made) is not None and staged(p, made).content != applied,
            timeout=30,
        )


# ── the operator routes ───────────────────────────────────────────────

ROUTES = [
    ("get", "/api/federation/library/grants", None),
    ("post", "/api/federation/library/grants", {"kind": "skill", "id": "x", "peer_id": "a" * 32}),
    ("post", f"/api/federation/library/grants/{GID}/revoke", None),
    ("get", "/api/federation/library/shared", None),
    ("get", f"/api/federation/library/shared/{'a' * 32}/{GID}/update", None),
    ("post", f"/api/federation/library/shared/{'a' * 32}/{GID}/update/accept", {"digest": CONTENT}),
    ("post", f"/api/federation/library/shared/{'a' * 32}/{GID}/update/reject", {"digest": CONTENT}),
    ("post", f"/api/federation/library/shared/{'a' * 32}/{GID}/apply-mode", {"mode": "auto"}),
    ("post", f"/api/federation/library/shared/{'a' * 32}/{GID}/stop", None),
]


def test_every_library_route_needs_a_session_and_every_write_csrf(auth_cfg, lib):
    with _client(auth_cfg) as c:
        for method, path, body in ROUTES:
            r = getattr(c, method)(path, **({"json": body} if body is not None else {}))
            assert r.status_code in (401, 403), (method, path, r.status_code)
        _login(c, auth_cfg)
        for method, path, body in ROUTES:
            if method != "post":
                continue
            r = c.post(path, json=body or {})  # a session but no CSRF token
            assert r.status_code == 403, (path, r.status_code)


def test_the_routes_answer_their_refusals(auth_cfg, lib):
    with _client(auth_cfg) as c:
        headers = _login(c, auth_cfg)
        assert c.get("/api/federation/library/grants", headers=headers).json() == {"grants": []}
        listed = c.get("/api/federation/library/shared", headers=headers).json()
        assert (listed["shared"], listed["mirrored"]) == ([], [])
        assert isinstance(listed["owner"], bool)
        r = c.post(
            "/api/federation/library/grants",
            json={"kind": "skill", "id": "missing", "peer_id": "a" * 32},
            headers=headers,
        )
        assert r.status_code in (404, 422) and r.headers["cache-control"] == "no-store"
        r = c.post(
            f"/api/federation/library/shared/{'a' * 32}/{GID}/apply-mode",
            json={"mode": "always"},
            headers=headers,
        )
        assert r.status_code == 422
        r = c.post(
            f"/api/federation/library/shared/{'a' * 32}/{GID}/update/reject",
            json={"digest": CONTENT},
            headers=headers,
        )
        assert r.status_code == 409
        r = c.get(f"/api/federation/library/shared/{'a' * 32}/{GID}/update", headers=headers)
        assert r.status_code == 404
        r = c.get(f"/api/federation/library/shared/bad/{GID}/update", headers=headers)
        assert r.status_code == 404


def test_two_running_apps_share_a_playbook_and_keep_it_in_sync(
    auth_cfg, lib, tmp_path, monkeypatch
):
    monkeypatch.setattr(service, "DIAL_TICK_S", 0.1)
    monkeypatch.setattr(library, "ANNOUNCE_EVERY_S", 0.5)
    a = Instance(auth_cfg, tmp_path / "a" / "federation")
    b = Instance(auth_cfg, tmp_path / "b" / "federation")
    try:
        alpha, beta = _pair_instances(a, b)
        rev = seed_playbook("brief-kit")
        r = a.post("/library/grants", {"kind": "playbook", "id": "brief-kit", "peer_id": beta})
        assert r.status_code == 201, r.text
        assert r.json()["level"] == "use" and r.json()["expires_at"] is None
        listed = a.http.get("/api/federation/library/grants", headers=a.read).json()["grants"]
        assert [(g["id"], g["title"], g["along"]) for g in listed] == [
            ("brief-kit", "Research brief", len(ROLE_SKILLS))
        ]

        def waiting():
            rows = b.http.get("/api/federation/library/shared", headers=b.read).json()["shared"]
            return rows and rows[0]["update"] and rows[0]

        row = _wait(waiting, timeout=30)
        assert row["peer_id"] == alpha and row["owner_online"] is True and not row["in_sync"]
        update = b.http.get(
            f"/api/federation/library/shared/{alpha}/{row['grant_id']}/update", headers=b.read
        ).json()
        assert {i["change"] for i in update["items"]} == {"new"}
        r = b.post(
            f"/library/shared/{alpha}/{row['grant_id']}/update/accept",
            {"digest": row["update"]["digest"]},
        )
        assert r.status_code == 200, r.text
        pb = library_ids.mirror_id("playbook", alpha, "brief-kit")
        assert playbook_store.get_playbook(pb)["revision"]
        # The receiver records when it last read the owner's whole list.
        _wait(
            lambda: b.http.get("/api/federation/library/shared", headers=b.read).json()["shared"][
                0
            ]["checked_at"],
            timeout=30,
        )
        shared = b.http.get("/api/federation/library/shared", headers=b.read).json()
        name = next(x["name"] for x in b.state()["peers"] if x["peer_id"] == alpha)
        assert {(m["kind"], m["local_id"], m["peer_name"]) for m in shared["mirrored"]} == {
            ("playbook", pb, name),
            *(("skill", library_ids.mirror_id("skill", alpha, s), name) for s in ROLE_SKILLS),
        }
        # Exported to a file, the mirror says where it came from in the label only.
        r = b.http.post(
            "/api/share/export", json={"items": [{"kind": "playbook", "id": pb}]}, headers=b.write
        )
        assert r.status_code == 200, r.text
        assert fmt.read(r.content).source == f"shared by {name}"
        # The owner saves; the receiver stages the update by itself and applies it on accept.
        playbook_store.update_playbook("brief-kit", rev, playbook_files("brief-kit", "Kit two"))
        row = _wait(lambda: (waiting() or None), timeout=40)
        r = b.post(
            f"/library/shared/{alpha}/{row['grant_id']}/update/accept",
            {"digest": row["update"]["digest"]},
        )
        assert r.status_code == 200, r.text
        assert playbook_store.get_playbook(pb)["name"] == "Kit two"
        # The owner revokes: the copy stays, detached.
        assert a.post(f"/library/grants/{row['grant_id']}/revoke").status_code == 200

        def detached():
            rows = b.http.get("/api/federation/library/shared", headers=b.read).json()["shared"]
            return rows and rows[0]["state"] == "detached" and rows[0]

        _wait(detached, timeout=40)
        assert playbook_store.get_playbook(pb)["name"] == "Kit two"
    finally:
        a.stop()
        b.stop()
