"""Library sharing of specialists (#2128 P4a): grant, mirror, update review and apply, revoke.

A specialist travels with every skill it pins, through the same share-bundle file as a skill or a
playbook (#1714 P2's export). On the receiving side it is a mirror under a reserved id, written
as versions of the specialist store (`specialists_store.write_mirror`), its pins pointing at the
mirrored skills. What it runs on is settled HERE, as #1714 P2 settles a file's suggestion: the
owner's suggestion on a first sync when it runs here, the receiver's own choice kept on every
update, and the operator's choice whenever neither holds (an update waits for it, under
auto-apply too).

Two `paired` instances in one process, as in `test_federation_library`: they share this process's
Library stores, so the owner's specialist and the receiver's `peer-<alpha>-…` mirror live side by
side in one pool.
"""

# ruff: noqa: F811 — fixtures imported from the other test modules
from __future__ import annotations

import asyncio

import pytest

from agent_sessions import engines, skill_bundles, specialists, specialists_store
from agent_sessions.federation import library, library_gate, library_ids, library_sync
from agent_sessions.federation.service import FederationError
from agent_sessions.gallery import skills as skill_library
from agent_sessions.routes import federation_library as routes
from test_federation_library import (  # noqa: F401
    Crash,
    accept,
    anyio_backend,
    catch_up,
    hand_edit_skill,
    lib,
    mid,
    mirror,
    quiet,
    share,
    skill,
    skill_ids,
    staged,
)
from test_federation_sharing import paired
from test_share_specialists import startable  # noqa: F401

AGENT = "claude"  # a terminal agent with a tool channel; its catalog offers MODEL
MODEL = "claude-opus-5"


def _other() -> str:
    """Another terminal agent with a tool channel: what the receiver runs it on instead."""
    return next(
        p.engine_id
        for p in engines.all_providers()
        if p.manifest
        and p.manifest.identity.kind == "agent"
        and p.manifest.tools_mcp is not None
        and p.manifest.runtime == "pty"
        and p.engine_id != AGENT
    )


def owner_specialist(title: str = "Release captain", pins: tuple[str, ...] = ("brief",)) -> str:
    revisions = specialists.library_revisions()
    draft = {
        "title": title,
        "summary": "Ships the release.",
        "skills": [{"id": s, "revision": revisions[s]} for s in pins],
        "engine": AGENT,
        "model": MODEL,
        "effort": None,
        "capacity": 2,
    }
    return specialists_store.create(specialists.check_draft(draft))["id"]


def resave(sid: str, **change) -> None:
    """The owner saves a new version: every pin at the library's current revision."""
    spec = specialists_store.get(sid)
    body = specialists_store._body_of(spec["current"])
    revisions = specialists.library_revisions()
    body["skills"] = [{"id": k["id"], "revision": revisions[k["id"]]} for k in body["skills"]]
    specialists_store.update(sid, {**body, **change}, expect_revision=spec["revision"])


def review(p, made) -> dict:
    return library_sync.review(p.b.store, p.a.peer_id, made.grant_id)


def view(p, made) -> dict:
    return next(i for i in review(p, made)["items"] if i["kind"] == "specialist")["specialist"]


async def settle_accept(p, made, settle: dict | None) -> dict:
    s = staged(p, made)
    assert s is not None
    return await library_sync.apply(
        p.b, p.a.peer_id, made.grant_id, s.digest, reviewed=True, settle=settle
    )


async def shared_specialist(p, monkeypatch, pins=("brief", "tdd"), receiver_runs=None):
    """The owner shares a specialist pinning ``pins``; beta stages its first update.
    ``receiver_runs()`` changes which agents can start before beta reads it."""
    await quiet(p, monkeypatch)
    p.pause_owner_rounds(monkeypatch)
    monkeypatch.setenv("AGENT_SESSIONS_FEDERATION_DIR", str(p.b.store.directory))
    for s in pins:
        skill(s)
    sid = owner_specialist(pins=pins)
    made = await share(p, "specialist", sid)
    if receiver_runs is not None:
        receiver_runs()
    await catch_up(p)
    return sid, made, mid(p, sid, "specialist")


def versions(sid: str) -> int:
    return len(specialists_store.versions(sid))


# ── grant and first sync ──────────────────────────────────────────────


@pytest.mark.anyio
async def test_a_specialist_is_mirrored_with_its_pinned_skills_and_pins_the_mirrors(
    lib, tmp_path, monkeypatch, startable
):
    async with paired(tmp_path, monkeypatch) as p:
        sid, made, local = await shared_specialist(p, monkeypatch)
        got = review(p, made)
        assert [(i["kind"], i["change"]) for i in got["items"]] == [
            ("skill", "new"),
            ("skill", "new"),
            ("specialist", "new"),
        ]
        settled = view(p, made)
        assert settled["settled"] == {"engine": AGENT, "model": MODEL, "effort": None}
        assert settled["kept"] is None and settled["settle_reason"] is None
        await accept(p, made)
        assert mirror(p, made).local_id == local and library_ids.is_mirror_shape(local)
        cur = specialists_store.get(local)["current"]
        assert (cur["title"], cur["engine"], cur["model"], cur["version"]) == (
            "Release captain",
            AGENT,
            MODEL,
            1,
        )
        # Every pin names the MIRRORED skill at its local revision, and proves.
        assert cur["skills"] == [
            {"id": mid(p, s), "revision": skill_library.get(mid(p, s))["revision"]}
            for s in ("brief", "tdd")
        ]
        skill_bundles.prove_pins(cur["skills"])
        assert p.b.store.is_synced_mirror("specialist", local)
        # The owner's own specialist is untouched.
        assert specialists_store.get(sid)["current"]["skills"][0]["id"] == "brief"


@pytest.mark.anyio
async def test_a_suggestion_that_does_not_run_here_holds_even_under_auto_apply_until_settled(
    lib, tmp_path, monkeypatch, startable
):
    async with paired(tmp_path, monkeypatch) as p:
        other = _other()
        # The owner's suggestion is not installed here.
        sid, made, local = await shared_specialist(
            p, monkeypatch, receiver_runs=lambda: startable(other)
        )
        p.b.store.set_library_apply_mode(p.a.peer_id, made.grant_id, "auto")
        await catch_up(p)  # auto-apply: held, nothing written
        assert staged(p, made) is not None
        assert local not in specialists_store.ids() and mid(p, "brief") not in skill_ids()
        got = view(p, made)
        assert got["settled"] is None and f"suggests {AGENT} · {MODEL}" in got["settle_reason"]
        with pytest.raises(library_sync.Held) as held:
            await settle_accept(p, made, None)  # accepted, but nothing settled runs it here
        assert held.value.code == "settle" and held.value.settle["settled"] is None
        with pytest.raises(library_sync.SyncError) as bad:
            await settle_accept(p, made, {"engine": AGENT, "model": MODEL, "effort": None})
        assert (bad.value.code, bad.value.status) == ("settle", 422)
        assert p.b.store.open_library_applies() == [] and local not in specialists_store.ids()
        await settle_accept(p, made, {"engine": other, "model": "default", "effort": None})
        cur = specialists_store.get(local)["current"]
        assert (cur["engine"], cur["model"]) == (other, "default")


@pytest.mark.anyio
async def test_an_update_keeps_the_receivers_choice_and_holds_when_it_no_longer_runs(
    lib, tmp_path, monkeypatch, startable
):
    async with paired(tmp_path, monkeypatch) as p:
        other = _other()
        sid, made, local = await shared_specialist(p, monkeypatch)
        await settle_accept(p, made, {"engine": other, "model": "default", "effort": None})
        p.b.store.set_library_apply_mode(p.a.peer_id, made.grant_id, "auto")
        # The owner changes the job AND a pinned skill: the update auto-applies (the mirrored
        # specialist is in this closure, so its own pin holds nothing) and keeps the choice.
        hand_edit_skill("brief", "# brief\n\nShip it with notes.\n")
        resave(sid, summary="Ships the release, with notes.")
        library.forget_builds()
        await catch_up(p)
        assert staged(p, made) is None
        cur = specialists_store.get(local)["current"]
        assert (cur["summary"], cur["engine"], cur["model"], cur["version"]) == (
            "Ships the release, with notes.",
            other,
            "default",
            2,
        )
        brief = mid(p, "brief")
        assert cur["skills"][0] == {"id": brief, "revision": skill_library.get(brief)["revision"]}
        # The receiver's choice no longer runs here: the next update waits for a new one.
        startable(AGENT)
        resave(sid, summary="Third.")
        library.forget_builds()
        await catch_up(p)
        assert staged(p, made) is not None and versions(local) == 2
        got = view(p, made)
        assert got["kept"] == {"engine": other, "model": "default", "effort": None}
        assert got["settled"] is None and f"runs on {other}" in got["settle_reason"]
        await settle_accept(p, made, {"engine": AGENT, "model": MODEL, "effort": None})
        assert specialists_store.get(local)["current"]["engine"] == AGENT


# ── one closure, one transaction ──────────────────────────────────────


@pytest.mark.anyio
async def test_a_failure_between_the_skill_write_and_the_specialist_write_rolls_back(
    lib, tmp_path, monkeypatch, startable
):
    async with paired(tmp_path, monkeypatch) as p:
        sid, made, local = await shared_specialist(p, monkeypatch, pins=("brief",))
        await accept(p, made)
        brief = mid(p, "brief")
        old = skill_library.get(brief)["revision"]
        before = specialists_store.current_digest(local)
        hand_edit_skill("brief", "# brief\n\nNew guidance.\n")
        resave(sid)
        library.forget_builds()
        await catch_up(p)

        def fail_after_the_skill(kind, local_id):
            if kind == "skill":
                raise RuntimeError("the disk went away")

        library_sync._after_write = fail_after_the_skill
        with pytest.raises(RuntimeError):
            await accept(p, made)
        assert skill_library.get(brief)["revision"] == old  # restored
        assert versions(local) == 1 and specialists_store.current_digest(local) == before
        skill_bundles.prove_pins(specialists_store.get(local)["current"]["skills"])

        # A failure AFTER the specialist's write: the restore is a new version holding the
        # snapshot (versions are immutable), so the body is the previous one again.
        def fail_after_the_specialist(kind, local_id):
            if kind == "specialist":
                raise RuntimeError("the disk went away")

        library_sync._after_write = fail_after_the_specialist
        with pytest.raises(RuntimeError):
            await accept(p, made)
        library_sync._after_write = None
        assert specialists_store.current_digest(local) == before and versions(local) == 3
        assert skill_library.get(brief)["revision"] == old
        assert p.b.store.open_library_applies() == [] and staged(p, made) is not None
        await accept(p, made)
        new = skill_library.get(brief)["revision"]
        assert (
            new != old and specialists_store.get(local)["current"]["skills"][0]["revision"] == new
        )


@pytest.mark.anyio
@pytest.mark.parametrize("how", ["a failed commit", "a crash and a restart"])
async def test_an_update_that_fills_the_last_version_slot_is_still_undone(
    lib, tmp_path, monkeypatch, startable, how
):
    """Review 9543: the rollback of a specialist write is a NEW version. An update that took
    the last slot must still be undone (the previous closure back, the reader marker down),
    and the cap still refuses the next write, so the mirror never holds more than cap + 1."""
    async with paired(tmp_path, monkeypatch) as p:
        sid, made, local = await shared_specialist(p, monkeypatch, pins=("brief",))
        await accept(p, made)
        assert versions(local) == 1
        monkeypatch.setattr(specialists_store, "VERSIONS_MAX", 2)  # the update takes slot 2
        brief = mid(p, "brief")
        old = skill_library.get(brief)["revision"]
        before = specialists_store.current_digest(local)
        hand_edit_skill("brief", "# brief\n\nNew guidance.\n")
        resave(sid)
        library.forget_builds()
        await catch_up(p)

        def fail(kind, local_id):
            if kind == "specialist":
                raise Crash() if how == "a crash and a restart" else RuntimeError("commit failed")

        library_sync._after_write = fail
        try:
            if how == "a failed commit":
                with pytest.raises(RuntimeError):
                    await accept(p, made)
            else:
                with pytest.raises(Crash):
                    await asyncio.to_thread(
                        library_sync._apply_blocking,
                        p.b.store,
                        p.a.peer_id,
                        made.grant_id,
                        staged(p, made).digest,
                        reviewed=True,
                    )
                assert versions(local) == 2 and library_gate.marked()  # as a crash leaves it
                assert await asyncio.to_thread(library_sync.recover, p.b.store)
        finally:
            library_sync._after_write = None
        assert specialists_store.current_digest(local) == before and versions(local) == 3
        assert skill_library.get(brief)["revision"] == old
        assert p.b.store.open_library_applies() == [] and not library_gate.marked()
        assert staged(p, made) is not None
        # The cap still holds for every write after the restore: refused, rolled back, readable.
        with pytest.raises(library_sync.SyncError) as err:
            await accept(p, made)
        assert "at most 2 versions" in err.value.detail
        assert versions(local) == 3 and specialists_store.current_digest(local) == before
        assert skill_library.get(brief)["revision"] == old
        assert p.b.store.open_library_applies() == [] and not library_gate.marked()


@pytest.mark.anyio
async def test_a_crash_after_a_first_sync_creates_the_specialist_removes_every_created_mirror(
    lib, tmp_path, monkeypatch, startable
):
    async with paired(tmp_path, monkeypatch) as p:
        sid, made, local = await shared_specialist(p, monkeypatch, pins=("brief",))

        def crash(kind, local_id):
            if kind == "specialist":
                raise Crash()

        library_sync._after_write = crash
        with pytest.raises(Crash):
            await asyncio.to_thread(
                library_sync._apply_blocking,
                p.b.store,
                p.a.peer_id,
                made.grant_id,
                staged(p, made).digest,
                reviewed=True,
            )
        library_sync._after_write = None
        assert local in specialists_store.ids()  # half applied, as a crash leaves it
        assert await asyncio.to_thread(library_sync.recover, p.b.store)
        assert local not in specialists_store.ids() and mid(p, "brief") not in skill_ids()
        assert p.b.store.open_library_applies() == []


@pytest.mark.anyio
async def test_a_refused_specialist_fails_the_apply_with_its_reason_and_writes_nothing(
    lib, tmp_path, monkeypatch, startable
):
    async with paired(tmp_path, monkeypatch) as p:
        sid, made, local = await shared_specialist(p, monkeypatch, pins=("brief",))

        def refuse(*_a, **_kw):
            raise specialists_store.StoreError("no room for it", status=409)

        monkeypatch.setattr(specialists_store, "_create_tx", refuse)
        with pytest.raises(library_sync.SyncError) as err:
            await accept(p, made)
        assert err.value.code == "refused" and "no room for it" in err.value.detail
        assert local not in specialists_store.ids() and mid(p, "brief") not in skill_ids()
        assert staged(p, made) is not None  # kept for a retry once there is room


# ── mirrors are changed by their owner only ───────────────────────────


@pytest.mark.anyio
async def test_a_synced_mirror_is_not_edited_or_archived_here_and_no_local_id_takes_the_shape(
    lib, tmp_path, monkeypatch, startable
):
    async with paired(tmp_path, monkeypatch) as p:
        sid, made, local = await shared_specialist(p, monkeypatch, pins=("brief",))
        await accept(p, made)
        spec = specialists_store.get(local)
        body = specialists_store._body_of(spec["current"])
        for write in (
            lambda: specialists_store.update(
                local, {**body, "summary": "mine"}, expect_revision=spec["revision"]
            ),
            lambda: specialists_store.set_archived(local, True, expect_revision=spec["revision"]),
        ):
            with pytest.raises(specialists_store.StoreError) as err:
                write()
            assert err.value.status == 409 and "in sync" in str(err.value)
        with pytest.raises(specialists_store.StoreError):
            specialists_store.create(body, sid="peer-abcdefgh-mine")
        with pytest.raises(specialists_store.Conflict):
            specialists_store.write_mirror(sid, None, body)  # not the reserved shape
        for title in ("Peer ABCDEFGH review", "peer abcdefgh", "peer abcdefgh"):
            made_id = specialists_store.create({**body, "title": title})["id"]
            assert not library_ids.is_mirror_shape(made_id)


@pytest.mark.anyio
async def test_an_owners_specialist_edit_moves_its_change_mark(
    lib, tmp_path, monkeypatch, startable
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        p.pause_owner_rounds(monkeypatch)
        skill("brief")
        sid = owner_specialist()
        await share(p, "specialist", sid)
        marks = [
            library.closure_mark("specialist", sid, library._revisions()),
            library._marks(p.a.store)[p.b.peer_id],
        ]
        assert marks[0] != "absent"
        resave(sid, summary="Changed.")
        moved = [
            library.closure_mark("specialist", sid, library._revisions()),
            library._marks(p.a.store)[p.b.peer_id],
        ]
        assert moved[0] != marks[0] and moved[1] != marks[1]
        spec = specialists_store.get(sid)
        specialists_store.set_archived(sid, True, expect_revision=spec["revision"])
        assert library.closure_mark("specialist", sid, library._revisions()) != moved[0]


@pytest.mark.anyio
async def test_an_edit_grant_of_a_specialist_is_refused(lib, tmp_path, monkeypatch, startable):
    async with paired(tmp_path, monkeypatch) as p:
        skill("brief")
        sid = owner_specialist()
        with pytest.raises(library.LibraryError) as err:
            await share(p, "specialist", sid, level="edit")
        assert err.value.code == "invalid" and "only skills and playbooks" in err.value.detail
        assert p.a.store.list_library_grants() == []
        # A receiver never takes one either.
        entry = {"grant_id": "g" * 22, "revision": 1, "kind": "specialist", "level": "edit"}
        assert library_sync._entry({**entry, "unavailable": True}) is None


@pytest.mark.anyio
@pytest.mark.parametrize("how", ["revoke", "unpair"])
async def test_a_revoke_or_unpairing_leaves_a_detached_usable_specialist(
    lib, tmp_path, monkeypatch, startable, how
):
    async with paired(tmp_path, monkeypatch) as p:
        sid, made, local = await shared_specialist(p, monkeypatch, pins=("brief",))
        await accept(p, made)
        if how == "revoke":
            await asyncio.to_thread(library.revoke_grant, p.a.store, made.grant_id)
            await catch_up(p)
        else:
            await asyncio.to_thread(p.b.store.revoke, p.a.peer_id)
        assert mirror(p, made).state == "detached"
        assert not p.b.store.is_synced_mirror("specialist", local)
        spec = specialists_store.get(local)
        skill_bundles.prove_pins(spec["current"]["skills"])  # still runs with its skills
        body = specialists_store._body_of(spec["current"])
        edited = specialists_store.update(
            local, {**body, "summary": "Mine now."}, expect_revision=spec["revision"]
        )
        assert edited["current"]["summary"] == "Mine now."


def test_an_accepts_settle_is_engine_model_and_effort():
    assert routes._settle(None) is None
    ok = {"engine": AGENT, "model": MODEL, "effort": None}
    assert routes._settle(ok) == ok
    for bad in (
        {"engine": AGENT},
        {**ok, "model": ""},
        {**ok, "x": 1},
        "claude",
        {**ok, "effort": 3},
    ):
        with pytest.raises(FederationError):
            routes._settle(bad)
