"""Where a workflow's steps lie on the canvas (#3013): the store and `/api/flows/layout/…`."""

from __future__ import annotations

import json
import os
import threading

import pytest

from agent_sessions import flow_layout as layout
from agent_sessions.playbooks import store as playbooks
from test_playbook_store import _bundled, _files  # noqa: F401 — the fixture
from test_specialists import _client, _login

AT = {"fix": [10, -20.55], "review": [310.0, 0]}


@pytest.fixture
def mine() -> tuple[str, str]:
    """A local playbook and one of its workflows."""
    playbooks.create_playbook(_files(new_id="mine"))
    return "mine", _flows("mine")[0]


def _flows(pid: str) -> list[str]:
    docs = playbooks.get_playbook(pid)["documents"]
    return sorted(p[6:-5] for p in docs if p.startswith("flows/"))


def _refused(code: str, status: int, *args) -> None:
    with pytest.raises(layout.LayoutError) as e:
        layout.write(*args)
    assert (e.value.code, e.value.status) == (code, status)


def test_a_layout_is_kept_apart_from_the_playbook(mine):
    before = playbooks.get_playbook("mine")["revision"]
    assert layout.read(*mine) == {}
    layout.write(*mine, AT)
    assert layout.read(*mine) == {"fix": [10.0, -20.6], "review": [310.0, 0.0]}
    layout.write(*mine, {"fix": [1, 2]})
    assert layout.read(*mine) == {"fix": [1.0, 2.0]}, "a write replaces the workflow's positions"
    layout.write(*mine, {})
    assert layout.read(*mine) == {}
    assert playbooks.get_playbook("mine")["revision"] == before
    assert oct(layout._path().stat().st_mode & 0o777) == "0o600"


@pytest.mark.parametrize(
    "bad",
    [
        None,
        [],
        {"fix": None},
        {"fix": [1]},
        {"fix": [1, 2, 3]},
        {"fix": ["1", 2]},
        {"fix": [True, 2]},
        {"fix": [float("nan"), 2]},
        {"fix": [float("inf"), 2]},
        {"fix": [20_001, 2]},
        {"fix": [10**400, 2]},
        {"../fix": [1, 2]},
        {f"s{i}": [1, 2] for i in range(31)},
    ],
)
def test_a_position_the_canvas_cannot_have_made_is_refused(mine, bad):
    layout.write(*mine, AT)
    _refused("bad_positions", 422, *mine, bad)
    assert set(layout.read(*mine)) == set(AT)


@pytest.mark.parametrize(
    "ids", [("gone", "main"), ("mine", "no-such"), ("../mine", "main"), ("", "")]
)
def test_only_a_workflow_that_exists_has_a_layout(mine, ids):
    _refused("no_workflow", 404, *ids, AT)
    with pytest.raises(layout.LayoutError):
        layout.read(*ids)
    assert not layout._path().exists()


def test_two_writers_never_lose_each_others_workflow(mine):
    playbooks.create_playbook(_files(new_id="other"))
    targets = [("mine", _flows("mine")[0]), ("other", _flows("other")[0])]
    failed: list[BaseException] = []

    def move(target, n):
        try:
            for i in range(n):
                layout.write(*target, {"fix": [i, i]})
        except BaseException as e:  # noqa: BLE001 — reported by the test
            failed.append(e)

    threads = [threading.Thread(target=move, args=(t, 15)) for t in targets for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not failed
    assert [layout.read(*t) for t in targets] == [{"fix": [14.0, 14.0]}] * 2


def test_a_full_store_makes_room_only_from_playbooks_that_are_gone(mine, monkeypatch):
    monkeypatch.setattr(layout, "LAYOUTS_MAX", 2)
    playbooks.create_playbook(_files(new_id="other"))
    playbooks.create_playbook(_files(new_id="third"))
    other, third = ("other", _flows("other")[0]), ("third", _flows("third")[0])
    layout.write(*mine, AT)
    layout.write(*other, AT)
    _refused("full", 409, *third, AT)
    layout.write(*mine, {"fix": [5, 5]})  # one that is there already can always move
    playbooks.delete_playbook("other", playbooks.get_playbook("other")["revision"])
    with monkeypatch.context() as m:

        def boom(*_a, **_k):
            raise playbooks.StoreError("a playbook source could not be read", status=503)

        m.setattr(playbooks, "_all_entries", boom)
        _refused("full", 409, *third, AT)  # nothing is dropped on a guess
    layout.write(*third, AT)
    stored = json.loads(layout._path().read_text())["layouts"]
    assert set(stored) == {"mine", "third"}


@pytest.mark.parametrize("text", ["{", "[]", '{"version": 9, "layouts": {}}', '{"version": 1}'])
def test_a_damaged_store_is_no_layout_and_is_set_aside_not_rewritten(mine, text):
    path = layout._path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    assert layout.read(*mine) == {} and path.read_text() == text
    layout.write(*mine, AT)
    assert set(layout.read(*mine)) == set(AT)
    assert [p.read_text() for p in path.parent.glob("flow-layouts.json.damaged-*")] == [text]


def test_one_damaged_entry_costs_only_itself(mine):
    layout.write(*mine, AT)
    doc = json.loads(layout._path().read_text())
    doc["layouts"]["mine"][mine[1]]["positions"] = {"fix": ["x", 1]}
    layout._path().write_text(json.dumps(doc))
    assert layout.read(*mine) == {}


def test_the_routes(auth_cfg, mine, monkeypatch):
    c = _client(auth_cfg)
    url = f"/api/flows/layout/{mine[0]}/{mine[1]}"
    assert c.get(url).status_code == 401
    assert c.put(url, json={"positions": AT}).status_code == 401
    h = _login(c, auth_cfg)
    assert c.put(url, json={"positions": AT}).status_code == 403, "a write needs the CSRF token"
    assert layout.read(*mine) == {}
    r = c.put(url, json={"positions": AT}, headers=h)
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    assert set(c.get(url).json()["positions"]) == set(AT)
    for body, status, code in (
        (b"{", 422, "bad_positions"),
        (b"\xff", 422, "bad_positions"),
        (json.dumps({"positions": {}, "more": 1}).encode(), 422, "bad_positions"),
        (b'{"positions": {"fix": [NaN, 1]}}', 422, "bad_positions"),
        (b" " * (layout.BODY_MAX + 1), 413, "too_large"),
    ):
        r = c.put(url, content=body, headers=h)
        assert (r.status_code, r.json()["code"]) == (status, code)
    assert (
        c.put("/api/flows/layout/nope/main", json={"positions": AT}, headers=h).status_code == 404
    )

    def boom(*_a, **_k):
        raise OSError("/home/someone/flow-layouts.json: disk full")

    monkeypatch.setattr(os, "replace", boom)
    r = c.put(url, json={"positions": {}}, headers=h)
    words = "the stored layout can’t be read or saved right now"
    assert r.status_code == 503 and r.json() == {"detail": words, "code": "unavailable"}
