"""One check per content (#3008): what a store read may skip, and what it may never skip."""

from __future__ import annotations

import json
import os

import pytest

from agent_sessions import parsed_file, templates


def _counting(calls):
    def parse(text):
        calls.append(text)
        return json.loads(text)

    return parse


def test_the_file_is_checked_once_per_content(tmp_path):
    p, calls = tmp_path / "s.json", []
    p.write_text('{"a": [1]}')
    for _ in range(3):
        assert parsed_file.load("t", p, _counting(calls)) == {"a": [1]}
    assert len(calls) == 1
    # Same size and same mtime, other content: only the content decides.
    st = p.stat()
    p.write_text('{"a": [2]}')
    os.utime(p, ns=(st.st_atime_ns, st.st_mtime_ns))
    assert parsed_file.load("t", p, _counting(calls)) == {"a": [2]}
    # Another context is another question.
    parsed_file.load("t", p, _counting(calls), context="x")
    assert len(calls) == 3


def test_every_caller_gets_a_copy_of_its_own(tmp_path):
    p = tmp_path / "s.json"
    p.write_text('{"a": [{"b": 1}]}')
    first = parsed_file.load("t", p, json.loads)
    first["a"][0]["b"] = 9
    picked = parsed_file.load("t", p, json.loads, pick=lambda d: d["a"])
    assert picked == [{"b": 1}]


def test_a_failure_is_never_kept_and_never_hidden(tmp_path):
    p = tmp_path / "s.json"
    p.write_text("[1]")
    parsed_file.load("t", p, json.loads)
    p.write_text("[1")
    for _ in range(2):
        with pytest.raises(ValueError):
            parsed_file.load("t", p, json.loads)
    p.unlink()
    with pytest.raises(FileNotFoundError):
        parsed_file.load("t", p, json.loads)


def test_a_send_checks_only_the_template_it_changed(tmp_home, monkeypatch):
    for n in range(5):
        templates.create_template({"name": f"T{n}", "body": "b", "fields": []})
    templates.list_templates()
    checked, real = [], templates._coerce_record
    monkeypatch.setattr(
        templates,
        "_coerce_record",
        lambda item, **kw: checked.append(item["id"]) or real(item, **kw),
    )
    used = templates.mark_used("t2")
    used["fields"].append("mine")
    assert templates.get_template("t2")["used_count"] == 1
    assert templates.get_template("t2")["fields"] == []
    assert checked == []
    # A change from outside is checked, and only where it is.
    path = templates.store_path()
    doc = json.loads(path.read_text())
    doc["templates"][3]["name"] = "Renamed"
    doc["templates"][4]["body"] = ""
    path.write_text(json.dumps(doc))
    names = {t["name"] for t in templates.list_templates()}
    assert "Renamed" in names and len(names) == 4
    assert len(checked) <= 3
