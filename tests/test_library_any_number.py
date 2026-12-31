"""The Library holds any number of skills, specialists, mission plans and playbooks (#3008).

The old counts were 128 skills, 100 specialists with 12 skills each, 200 plans and 100 playbooks per
source. What they stood in for is the cost of reading a whole library, so the lists are held to that
here instead: an unchanged item is checked once, and a list never carries what only the item's own
page needs."""

from __future__ import annotations

import shutil

import pytest

import test_playbook_store as playbook_files
from agent_sessions import (
    engines,
    mission_plan_library,
    parsed_file,
    specialists,
    specialists_store,
)
from agent_sessions.gallery import contract, files, skills, storage
from agent_sessions.playbooks import loader
from agent_sessions.playbooks import store as playbooks
from test_mission_plan_library import (  # noqa: F401 (fixtures)
    deployed,
    setup,
    valid,
)

BODY = "---\nname: Release notes\ndescription: Writes them.\n---\n" + "Step by step. " * 200


@pytest.fixture
def many_skills(tmp_home):
    skills.save("s0", {"SKILL.md": BODY, "ref/notes.md": "x" * 4000})
    root = storage.skills_root()
    for i in range(1, 140):
        shutil.copytree(root / "s0", root / f"s{i}")
    return root


def test_skills_past_the_old_count_are_listed_and_saved(many_skills):
    saved = skills.save("one-more", {"SKILL.md": BODY})
    rows = {s["id"]: s for s in skills.listing()["skills"]}
    assert len(rows) == 141 and not any("error" in s for s in rows.values())
    assert rows["one-more"]["revision"] == saved["revision"]
    assert len(specialists.library_revisions()) == 141


def test_a_skill_row_has_the_sizes_and_the_front_matter_only(many_skills):
    row = skills.listing()["skills"][0]
    assert row["files"] == {"SKILL.md": "---\nname: Release notes\ndescription: Writes them.\n---"}
    assert row["sizes"] == {"SKILL.md": len(BODY), "ref/notes.md": 4000}
    assert skills.get("s0")["files"] == {"SKILL.md": BODY, "ref/notes.md": "x" * 4000}


@pytest.mark.parametrize(
    ("text", "head"),
    [
        ("# No front matter\n", ""),
        ("---\nname: x\n", "---\nname: x\n"),
        ("---\n" + "n" * 20_000, "---\n" + "n" * (skills.HEAD_MAX - 4)),
    ],
)
def test_the_head_of_an_odd_skill_file(text, head):
    assert skills._head(text.encode()) == head


def test_an_unchanged_skill_is_checked_once_and_a_changed_one_again(many_skills, monkeypatch):
    skills.listing()
    checked = []
    real = files.tree
    monkeypatch.setattr(files, "tree", lambda f: checked.append(1) or real(f))
    skills.listing()
    assert checked == []
    (many_skills / "s7" / "SKILL.md").write_text("bad \x07 text")
    row = next(s for s in skills.listing()["skills"] if s["id"] == "s7")
    assert checked == [1] and "error" in row and "revision" not in row
    with pytest.raises(contract.GalleryError):
        skills.get("s7")


def test_an_empty_folder_in_a_checked_skill_is_still_refused(many_skills):
    skills.listing()
    (many_skills / "s7" / "empty").mkdir()
    row = next(s for s in skills.listing()["skills"] if s["id"] == "s7")
    assert "Empty skill directories" in row["error"]


def test_the_evidence_place_is_looked_up_once_per_list_and_again_outside(many_skills, monkeypatch):
    calls = []
    real = storage._root
    monkeypatch.setattr(storage, "_root", lambda: calls.append(1) or real())
    skills.listing()
    assert calls == [1]
    storage.root()
    storage.root()
    assert len(calls) == 3


def test_specialists_past_the_old_counts(many_skills, monkeypatch):
    monkeypatch.setattr(engines.registry, "can_start", lambda prov: prov is not None)
    pins = [{"id": k, "revision": v} for k, v in specialists.library_revisions().items()]
    draft = specialists.check_draft(
        {
            "title": "All of them",
            "summary": "Carries every skill.",
            "skills": pins,
            "engine": "claude",
            "model": "claude-opus-5",
            "effort": None,
            "capacity": 2,
        }
    )
    for _ in range(101):
        last = specialists_store.create(draft)
    assert len(specialists_store.list_all()) == 101
    assert len(specialists_store.get(last["id"])["current"]["skills"]) == 140


def test_mission_plans_past_the_old_count(valid):  # noqa: F811
    for i in range(201):
        mission_plan_library.create(
            {**valid, "title": f"Plan {i}"}, origin={"kind": "file", "bundle": "a"}
        )
    assert len(mission_plan_library.list_all()) == 201


def test_one_plan_is_the_callers_own_copy(valid):  # noqa: F811
    made = mission_plan_library.create(valid, origin={"kind": "file", "bundle": "a"})
    mission_plan_library.get(made["id"])["document"]["title"] = "changed by a caller"
    assert mission_plan_library.get(made["id"])["document"]["title"] == valid["title"]


def _playbooks(n: int):
    playbooks.create_playbook(playbook_files._files(new_id="b0"))
    root = playbook_files._root()
    for i in range(1, n):
        shutil.copytree(root / "b0", root / f"b{i}")
        manifest = root / f"b{i}" / "playbook.toml"
        manifest.write_text(manifest.read_text().replace('id = "b0"', f'id = "b{i}"', 1))
    return root


def test_playbooks_past_the_old_count_and_one_read_alone(tmp_home, monkeypatch):
    root = _playbooks(105)
    cards = [c for c in playbooks.list_playbooks()["playbooks"] if c["source"] == "local"]
    assert len(cards) == 105 and all(c["ok"] for c in cards)

    read = []
    real = playbooks._entry_at
    monkeypatch.setattr(
        playbooks, "_entry_at", lambda fd, name, source: read.append(name) or real(fd, name, source)
    )
    assert playbooks.get_playbook("b104")["id"] == "b104"
    assert read == ["b104"]
    with pytest.raises(playbooks.NotFound):
        playbooks.get_playbook("nobody")

    checked = []
    validate = loader.validate_named
    monkeypatch.setattr(
        loader, "validate_named", lambda tree, name: checked.append(name) or validate(tree, name)
    )
    playbooks.list_playbooks()
    assert checked == []
    (root / "b3" / "playbook.toml").write_text("not toml [")
    bad = next(c for c in playbooks.list_playbooks()["playbooks"] if c["id"] == "b3")
    assert checked == ["b3"] and bad["ok"] is False


def test_a_playbook_an_operation_takes_is_its_own_copy(tmp_home):
    _playbooks(1)
    for _ in range(2):
        with playbooks.root_lock(exclusive=False) as fd:
            taken = playbooks._find(playbooks._all_entries(fd), "b0")
            alone = playbooks.entry_for(fd, "b0")
        for entry in (taken, alone):
            assert entry.pb["identity"]["id"] == "b0"
            entry.pb["identity"]["id"] = "changed"


def test_what_is_kept_is_bounded(monkeypatch):
    monkeypatch.setattr(parsed_file, "_RESULTS_MAX", 3)
    for i in range(10):
        assert parsed_file.once("bounded", str(i), lambda i=i: [i]) == [i]
    assert list(parsed_file._results["bounded"]) == ["7", "8", "9"]
