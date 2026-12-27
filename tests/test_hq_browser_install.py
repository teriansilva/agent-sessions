# ruff: noqa: F811 — the shared fixtures are used by name
"""HQ's browser (#2909), its download and its switch: only what matches the pin is unpacked, a
download goes on where it stopped, switching off ends it, and nothing is fetched, shown or
switchable before HQ's browser is approved. No test here reaches the internet."""

from __future__ import annotations

import asyncio
import errno
import hashlib
import io
import json
import re
import threading
import zipfile

import pytest

from agent_sessions import (
    asgi_call,
    ask_web,
    hq_browser,
    hq_identity,
    hq_web_settings,
)
from agent_sessions import hq_browser_install as inst
from test_ask_operations import ai, live  # noqa: F401
from test_hq_authority import _operator
from test_hq_proactive import pw  # noqa: F401


def archive(binary: str = inst.BINARY) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        z.writestr(f"top/{binary}", b"#!/bin/true\n" * 5000)
        z.writestr("top/locales/en.pak", b"x")
    return out.getvalue()


class Site:
    """Stands in for the download address: gives pieces of ``data`` from an offset on."""

    def __init__(self, data: bytes) -> None:
        self.data, self.offsets, self.stops = data, [], []

    def fetch(self, url, offset):
        assert url.startswith("https://storage.googleapis.com/chrome-for-testing-public/")
        self.offsets.append(offset)
        end = self.stops.pop(0) if self.stops else None
        if isinstance(end, Exception):
            raise end
        body = self.data[offset:end]
        for i in range(0, len(body), 100):
            yield body[i : i + 100]
        if end is not None:
            raise inst.InstallError("network")


@pytest.fixture
def site(tmp_path, monkeypatch):
    s = Site(archive())
    monkeypatch.setenv("AGENT_SESSIONS_HOME", str(tmp_path / "prefix"))
    pin = inst.Pin("linux64", hashlib.sha256(s.data).hexdigest(), len(s.data))
    monkeypatch.setattr(inst, "pin", lambda: pin)
    monkeypatch.setattr(inst, "_fetch", s.fetch)
    monkeypatch.setattr(inst, "RETRY_S", 0)
    monkeypatch.setattr(inst, "_error", "")
    monkeypatch.setattr(inst, "_thread", None)
    return s


def yes() -> bool:
    return True


def fetched(wanted=yes) -> dict:
    inst.fetch(wanted)
    if inst._thread is not None:
        inst._thread.join(20)
        assert not inst.running()
    return inst.status()


def left() -> list[str]:
    return sorted(p.name for p in inst.root().iterdir())


# ---- the download --------------------------------------------------------------------------------


def test_the_pins_are_whole():
    for p in inst.PINS.values():
        assert re.fullmatch(r"[0-9a-f]{64}", p.sha256) and 50_000_000 < p.size < 300_000_000
        assert p.url == (
            "https://storage.googleapis.com/chrome-for-testing-public/"
            f"{inst.VERSION}/{p.platform}/chrome-headless-shell-{p.platform}.zip"
        )


def test_it_is_installed_whole_and_only_once(site):
    inst.root().mkdir(parents=True)
    for old in ("1.2.3.4", "unpack-dead"):
        (inst.root() / old).mkdir()
    (inst.root() / "1.2.3.4.part").write_bytes(b"x")
    (inst.root() / "mine").mkdir()
    assert inst.status()["state"] == "none"
    assert fetched()["state"] == "ready" and inst.installed()
    assert left() == [".lock", inst.VERSION, "mine"], "older versions and leftovers are gone"
    assert inst.fetch(yes) is False and site.offsets == [0]


def test_it_goes_on_where_it_stopped_also_after_a_restart(site, monkeypatch):
    site.stops = [300, inst.InstallError("network"), 700]
    assert fetched()["state"] == "ready"
    assert site.offsets == [0, 300, 300, 700]
    inst.shutil.rmtree(inst.folder())
    (inst.root() / f"{inst.VERSION}.part").write_bytes(site.data[:500])
    site.offsets.clear()
    shown = []

    def slow(url, offset, real=site.fetch):
        shown.append(inst.status()["done"])
        return real(url, offset)

    monkeypatch.setattr(inst, "_fetch", slow)
    assert fetched()["state"] == "ready" and site.offsets == [500]
    assert shown == [500], "what is here already counts"


def test_what_does_not_match_the_pin_is_never_unpacked(site):
    for data in (site.data[:-1] + b"?", site.data + b"more"):
        site.data = data
        site.offsets.clear()
        got = fetched()
        assert got["state"] == "failed" and got["error"] in ("checksum", "network")
        assert not inst.installed() and inst.VERSION not in left()
    assert not inst.folder().exists()


def test_an_archive_without_a_browser_leaves_nothing(site, monkeypatch):
    site.data = archive("other")
    pin = inst.Pin("linux64", hashlib.sha256(site.data).hexdigest(), len(site.data))
    monkeypatch.setattr(inst, "pin", lambda: pin)
    assert fetched()["error"] == "failed" and inst.VERSION not in left()


def test_why_it_failed(site, monkeypatch):
    site.stops = [inst.InstallError("network")] * inst.ATTEMPTS
    assert fetched()["error"] == "network" and len(site.offsets) == inst.ATTEMPTS

    def full(_url, _offset):
        raise OSError(errno.ENOSPC, "full")
        yield b""

    monkeypatch.setattr(inst, "_fetch", full)
    assert fetched()["error"] == "space"
    monkeypatch.setattr(inst, "pin", lambda: None)
    assert fetched()["state"] == "unsupported"


def test_switched_off_while_it_runs_ends_it_and_keeps_nothing(site):
    on, asked = threading.Event(), []
    on.set()

    def wanted() -> bool:
        asked.append(1)
        if len(asked) == 5:
            assert inst.status()["state"] == "downloading" and inst.status()["done"] > 0
            assert inst.fetch(yes) is True, "one download, not two"
            on.clear()
        return on.is_set()

    got = fetched(wanted)
    assert got["state"] == "none" and got["error"] == "" and left() == [".lock"]


# ---- the switch ----------------------------------------------------------------------------------


@pytest.fixture
def approved(monkeypatch, site, pw):
    monkeypatch.setattr(hq_browser, "APPROVED", True)
    monkeypatch.setattr(hq_browser, "blocked", lambda: "")
    return site


def put(live, **body):
    return live.c.put("/api/hq/websites", json=body, headers=live.hdr)


def test_before_the_approval_there_is_no_switch_and_no_download(live, site, pw):
    assert hq_browser.APPROVED is False, "on only with the Commander's own comment on #2909"
    assert live.c.get("/api/hq/websites").json() == {"approved": False}
    r = put(live, revision=0, enabled=True)
    assert r.status_code == 409 and not hq_web_settings.path().exists()
    # Not even with a document that says yes.
    hq_web_settings.path().parent.mkdir(parents=True, exist_ok=True)
    yes_ = {"fingerprint": hq_web_settings.fingerprint(), "at": 1}
    hq_web_settings.path().write_text(json.dumps({"enabled": True, "consent": yes_, "revision": 1}))
    hq_web_settings.resume()
    assert not hq_web_settings.on() and not site.offsets and not inst.root().exists()


def test_on_fetches_the_browser_and_off_ends_what_runs(live, approved, monkeypatch):
    v = live.c.get("/api/hq/websites").json()
    assert (v["approved"], v["state"], v["blocked"], v["browser"]["state"]) == (
        True, "off", "", "none",
    )  # fmt: skip
    r = put(live, revision=0, enabled=True)
    assert r.status_code == 200 and r.json()["state"] == "on", r.text
    inst._thread.join(20)
    assert live.c.get("/api/hq/websites").json()["browser"]["state"] == "ready"
    monkeypatch.setattr(hq_browser, "missing", lambda: "")
    assert ask_web.offered()

    ended = []

    async def close():
        ended.append(1)

    monkeypatch.setattr(hq_browser, "close_running", close)
    assert put(live, revision=0, enabled=False).status_code == 409 and not ended
    r = put(live, revision=1, enabled=False)
    assert r.json()["state"] == "off" and ended == [1]
    assert not ask_web.offered() and inst.installed(), "the browser stays for the next time"
    with pytest.raises(Exception) as e:
        asyncio.run(ask_web._ready())
    assert "switched off" in str(e.value)


def test_no_download_where_no_browser_can_be_contained(live, approved, monkeypatch):
    monkeypatch.setattr(hq_browser, "blocked", lambda: "bwrap")
    v = put(live, revision=0, enabled=True).json()
    assert (v["state"], v["blocked"]) == ("on", "bwrap") and not approved.offsets
    assert not ask_web.offered()
    # Installed meanwhile: on again, and the next start does it by itself too.
    monkeypatch.setattr(hq_browser, "blocked", lambda: "")
    hq_web_settings.resume()
    inst._thread.join(20)
    assert inst.installed()


def test_a_new_password_needs_a_new_yes(live, approved, pw):
    put(live, revision=0, enabled=True)
    inst._thread.join(20)
    pw["hash"] = "pbkdf2_sha256$1$cc$dd"
    v = hq_web_settings.view()
    assert (v["enabled"], v["state"]) == (True, "needs_consent") and not hq_web_settings.on()
    assert hq_web_settings.update({"revision": 1, "enabled": True})["state"] == "on"


@pytest.mark.parametrize("text", ["{", "[]", '{"enabled": true}',
                                  '{"enabled": 1, "consent": null, "revision": 0}'])  # fmt: skip
def test_a_damaged_setting_is_off_and_never_overwritten(live, approved, text):
    hq_web_settings.path().parent.mkdir(parents=True, exist_ok=True)
    hq_web_settings.path().write_text(text)
    v = hq_web_settings.view()
    assert v["unreadable"] and v["state"] == "off" and not hq_web_settings.on()
    assert put(live, revision=0, enabled=True).status_code == 503
    assert hq_web_settings.path().read_text() == text


@pytest.mark.parametrize("body", [None, {}, {"revision": 0}, {"revision": True, "enabled": True},
                                  {"revision": 0, "enabled": 1},
                                  {"revision": 0, "enabled": True, "x": 1}])  # fmt: skip
def test_only_the_switch_can_be_written(approved, body):
    with pytest.raises(hq_web_settings.WebSettingsError) as e:
        hq_web_settings.update(body)
    assert e.value.status == 422


def test_hq_cannot_switch_it_on(live, approved):
    r = asyncio.run(
        asgi_call.call(
            live.app, _operator(live), "PUT", "/api/hq/websites", {"revision": 0, "enabled": True}
        )
    )
    assert r.status == 403 and not hq_web_settings.path().exists()


def test_without_a_login_it_cannot_be_turned_on(approved, monkeypatch):
    monkeypatch.setattr(hq_identity, "fingerprint", lambda purpose: "")
    with pytest.raises(hq_web_settings.WebSettingsError) as e:
        hq_web_settings.update({"revision": 0, "enabled": True})
    assert e.value.status == 503


def test_what_the_computer_lacks(monkeypatch, tmp_path):
    monkeypatch.setattr(hq_browser.hq_shell, "available", lambda: (True, ""))
    monkeypatch.setattr(hq_browser, "_CONTAINS", (0.0, False))
    monkeypatch.setattr(hq_browser, "BWRAP", str(tmp_path / "none"))
    assert hq_browser.blocked() == "bwrap"
    fake = tmp_path / "bwrap"
    fake.write_text("#!/bin/sh\nexit 1\n")
    fake.chmod(0o755)
    monkeypatch.setattr(hq_browser, "BWRAP", str(fake))
    assert hq_browser.blocked() == "container"
    fake.write_text("#!/bin/sh\nexit 0\n")
    assert hq_browser.blocked() == "container", "asked again after a minute, not at every look"
    monkeypatch.setattr(hq_browser, "_CONTAINS", (0.0, False))
    assert hq_browser.blocked() == ""
