"""The first-party gallery skill sources satisfy the contract the publisher and clients enforce."""

import hashlib
from pathlib import Path

import pytest

from agent_sessions.gallery import contract
from agent_sessions.playbooks.schema import SKILL_REF_RE
from agent_sessions.skills_mcp import _frontmatter

ROOT = Path(__file__).resolve().parents[1] / "gallery-content" / "skills"
SKILLS = sorted(p.name for p in ROOT.iterdir())


def test_there_are_skills_to_check():
    assert SKILLS


@pytest.mark.parametrize("skill", SKILLS)
def test_a_skill_source_is_publishable(skill):
    folder = ROOT / skill
    files = {
        p.relative_to(folder).as_posix(): p.read_bytes().decode("utf-8")
        for p in sorted(folder.rglob("*"))
        if p.is_file()
    }
    meta, body = _frontmatter(files["SKILL.md"])
    assert SKILL_REF_RE.fullmatch(skill) and meta["name"] == skill
    heading = next(line for line in body.splitlines() if line.startswith("# "))
    content = contract.content(
        {
            "format": 1,
            "kind": "skill",
            "id": skill,
            "version": "1.0.0",
            "title": heading.removeprefix("# "),
            "author": "BattleLab",
            "publisher": "BattleLab",
            "summary": meta["description"],
            "source": (
                "https://github.com/teriansilva/agent-sessions/tree/main/gallery-content/skills/"
                + skill
            ),
            "requirements": [],
            "files": files,
        }
    )
    assert content["files"] == files
    digest = hashlib.sha256(contract.canonical(content)).hexdigest()
    contract.entry({"content": content, "digest": digest, "available": True})
