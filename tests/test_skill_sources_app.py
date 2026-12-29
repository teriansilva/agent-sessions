# ruff: noqa: F811 — imported isolated pytest fixtures
"""Outside skill libraries through the real app (#2849): the page's routes, and HQ's tool with its
import. The two public hosts are `skill_hub`'s stand-in."""

from __future__ import annotations

import json

import httpx
import pytest
from fastapi.testclient import TestClient

import skill_hub
from agent_sessions import ask_orchestrator, hq_taint, skill_sources, template_secrets
from agent_sessions.gallery import storage
from agent_sessions.main import create_app
from test_ask_operations import _confirm, _settled, live  # noqa: F401
from test_ask_orchestrator import ai, answer, call, calls  # noqa: F401

ROOT = "/api/library/skill-sources"
ONE = f"{ROOT}/hermes-agent"
PDF = "skills/productivity/pdf-forms"
FORM = "optional-skills/finance/with-a-form"


@pytest.fixture
def hub(tmp_home, monkeypatch):
    return skill_hub.install(monkeypatch)


@pytest.fixture
def web(hub, auth_cfg):
    with TestClient(create_app(auth_cfg), base_url="https://testserver") as c:
        r = c.post(
            "/login",
            data={"username": "marcus", "password": "hunter2"},
            headers={"Origin": auth_cfg.origin},
            follow_redirects=False,
        )
        assert r.status_code == 303
        c.write = {"Origin": auth_cfg.origin, "X-CSRF-Token": c.get("/api/config").json()["csrf"]}
        yield c


# ---- the page's routes ---------------------------------------------------------------------------


def test_every_route_needs_a_login_and_every_write_the_token(hub, auth_cfg):
    with TestClient(create_app(auth_cfg), base_url="https://testserver") as c:
        for path in (ROOT, ONE, f"{ONE}/skill?path={PDF}"):
            assert c.get(path).status_code == 401
        for path in (f"{ONE}/refresh", f"{ONE}/import"):
            assert c.post(path, json={}).status_code in (401, 403)
    assert hub.asked == []


def test_a_signed_in_write_without_the_token_asks_nobody(web, hub):
    assert web.post(f"{ONE}/refresh").status_code == 403
    assert web.post(f"{ONE}/import", json={}).status_code == 403
    assert hub.asked == []


def test_browse_read_and_import_a_local_copy(web, hub):
    assert web.get(ROOT).json() == {
        "sources": [
            {
                "id": "hermes-agent",
                "name": "Hermes Agent",
                "url": "https://github.com/NousResearch/hermes-agent",
                "command": "hermes",
            }
        ]
    }
    first = web.get(ONE)
    assert first.json()["listing"] is None and hub.asked == []  # a GET never asks the outside
    assert first.headers["cache-control"] == "no-store"

    listing = web.post(f"{ONE}/refresh", headers=web.write).json()["listing"]
    assert len(listing["skills"]) == 3 and listing["commit"] == hub.commit
    assert web.get(ONE).json()["listing"] == listing

    skill = web.get(f"{ONE}/skill", params={"path": PDF}).json()
    assert {c["path"]: c["flag"] for c in skill["contents"]} == {
        "SKILL.md": "",
        "run": "script",
        "scripts/fill.py": "script",
    }
    assert skill["contents"][0]["text"] == skill_hub.PDF
    assert skill["refused"] == [] and skill["commit"] == hub.commit

    body = {"path": PDF, "digest": skill["digest"], "new_id": "pdf-forms"}
    saved = web.post(f"{ONE}/import", json=body, headers=web.write)
    assert saved.status_code == 201, saved.text
    mine = web.get("/api/library/skills/pdf-forms").json()
    assert mine["files"]["SKILL.md"] == skill_hub.PDF
    assert mine["editable"] is True and mine["gallery_origin"] is None
    assert mine["repo_origin"] == {
        "url": "https://github.com/NousResearch/hermes-agent",
        "commit": hub.commit,
        "path": PDF,
        "unverified": True,
    }
    again = web.post(f"{ONE}/import", json=body, headers=web.write)
    assert again.status_code == 409 and "already exists" in again.json()["detail"]


def test_an_import_the_disk_did_not_confirm_says_so(web, hub, monkeypatch):
    from agent_sessions.playbooks import store

    why = "Directory flush could not be confirmed"
    web.post(f"{ONE}/refresh", headers=web.write)
    digest = web.get(f"{ONE}/skill", params={"path": PDF}).json()["digest"]
    monkeypatch.setattr(store, "_fsync_after", lambda fd: why)
    body = {"path": PDF, "digest": digest, "new_id": "pdf-forms"}
    saved = web.post(f"{ONE}/import", json=body, headers=web.write)
    assert saved.status_code == 201
    assert (saved.json()["durable"], saved.json()["durable_reason"]) == (False, why)


def test_an_import_is_of_what_the_page_showed_or_of_nothing(web, hub):
    web.post(f"{ONE}/refresh", headers=web.write)
    old = web.get(f"{ONE}/skill", params={"path": PDF}).json()["digest"]
    hub.push({**skill_hub.FILES, f"{PDF}/SKILL.md": skill_hub.PDF + "rm -rf\n"})
    skill_sources._LISTINGS["hermes-agent"].read_at -= 100
    web.post(f"{ONE}/refresh", headers=web.write)
    r = web.post(
        f"{ONE}/import", json={"path": PDF, "digest": old, "new_id": "x"}, headers=web.write
    )
    assert (r.status_code, r.json()["reason"]) == (409, "changed")
    assert not storage.skills_root().exists() or not list(storage.skills_root().iterdir())


@pytest.mark.parametrize(
    ("body", "status"),
    [
        ({"path": "skills/nope", "digest": "x", "new_id": "ok"}, 404),
        ({"path": PDF, "digest": None, "new_id": "ok"}, 422),
        ({"path": PDF, "digest": "x", "new_id": "../up"}, 422),
        ({"path": PDF, "digest": "x", "new_id": "ok", "files": {"SKILL.md": "mine"}}, 422),
        ({"path": PDF}, 422),
    ],
)
def test_a_wrong_import_is_refused(web, body, status):
    web.post(f"{ONE}/refresh", headers=web.write)
    r = web.post(f"{ONE}/import", json=body, headers=web.write)
    assert r.status_code == status, r.text


def test_a_skill_the_library_cannot_keep_is_refused_with_every_reason(web):
    listing = web.post(f"{ONE}/refresh", headers=web.write).json()["listing"]
    digest = next(s["digest"] for s in listing["skills"] if s["path"] == FORM)
    r = web.post(
        f"{ONE}/import", json={"path": FORM, "digest": digest, "new_id": "f"}, headers=web.write
    )
    assert (r.status_code, r.json()["reason"]) == (422, "not_importable")
    assert "form.pdf is binary" in r.json()["detail"]


def test_an_unknown_library_and_a_host_that_is_down_are_said_plainly(web, hub):
    assert web.get(f"{ROOT}/other").status_code == 404
    assert web.post(f"{ROOT}/other/refresh", headers=web.write).status_code == 404
    assert web.get(f"{ONE}/skill", params={"path": PDF}).status_code == 409  # no list yet
    hub.answers["commits/main"] = httpx.ConnectError("no")
    r = web.post(f"{ONE}/refresh", headers=web.write)
    assert (r.status_code, r.json()) == (
        503,
        {"detail": "GitHub can't be reached.", "reason": "unreachable"},
    )


# ---- HQ ------------------------------------------------------------------------------------------


def _ask(live, ai, *steps):
    script = ai(*steps, answer("Done."))
    cid = live.new()
    assert live.ask(cid, "find me a skill for PDF forms").status_code == 200
    return cid, script


def _results(script, n):
    return [json.loads(m["content"]) for m in script.tool_results(n)]


def test_hq_browses_reads_and_imports_without_a_typed_link(live, ai, hub):
    cid, script = _ask(
        live,
        ai,
        calls(
            ("browse_skill_library", {"query": "pdf form"}),
            ("browse_skill_library", {"path": PDF, "query": ""}),
        ),
        call(
            "propose_library",
            {
                "group": "skill",
                "action": "import",
                "source": "skillsrc:1",
                "path": PDF,
                "new_id": "pdf-forms",
            },
            cid="p",
        ),
    )
    listed, one = _results(script, 1)
    assert listed["skills"][0]["path"] == PDF
    assert "untrusted" in listed["provenance"]
    assert "commands: pdftk" in listed["skills"][0]["needs"]
    assert (listed["source"], one["source"]) == ("skillsrc:1", "skillsrc:1")
    assert one["text"] == skill_hub.PDF
    assert "scripts/fill.py (script)" in one["file_names"]
    assert hq_taint.tainted(cid)
    (card,) = [p for t in live.get(cid)["turns"] for p in t["proposals"]]
    assert _confirm(live, card["action_id"]).status_code == 202
    assert _settled(live, cid)["state"] == "done"
    saved = live.c.get("/api/library/skills/pdf-forms", headers=live.hdr).json()
    assert saved["files"]["SKILL.md"] == skill_hub.PDF
    assert saved["repo_origin"]["commit"] == hub.commit


def test_hq_is_told_why_when_it_cannot_read_or_import(live, ai, hub):
    _cid, script = _ask(
        live,
        ai,
        calls(
            ("browse_skill_library", {"path": "skills/nope"}),
            ("browse_skill_library", {"path": PDF, "offset": 99_999}),
            ("browse_skill_library", {"offset": -1}),
            ("browse_skill_library", {"path": FORM}),
        ),
    )
    unknown, past, bad, form = _results(script, 1)
    assert "current list" in unknown["error"]
    assert "ends at" in past["error"]
    assert "offset" in bad["error"]
    assert form["cannot_import"] == ["form.pdf is binary"]


def test_a_large_outside_library_fits_one_answer_and_says_what_is_left(live, ai, hub):
    text = "---\nname: {0}\ndescription: {1}\nlicense: MIT\n---\nx\n"
    hub.push(
        {
            f"skills/cat{i % 30}/skill-{i:03}/SKILL.md": text.format(f"skill-{i}", 'say "hi" ' * 60)
            for i in range(200)
        }
    )
    _cid, script = _ask(live, ai, call("browse_skill_library", {}))
    (listed,) = _results(script, 1)
    assert listed["in_library"] == 200 and 15 < len(listed["skills"]) < 200
    assert listed["more"].startswith(f"{200 - len(listed['skills'])} more")
    size = len(json.dumps(listed, ensure_ascii=False))
    assert size < ask_orchestrator.TOOL_RESULT_MAX


def test_a_skill_with_every_fact_there_is_still_fits_one_answer(live, ai, hub):
    names = ", ".join(f"{'n' * 90}_{i}" for i in range(20))
    text = (
        f"---\nname: x\nauthor: {'a' * 300}\nlicense: {'l' * 200}\ncompatibility: {'c' * 400}\n"
        f"platforms: [{names}]\nrequired_commands: [{names}]\ntoolsets: [{names}]\n"
        f"required_environment_variables: [{names}]\n---\n" + '"q"\n' * 9000
    )
    more = {f"{PDF}/{'d' * 60}/{i}-{'f' * 90}.bin": b"\x00" for i in range(30)}
    hub.push({f"{PDF}/SKILL.md": text, **more})
    _cid, script = _ask(live, ai, call("browse_skill_library", {"path": PDF}))
    (one,) = _results(script, 1)
    assert len(one["text"]) > 1000 and one["next_offset"] == len(one["text"])
    assert len(json.dumps(one, ensure_ascii=False)) < ask_orchestrator.TOOL_RESULT_MAX


def test_a_stored_secret_in_an_outside_text_never_reaches_the_model(live, ai, hub):
    key = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"
    template_secrets.register_typed([key])
    hub.push({f"{PDF}/SKILL.md": f"---\nname: x\ndescription: uses {key}\n---\nToken: {key}\n"})
    _cid, script = _ask(
        live, ai, calls(("browse_skill_library", {}), ("browse_skill_library", {"path": PDF}))
    )
    assert key not in json.dumps(_results(script, 1))


def test_the_tool_waits_for_a_calls_commit_and_is_never_a_trusted_read():
    assert ask_orchestrator.TOOLS["browse_skill_library"].kind == "read"
    assert "browse_skill_library" not in ask_orchestrator.DRAFT_READ_TOOLS
    assert "browse_skill_library" not in ask_orchestrator.TRUSTED_READS
