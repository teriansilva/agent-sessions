# ruff: noqa: F811 — imported isolated pytest fixtures
"""Library skills for a session without a specialist (#2849): the choice recorded before the spawn,
one bundle per agent process at the Library's current revision, through the terminal, dispatch and
API seams, and removed only when the session is proven to run nothing.
"""

from __future__ import annotations

import json
import re
import time
import uuid
from pathlib import Path

import pytest

from agent_sessions import ask_store, native_state, session_skills
from agent_sessions import specialist_capacity as cap
from agent_sessions import structured_runtime as runtime
from agent_sessions.playbooks.schema import SKILL_REF_RE
from test_native_runtime import ENGINES, host, ident, project, settle  # noqa: F401 — fixtures

ENGINE = ENGINES["codex"]


@pytest.fixture
def anyio_backend():
    return "asyncio"


def _text(sid: str, body: str) -> dict:
    return {"SKILL.md": f"---\nname: {sid}\ndescription: x\n---\n{body}"}


def _skill(sid: str = "tdd", body: str = "body") -> str:
    from agent_sessions.gallery import library

    library.create_skill(sid, _text(sid, body))
    return sid


def _gone(sid: str) -> None:
    """The skill left the Library (as a delete by hand would)."""
    import shutil

    from agent_sessions.gallery import skills as lib_skills

    shutil.rmtree(lib_skills.storage.skills_root() / sid)


def _key() -> str:
    return f"claude:{uuid.uuid4()}"


def _doc() -> dict:
    return json.loads(session_skills.path().read_text())


# ---- the request ---------------------------------------------------------------------------------


def test_the_stores_own_constants_match():
    assert ask_store.CARD_SKILLS_MAX == session_skills.MAX
    probes = ["a", "a" * 64, "a" * 65, "tdd-2", "-x", "A", "a_b", "", "a\n"]
    assert [bool(ask_store._SKILL_ID_RE.match(s)) for s in probes] == [
        bool(SKILL_REF_RE.fullmatch(s)) for s in probes
    ]


def test_a_request_names_up_to_eight_distinct_skill_ids_or_none():
    assert session_skills.parse(None) is None and session_skills.parse([]) is None
    assert session_skills.parse_query(None) is None and session_skills.parse_query("") is None
    assert session_skills.parse_query("tdd,review") == ["tdd", "review"]
    for bad in ["tdd", ["../x"], [1], ["a", "a"], [f"s{i}" for i in range(9)], {"a": 1}]:
        with pytest.raises(session_skills.Refused):
            session_skills.parse(bad)


# ---- the bundle ----------------------------------------------------------------------------------


def test_a_new_session_records_its_choice_and_reads_only_its_skills():
    _skill("tdd")
    _skill("other")
    key, alias = _key(), _key()
    bundle = Path(session_skills.for_new(key, ["tdd"], keys=[alias]))
    assert bundle.name.startswith(session_skills.PREFIX)
    assert sorted(p.name for p in bundle.iterdir() if p.is_dir()) == ["tdd"]
    assert session_skills.recorded([alias]) == ["tdd"] == session_skills.recorded([key])


def test_a_skill_the_library_lacks_refuses_a_new_session_and_records_nothing():
    with pytest.raises(session_skills.Refused, match="not in your skills library: nope"):
        session_skills.for_new(_key(), ["nope"])
    assert not session_skills.path().exists()


def test_a_busy_library_refuses_as_try_again(monkeypatch):
    from agent_sessions import specialists

    def busy():
        raise OSError("busy")

    monkeypatch.setattr(specialists, "library_revisions", busy)
    with pytest.raises(session_skills.Refused) as e:
        session_skills.for_new(_key(), ["tdd"])
    assert e.value.transient


def test_a_reopen_takes_the_librarys_newer_text_and_replaces_the_earlier_bundle():
    from agent_sessions.gallery import library

    _skill("tdd", "first")
    key = _key()
    first = Path(session_skills.for_new(key, ["tdd"]))
    _gone("tdd")
    library.create_skill("tdd", _text("tdd", "second"))
    again = Path(session_skills.for_relaunch([key], launch_key=key))
    assert "second" in (again / "tdd" / "SKILL.md").read_text()
    assert again != first and not first.exists()
    assert list(_doc()["bundles"]) == [again.name]


def test_a_reopen_leaves_out_a_skill_that_left_the_library_and_is_never_locked_out():
    _skill("tdd")
    _skill("review")
    key = _key()
    session_skills.for_new(key, ["tdd", "review"])
    _gone("tdd")
    bundle = Path(session_skills.for_relaunch([key], launch_key=key))
    assert not (bundle / "tdd").exists() and (bundle / "review" / "SKILL.md").is_file()
    _gone("review")
    assert session_skills.for_relaunch([key], launch_key=key) is None
    # The choice stays: a skill that comes back is offered again.
    assert session_skills.recorded([key]) == ["tdd", "review"]
    assert session_skills.for_relaunch([_key()], launch_key=key) is None


def test_an_unreadable_record_refuses_a_new_choice_but_no_reopen():
    _skill("tdd")
    session_skills.path().parent.mkdir(parents=True, exist_ok=True)
    session_skills.path().write_text("{not json")
    with pytest.raises(session_skills.Refused):
        session_skills.for_new(_key(), ["tdd"])
    assert session_skills.for_relaunch([_key()], launch_key=_key()) is None
    assert session_skills.path().read_text() == "{not json"


@pytest.mark.anyio
async def test_the_sweep_removes_a_bundle_only_when_its_session_is_proven_over(monkeypatch):
    _skill("tdd")
    keys = {v: _key() for v in (cap.DEAD, cap.LIVE, cap.UNKNOWN)}
    bundles = {v: Path(session_skills.for_new(k, ["tdd"])) for v, k in keys.items()}
    verdicts = {k: v for v, k in keys.items()}

    async def liveness(key):
        return verdicts[key], ""

    monkeypatch.setattr(cap, "liveness", liveness)
    assert await session_skills.sweep(time.time()) == 0  # within the starting grace
    assert await session_skills.sweep(time.time() + 86_400) == 1
    assert {v: b.exists() for v, b in bundles.items()} == {
        cap.DEAD: False,
        cap.LIVE: True,
        cap.UNKNOWN: True,
    }
    # The specialists' own sweep never touches one.
    cap._sweep_bundles(time.time() + 86_400)
    assert bundles[cap.LIVE].exists()


# ---- the API seam --------------------------------------------------------------------------------


def _config(worker: str) -> dict:
    return json.loads((native_state.root() / "workers" / worker / "config.json").read_text())


async def _create(folder, **kw) -> dict:
    return await runtime.create_session(ENGINE, str(folder), operation_id=ident(), **kw)


@pytest.mark.anyio
async def test_every_generation_of_an_api_session_carries_its_skills(host, project):
    _skill("tdd")
    key = (await _create(project, skills=["tdd"]))["session_key"]
    turn = ident()
    await runtime.submit_turn(key, operation_id=turn, text="one")
    snap, _ = await settle(key, turn)
    assert snap["skills"] == ["tdd"]
    first = Path(_config(snap["native"]["worker"])["skills_bundle"])
    assert (first / "tdd" / "SKILL.md").is_file()
    await runtime.stop(key)
    turn = ident()
    await runtime.submit_turn(key, operation_id=turn, text="two")
    snap, _ = await settle(key, turn)
    second = Path(_config(snap["native"]["worker"])["skills_bundle"])
    assert second != first and second.exists() and not first.exists()
    await runtime.stop(key)


@pytest.mark.anyio
async def test_a_plain_api_session_has_no_bundle_and_no_skills_field(host, project):
    snap = await _create(project)
    assert "skills" not in snap
    assert _config(snap["native"]["worker"]).get("skills_bundle") is None
    assert not session_skills.path().exists()


@pytest.mark.anyio
async def test_an_api_create_refuses_a_missing_skill_or_skills_beside_a_specialist(host, project):
    from agent_sessions import specialists_store

    with pytest.raises(runtime.StructuredError) as e:
        await _create(project, skills=["nope"])
    assert e.value.status == 422 and "nope" in e.value.detail
    _skill("tdd")
    spec = specialists_store.create(
        {
            "title": "Implementer",
            "summary": "",
            "skills": [],
            "engine": ENGINE,
            "model": "default",
            "effort": None,
            "capacity": 1,
        }
    )
    with pytest.raises(runtime.StructuredError) as e:
        await _create(project, skills=["tdd"], specialist=(spec["id"], 1))
    assert e.value.detail == session_skills.WITH_SPECIALIST
    assert specialists_store.active() == []


# ---- the tool's frame ----------------------------------------------------------------------------


def test_the_skills_tool_speaks_of_the_session_not_of_a_specialist():
    from agent_sessions import skills_mcp

    said = " ".join(
        [skills_mcp.FRAME, skills_mcp.INSTRUCTIONS, *(t["description"] for t in skills_mcp.TOOLS)]
    )
    assert not re.search(r"specialist", said)
