"""HQ's hints only promise what HQ does today (#2265).

`web/src/components/ask/hqHints.ts` is a static catalog of example questions shown in HQ's empty
thread. Each names the HQ tool that answers it; a manual hint also names the manual page its
answer comes from. This test reads the catalog's table (`hqHints.json`) and its English words
(`hqSteps`) and fails when a hint's tool is gone, or when the installed manual's search no longer
finds a manual hint's page in its top three — a docs change that would leave a hint unanswered.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from agent_sessions import ask_orchestrator, docs_index

ROOT = Path(__file__).resolve().parents[1]
#: The table (id, kind, tool, page) and each question's English (`hqSteps.hint.<camelCase id>`):
#: the same two files `hqHints.ts` reads, so the test depends on neither file's layout.
TABLE = ROOT / "web" / "src" / "components" / "ask" / "hqHints.json"
ENGLISH = ROOT / "web" / "src" / "locales" / "en" / "hqSteps.json"


def _camel(hint_id: str) -> str:
    return re.sub(r"-([a-z0-9])", lambda m: m.group(1).upper(), hint_id)


def _hints() -> list[dict]:
    rows = json.loads(TABLE.read_text(encoding="utf-8"))
    words = json.loads(ENGLISH.read_text(encoding="utf-8"))
    out = []
    for row in rows:
        assert set(row) <= {"id", "kind", "tool", "page"}, row
        text = words.get(f"hint.{_camel(row['id'])}")
        assert text, f"{row['id']}: no question in hqSteps"
        out.append({**row, "page": row.get("page"), "text": text})
    return out


def test_the_catalog_is_read_whole():
    hints = _hints()
    assert len(hints) >= 6, "fewer hints than a rotation needs: has the catalog moved?"
    assert len({h["id"] for h in hints}) == len(hints), "duplicate hint ids"
    assert any(h["kind"] == "manual" for h in hints)
    assert len({h["kind"] for h in hints}) >= 3


def test_every_hint_names_a_tool_hq_has():
    missing = sorted({h["tool"] for h in _hints()} - set(ask_orchestrator.TOOLS))
    assert not missing, f"hints name HQ tools that do not exist: {missing}"


def test_only_manual_hints_name_a_page_and_they_use_the_manual_tool():
    for h in _hints():
        assert (h["page"] is not None) == (h["kind"] == "manual"), h["id"]
        if h["kind"] == "manual":
            assert h["tool"] == "docs_search", h["id"]


@pytest.fixture
def repo_manual(monkeypatch):
    monkeypatch.setattr(docs_index, "_ROOT", ROOT.resolve())
    monkeypatch.setattr(docs_index, "_INDEX", None)


def test_every_manual_hint_finds_its_page(repo_manual):
    """The question as written reaches its page in the top three (a hint whose answer moved, or
    whose page changed, fails here instead of sending the operator to "not covered")."""
    missed = []
    for h in (h for h in _hints() if h["kind"] == "manual"):
        top = [r["page"] for r in docs_index.search(h["text"])[:3]]
        if h["page"] not in top:
            missed.append((h["id"], h["page"], top))
    assert not missed, f"manual hints whose page the manual search no longer finds: {missed}"
