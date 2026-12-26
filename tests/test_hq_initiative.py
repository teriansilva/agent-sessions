"""HQ on its own, slice 1 (#2726, epic #2494 P13): standing instructions, the switch and the
optional stricter row (R2 of #2494 comment 162544).

Pinned here: the switch, the stricter row and the digest ship off, and the row's locked classes can
never be stored; a document that doesn't match the schema exactly is unreadable; every write is a
compare-and-set; turning the switch on records the consent under the live password, and a password
change voids it; an unreadable document reads as off and is never overwritten; credential-shaped
instruction text is refused; instructions name existing projects and valid triggers; schedules fall
due when they say; and HQ can never write any of it (every write route refuses in-process requests).
"""

# ruff: noqa: F811 — imported isolated pytest fixtures
from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace

import pytest

from agent_sessions import asgi_call, hq_identity, hq_initiative
from test_ask_operations import _project, live  # noqa: F401 — fixtures are used by name
from test_ask_sessions import Live
from test_hq_authority import _operator


@pytest.fixture
def pw(monkeypatch):
    """The live password holder `hq_identity` reads (#2739), bound for this test only."""
    box = {"hash": "pbkdf2_sha256$1$aa$bb"}
    cfg = SimpleNamespace(secret_key="k" * 32, password_hash=box["hash"])
    monkeypatch.setitem(hq_identity._AUTH, "cfg", cfg)
    monkeypatch.setitem(hq_identity._AUTH, "password", box)
    return box


KNOWN = lambda: {"p1", "p2"}  # noqa: E731


def _body(**over) -> dict:
    return {
        "title": "Monthly rent check",
        "text": "Check the rent ledger and start the rent routine if a payment is missing.",
        "triggers": [{"kind": "schedule", "every": "month", "day": 3, "at": "09:00"}],
        "projects": ["p1"],
        **over,
    }


def test_it_ships_off_with_no_stricter_row_and_no_digest(pw):
    v = hq_initiative.view()
    assert v["enabled"] is False and v["state"] == "off"
    # R2: the Commander's own Authority block applies; the stricter row is there, off.
    assert v["strict"] is False
    assert v["classes"] == {"reversible": "act", "starts": "act", "destructive": "ask"}
    assert v["locked"] == ["external", "widens", "runs_commands"]
    # R8/R10: no turn cap is stored here, and the digest is optional, off.
    assert "daily_cap" not in v and v["digest_at"] is None and v["instructions"] == []
    # Nothing acts while it is off, whatever the classes say.
    s = hq_initiative.load()["settings"]
    assert not any(hq_initiative.acts(s, c) for c in (*hq_initiative.CLASSES, "external"))


def test_a_locked_class_can_never_be_stored(pw):
    for klass in ("external", "widens", "runs_commands", "anything"):
        with pytest.raises(hq_initiative.InitiativeError) as e:
            hq_initiative.update_settings({"revision": 0, "classes": {klass: "act"}})
        assert e.value.status == 422
    assert hq_initiative.view()["revision"] == 0


def test_settings_are_a_compare_and_set(pw):
    v = hq_initiative.update_settings({"revision": 0, "strict": True, "digest_at": "07:30"})
    assert v["revision"] == 1 and v["strict"] is True and v["digest_at"] == "07:30"
    with pytest.raises(hq_initiative.InitiativeError) as e:
        hq_initiative.update_settings({"revision": 0, "strict": False})
    assert e.value.status == 409 and hq_initiative.view()["strict"] is True
    v = hq_initiative.update_settings({"revision": 1, "digest_at": None})
    assert v["digest_at"] is None and v["revision"] == 2
    for bad in (
        {"revision": 2, "daily_cap": 5},
        {"revision": 2, "strict": 1},
        {"revision": 2, "digest_at": "25:00"},
        {"revision": 2, "enabled": "yes"},
        {"revision": 2},
        {"strict": True},
        {"revision": 2, "other": 1},
    ):
        with pytest.raises(hq_initiative.InitiativeError) as e:
            hq_initiative.update_settings(bad)
        assert e.value.status == 422, bad


def test_the_switch_records_consent_and_a_password_change_voids_it(pw):
    v = hq_initiative.update_settings({"revision": 0, "enabled": True})
    assert v["state"] == "on"
    s = hq_initiative.load()["settings"]
    assert hq_initiative.acts(s, "starts") and not hq_initiative.acts(s, "destructive")
    stored = hq_initiative.path().read_text()
    assert pw["hash"] not in stored  # a fingerprint, never the hash
    pw["hash"] = "pbkdf2_sha256$1$cc$dd"  # the Commander changed the password
    assert hq_initiative.view()["state"] == "needs_consent"
    assert not hq_initiative.acts(hq_initiative.load()["settings"], "starts")
    # Turning it on again under the new password restores it.
    v = hq_initiative.update_settings({"revision": v["revision"], "enabled": False})
    v = hq_initiative.update_settings({"revision": v["revision"], "enabled": True})
    assert v["state"] == "on"


def test_unbound_password_means_no_consent(pw):
    pw["hash"] = None  # unreadable: `hq_identity.fingerprint` is ""
    with pytest.raises(hq_initiative.InitiativeError) as e:
        hq_initiative.update_settings({"revision": 0, "enabled": True})
    assert e.value.status == 503 and hq_initiative.view()["state"] == "off"


def test_pause_needs_no_revision_and_clears_consent(pw):
    hq_initiative.update_settings({"revision": 0, "enabled": True})
    v = hq_initiative.pause()
    assert v["state"] == "off" and v["revision"] == 2
    assert hq_initiative.load()["settings"]["consent"] is None
    assert hq_initiative.pause()["revision"] == 2  # a second pause changes nothing


def test_an_unreadable_document_reads_off_and_is_never_overwritten(pw):
    hq_initiative.update_settings({"revision": 0, "enabled": True})
    hq_initiative.path().write_text("{not json")
    v = hq_initiative.view()
    assert v["unreadable"] is True and v["state"] == "off"
    assert hq_initiative.load() is None
    for write in (
        lambda: hq_initiative.update_settings({"revision": 1, "strict": True}),
        lambda: hq_initiative.create(_body(), known=KNOWN),
        hq_initiative.pause,
    ):
        with pytest.raises(hq_initiative.InitiativeError) as e:
            write()
        assert e.value.status == 503
    assert hq_initiative.path().read_text() == "{not json"


def _damage(change) -> str:
    """Write a document, damage one nested field (valid JSON all the same), return its bytes."""
    import json

    hq_initiative.create(_body(), known=KNOWN)
    hq_initiative.create(_body(title="Second"), known=KNOWN)
    doc = json.loads(hq_initiative.path().read_text())
    change(doc)
    text = json.dumps(doc)
    hq_initiative.path().write_text(text)
    return text


@pytest.mark.parametrize(
    "change",
    [
        lambda d: d["instructions"][0].pop("revision"),
        lambda d: d["instructions"][0].update(triggers=[None]),
        lambda d: d["instructions"][0].update(triggers=[{"kind": "schedule", "every": "day"}]),
        lambda d: d["instructions"][1].update(projects="p1"),
        lambda d: d["instructions"][1].update(paused="no"),
        lambda d: d["instructions"][1].update(extra=1),
        lambda d: d["instructions"].append(dict(d["instructions"][0])),
        lambda d: d["settings"].update(classes={"external": "act"}),
        lambda d: d["settings"].update(digest_at="25:00"),
        lambda d: d["settings"].update(enabled="yes"),
        lambda d: d["settings"].pop("revision"),
        lambda d: d["settings"].update(consent={"fingerprint": 1, "at": 0}),
        lambda d: d["settings"].update(enabled=True, consent={"fingerprint": "é" * 32, "at": 0}),
        lambda d: d["settings"].update(enabled=True, consent={"fingerprint": "A" * 32, "at": 0}),
        lambda d: d.update(more=[]),
    ],
)
def test_valid_json_with_a_damaged_field_is_unreadable_and_kept(pw, change):
    text = _damage(change)
    v = hq_initiative.view()  # never raises: it reads as off, said so
    assert v["unreadable"] is True and v["state"] == "off" and v["instructions"] == []
    for write in (
        lambda: hq_initiative.update_settings({"revision": 0, "digest_at": None}),
        lambda: hq_initiative.create(_body(), known=KNOWN),
        hq_initiative.pause,
    ):
        with pytest.raises(hq_initiative.InitiativeError) as e:
            write()
        assert e.value.status == 503
    # Not one instruction was dropped by a settings-only save: the bytes are as they were.
    assert hq_initiative.path().read_text() == text


def test_instructions_round_trip_with_revisions(pw):
    row = hq_initiative.create(_body(), known=KNOWN)
    assert row["id"].startswith("in_") and row["revision"] == 1 and row["paused"] is False
    (listed,) = hq_initiative.view()["instructions"]
    assert listed["next_due"] and listed["next_due"] > time.time()
    edited = hq_initiative.update(
        row["id"], {**_body(title="Rent", paused=True), "revision": 1}, known=KNOWN
    )
    assert edited["revision"] == 2 and edited["title"] == "Rent" and edited["paused"] is True
    with pytest.raises(hq_initiative.InitiativeError) as e:
        hq_initiative.update(row["id"], {**_body(), "revision": 1}, known=KNOWN)
    assert e.value.status == 409
    with pytest.raises(hq_initiative.InitiativeError) as e:
        hq_initiative.delete(row["id"], 1)
    assert e.value.status == 409
    hq_initiative.delete(row["id"], 2)
    assert hq_initiative.view()["instructions"] == []
    with pytest.raises(hq_initiative.InitiativeError) as e:
        hq_initiative.delete(row["id"], 2)
    assert e.value.status == 404


@pytest.mark.parametrize(
    "over",
    [
        {"title": ""},
        {"title": "x" * 81},
        {"text": "y" * 2001},
        {"triggers": []},
        {"triggers": [{"kind": "mail"}]},
        {"triggers": [{"kind": "follow_up"}]},
        {"triggers": [{"kind": "session_finished", "extra": 1}]},
        {"triggers": [{"kind": "schedule", "every": "day"}]},
        {"triggers": [{"kind": "schedule", "every": "day", "at": "9:00"}]},
        {"triggers": [{"kind": "schedule", "every": "month", "at": "09:00", "day": 29}]},
        {"triggers": [{"kind": "schedule", "every": "hours", "hours": 0}]},
        {"triggers": [{"kind": "session_finished"}, {"kind": "session_finished"}]},
        {"projects": []},
        {"projects": ["p3"]},
        {"projects": ["p1", "p1"]},
        {"projects": ["../etc"]},
        {"bypass": True},
    ],
)
def test_bad_instructions_are_refused(pw, over):
    with pytest.raises(hq_initiative.InitiativeError) as e:
        hq_initiative.create(_body(**over), known=KNOWN)
    assert e.value.status == 422


def test_credential_shaped_text_is_refused_not_stored(pw):
    with pytest.raises(hq_initiative.InitiativeError) as e:
        hq_initiative.create(
            _body(text="log in to the bank, the password is hunter2hunter2"), known=KNOWN
        )
    assert e.value.status == 422 and "credential" in str(e.value)
    stored = hq_initiative.path()
    assert not stored.exists() or "hunter2hunter2" not in stored.read_text()


def test_at_most_twenty_instructions(pw):
    for n in range(hq_initiative.INSTRUCTIONS_MAX):
        hq_initiative.create(_body(title=f"i{n}"), known=KNOWN)
    with pytest.raises(hq_initiative.InitiativeError) as e:
        hq_initiative.create(_body(), known=KNOWN)
    assert e.value.status == 409


def test_schedules_fall_due_when_they_say():
    base = time.mktime((2027, 1, 1, 10, 0, 0, 0, 0, -1))  # a Friday, 10:00 local
    due = hq_initiative.next_due({"kind": "schedule", "every": "day", "at": "09:00"}, base)
    assert time.localtime(due)[:5] == (2027, 1, 2, 9, 0)
    due = hq_initiative.next_due({"kind": "schedule", "every": "weekday", "at": "09:00"}, base)
    assert time.localtime(due)[:5] == (2027, 1, 4, 9, 0)  # Monday
    due = hq_initiative.next_due(
        {"kind": "schedule", "every": "week", "day": 3, "at": "08:15"}, base
    )
    assert time.localtime(due)[:5] == (2027, 1, 6, 8, 15)  # Wednesday
    due = hq_initiative.next_due(
        {"kind": "schedule", "every": "month", "day": 3, "at": "09:00"}, base
    )
    assert time.localtime(due)[:5] == (2027, 1, 3, 9, 0)
    due = hq_initiative.next_due({"kind": "schedule", "every": "hours", "hours": 6}, base)
    assert due > base and due - base <= 6 * 3600 and int(due) % (6 * 3600) == 0
    assert hq_initiative.next_due({"kind": "session_finished"}, base) is None


# ---- the routes ---------------------------------------------------------------------------------


def test_the_routes_read_and_write_as_the_commander(live):
    pid = _project(live, "rent")
    r = live.c.get("/api/hq/initiative")
    assert r.status_code == 200 and r.json()["state"] == "off"
    r = live.c.put("/api/hq/initiative", json={"revision": 0, "enabled": True}, headers=live.hdr)
    assert r.status_code == 200 and r.json()["state"] == "on"
    r = live.c.put("/api/hq/initiative", json={"revision": 0, "strict": True}, headers=live.hdr)
    assert r.status_code == 409
    r = live.c.post("/api/hq/instructions", json=_body(projects=[pid]), headers=live.hdr)
    assert r.status_code == 201, r.text
    iid = r.json()["instruction"]["id"]
    r = live.c.put(
        f"/api/hq/instructions/{iid}", json={**_body(projects=[pid]), "revision": 1},
        headers=live.hdr,
    )  # fmt: skip
    assert r.status_code == 200 and r.json()["instruction"]["revision"] == 2
    r = live.c.post("/api/hq/initiative/pause", headers=live.hdr)
    assert r.status_code == 200 and r.json()["state"] == "off"
    r = live.c.delete(f"/api/hq/instructions/{iid}?revision=2", headers=live.hdr)
    assert r.status_code == 200 and hq_initiative.view()["instructions"] == []
    no_csrf = {k: v for k, v in live.hdr.items() if k != "X-CSRF-Token"}
    r = live.c.post("/api/hq/initiative/pause", headers=no_csrf)
    assert r.status_code in (401, 403)


def test_a_password_change_voids_the_switch(auth_cfg, tmp_path, monkeypatch):
    envf = tmp_path / "env"
    envf.write_text("AGENT_SESSIONS_USERNAME=marcus\n")
    monkeypatch.setenv("AGENT_SESSIONS_ENV_FILE", str(envf))
    live = Live(auth_cfg)
    try:
        _password_change_voids(live)
    finally:
        live.close()


def _password_change_voids(live):
    live.c.put("/api/hq/initiative", json={"revision": 0, "enabled": True}, headers=live.hdr)
    r = live.c.post(
        "/api/password",
        json={"current_password": "hunter2", "new_password": "a-much-longer-password"},
        headers=live.hdr,
    )
    assert r.status_code == 204, r.text
    assert live.c.get("/api/hq/initiative").json()["state"] == "needs_consent"


def test_hq_can_never_write_any_of_it(live):
    """Every HQ operation reaches a route through `asgi_call`; these routes refuse those, even
    with the Commander's own valid cookie, CSRF token and Origin."""
    pid = _project(live, "rent")
    op = _operator(live)
    calls = [
        ("PUT", "/api/hq/initiative", {"revision": 0, "enabled": True}),
        ("POST", "/api/hq/initiative/pause", None),
        ("POST", "/api/hq/instructions", _body(projects=[pid])),
        ("PUT", "/api/hq/instructions/in_000000000000", {**_body(projects=[pid]), "revision": 1}),
        ("DELETE", "/api/hq/instructions/in_000000000000", None),
    ]
    for method, path, body in calls:
        r = asyncio.run(asgi_call.call(live.app, op, method, path, body))
        assert r.status == 403, (method, path, r.status)
    v = hq_initiative.view()
    assert v["state"] == "off" and v["revision"] == 0 and v["instructions"] == []
