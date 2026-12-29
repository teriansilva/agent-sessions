"""Library sharing at its limit (#2128 P2, the scale measurement): what the owner does when
nothing changed must not grow with re-exporting and re-scanning every grant.

* the change detection that decides when to hint a peer reads store revisions only
  (``library.closure_mark``); a role skill a shared playbook uses still moves it;
* ``library.list`` lists an unchanged closure, scanned against an unchanged inventory, without
  exporting or scanning it again; a secret stored since then makes it build and scan again (and
  refuse).

The numbers themselves are ``scripts/bench-library-sharing``'s.
"""

# ruff: noqa: F811 — fixtures imported from the other federation test modules
from __future__ import annotations

import asyncio

import pytest

from agent_sessions import variables
from agent_sessions.federation import library
from test_federation_library import (  # noqa: F401
    ROLE_SKILLS,
    hand_edit_skill,
    lib,
    quiet,
    seed_playbook,
    share,
    skill,
)
from test_federation_sharing import paired


@pytest.fixture
def anyio_backend():
    return "asyncio"


def test_a_closure_mark_moves_with_the_playbook_or_a_role_skill_and_nothing_else(lib):
    seed_playbook("brief-kit")
    skill("unrelated")
    first = library.closure_mark("playbook", "brief-kit", library._revisions())
    assert first == library.closure_mark("playbook", "brief-kit", library._revisions())
    hand_edit_skill("unrelated", "# unrelated\n\nchanged\n")
    assert first == library.closure_mark("playbook", "brief-kit", library._revisions())
    hand_edit_skill(ROLE_SKILLS[0], "# changed\n\na role skill moved\n")
    moved = library.closure_mark("playbook", "brief-kit", library._revisions())
    assert moved != first
    assert library.closure_mark("playbook", "missing", library._revisions()) == "absent"


def test_change_detection_exports_and_scans_nothing(lib, monkeypatch):
    seed_playbook("brief-kit")

    def no_build(*a, **k):
        raise AssertionError("the change detection must not build a bundle")

    class St:
        def list_library_grants(self):
            from agent_sessions.federation import store

            return [
                store.LibraryGrant(
                    grant_id="g" * 22,
                    item_kind="playbook",
                    item_id="brief-kit",
                    principal="peer:" + "a" * 32,
                    level="use",
                    apply_mode="review",
                    expires_at=None,
                    revision=1,
                    state="live",
                    created_at=0.0,
                    ended_at=None,
                    end_reason=None,
                )
            ]

    monkeypatch.setattr(library, "build", no_build)
    first = library._marks(St())
    assert set(first) == {"a" * 32}
    assert library._marks(St()) == first
    hand_edit_skill(ROLE_SKILLS[1], "# moved\n")
    assert library._marks(St()) != first


@pytest.mark.anyio
async def test_an_unchanged_list_is_served_without_a_build_and_a_new_secret_scans_again(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        p.pause_owner_rounds(monkeypatch)
        seed_playbook("brief-kit")
        skill("later", "# later\n\nthe word is orangeumbrellaharbor here\n")
        await share(p, "playbook", "brief-kit")
        await share(p, "skill", "later")
        first = await p.call("library.list", {})
        assert all("content" in g for g in first["grants"])

        builds = []
        real = library.build

        def counted(kind, item_id, secrets=None):
            builds.append((kind, item_id))
            return real(kind, item_id, secrets)

        monkeypatch.setattr(library, "build", counted)
        again = await p.call("library.list", {})
        assert builds == []
        assert again["grants"] == first["grants"]

        # The owner changes a role skill: that closure is built (and scanned) again.
        hand_edit_skill(ROLE_SKILLS[0], "# changed\n\nnew text\n")
        moved = await p.call("library.list", {})
        assert builds == [("playbook", "brief-kit")]
        assert {g["grant_id"]: g["content"] for g in moved["grants"]} != {
            g["grant_id"]: g["content"] for g in first["grants"]
        }

        # A secret stored since: every entry is scanned again, and the skill holding it refused.
        builds.clear()
        await asyncio.to_thread(
            variables.create,
            {
                "name": "harbor_word",
                "kind": "secret",
                "definition": {"label": "Word"},
                "value": "orangeumbrellaharbor",
            },
        )
        page = await p.call("library.list", {})
        assert sorted(builds) == [("playbook", "brief-kit"), ("skill", "later")]
        later = next(g for g in page["grants"] if g["kind"] == "skill")
        assert later.get("unavailable") is True and "title" not in later


def test_one_playbook_is_read_alone_for_at_and_export(lib, monkeypatch):
    """`sharebundle.kinds.at` / `export` of ONE playbook read that playbook, not every one in
    every source: at 200 shares a peer's catch-up asks them once per item."""
    from agent_sessions.playbooks import store as playbook_store
    from agent_sessions.sharebundle import kinds as bundle_kinds

    rev = seed_playbook("brief-kit")

    def everything(*a, **k):
        raise AssertionError("a single-playbook read listed every playbook")

    monkeypatch.setattr(playbook_store, "_all_entries", everything)
    assert bundle_kinds.at("playbook", "brief-kit") == rev
    assert bundle_kinds.at("playbook", "missing-kit") is None
    got = bundle_kinds.export("playbook", "brief-kit")
    assert got["revision"] == rev and got["depends_on"] == [f"skill:{s}" for s in ROLE_SKILLS]
    with pytest.raises(bundle_kinds.ItemRefused):
        bundle_kinds.export("playbook", "missing-kit")


def test_the_store_revisions_are_listed_again_only_when_a_file_moved(lib, monkeypatch):
    from agent_sessions.sharebundle import kinds as bundle_kinds

    seed_playbook("brief-kit")
    library.forget_builds()
    calls = []
    real = bundle_kinds.ids
    monkeypatch.setattr(bundle_kinds, "ids", lambda kind: calls.append(kind) or real(kind))
    # A specialist's revision is read from its own store (`_specialist_revisions`).
    listed = len([k for k in library.KINDS if k != "specialist"])
    first = library._revisions()
    assert library._revisions() == first and len(calls) == listed
    hand_edit_skill(ROLE_SKILLS[0], "# moved\n")
    assert library._revisions() != first and len(calls) == 2 * listed


@pytest.mark.anyio
async def test_an_equal_size_edit_that_restores_its_mtime_still_moves_the_hint_and_the_list(
    lib, tmp_path, monkeypatch
):
    """A timestamp-preserving write (an in-place edit of the same length whose old ``mtime`` is
    put back, as a restore or a sync tool does) must still be seen: by the announcement's marks
    and by ``library.list``, for a role skill a shared playbook uses. The change time is what
    moves; nobody can set it back."""
    import os

    from agent_sessions.gallery import storage as gallery_storage

    async with paired(tmp_path, monkeypatch) as p:
        await quiet(p, monkeypatch)
        p.pause_owner_rounds(monkeypatch)
        seed_playbook("brief-kit")
        await share(p, "playbook", "brief-kit")
        path = gallery_storage.skills_root() / ROLE_SKILLS[0] / "SKILL.md"
        path.write_text("# role\n\nthe word is Alpha\n")
        library.forget_builds()
        first_list = await p.call("library.list", {})
        first_marks = library._marks(p.a.store)
        before = os.stat(path)

        path.write_text("# role\n\nthe word is Bravo\n")  # the same length, in place
        os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
        after = os.stat(path)
        assert (after.st_size, after.st_mtime_ns) == (before.st_size, before.st_mtime_ns)

        assert library._marks(p.a.store) != first_marks
        moved = await p.call("library.list", {})
        assert [g["content"] for g in moved["grants"]] != [
            g["content"] for g in first_list["grants"]
        ]
