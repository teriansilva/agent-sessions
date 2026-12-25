"""The edition setting (#2858): Settings → About → Edition switches the white-label edition on and
off in the app. Precedence (the environment wins), persistence, failing closed, the refusals, the
no-phone-home switch after a live switch both ways, the lock a save shares with a switch, the
routes, and the relay agent following the switch from the state dir."""

from __future__ import annotations

import asyncio
import contextlib
import os
import threading
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from agent_sessions import asgi_call, brand, brand_store

SOURCE = "https://git.northwind.example/ops"


def _renamed_doc() -> dict:
    return {
        "id": "northwind",
        "name": "Northwind Ops",
        "short_name": "Northwind",
        "tagline": "",
        "links": {"site": "", "docs": "", "support": "", "source_url": SOURCE},
        "wording": {"style": "neutral"},
        "hq": {"generals": True, "default_contact": "random"},
    }


@pytest.fixture
def sdir(monkeypatch) -> Path:
    """The conftest's isolated brand state dir, with no edition in the environment."""
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    return Path(os.environ[brand.STATE_DIR_ENV])


def _restart() -> brand.Brand:
    brand.reset()
    return brand.init()


# ---- precedence and failing closed ------------------------------------------------------------


def test_nothing_set_is_battlelab_from_the_default(sdir):
    assert brand.edition_source() == (brand.BATTLELAB, brand.SOURCE_DEFAULT)
    assert brand.load().edition == brand.BATTLELAB


def test_the_setting_applies_when_the_environment_sets_none(sdir):
    sdir.mkdir(parents=True)
    (sdir / brand.EDITION_FILE).write_text("whitelabel\n")
    assert brand.edition_source() == (brand.WHITELABEL, brand.SOURCE_SETTING)
    assert brand.load().edition == brand.WHITELABEL


@pytest.mark.parametrize("env,stored", [("battlelab", "whitelabel"), ("whitelabel", "battlelab")])
def test_an_explicit_environment_wins_over_the_setting(sdir, monkeypatch, env, stored):
    sdir.mkdir(parents=True)
    (sdir / brand.EDITION_FILE).write_text(stored)
    monkeypatch.setenv(brand.EDITION_ENV, env)
    assert brand.edition_source() == (env, brand.SOURCE_ENVIRONMENT)
    assert brand.load().edition == env


@pytest.mark.parametrize("value", ["   ", "enterprise", "WHITE-label"])
def test_an_invalid_environment_still_refuses_whatever_is_stored(sdir, monkeypatch, value):
    sdir.mkdir(parents=True)
    (sdir / brand.EDITION_FILE).write_text("whitelabel")
    monkeypatch.setenv(brand.EDITION_ENV, value)
    with pytest.raises(brand.BrandError, match=brand.EDITION_ENV):
        brand.load()


@pytest.mark.parametrize("raw", [b"", b"enterprise\n", b"white\xfflabel", b"whitelabel" * 10])
def test_a_bad_stored_setting_refuses_start_and_names_the_file(sdir, raw, auth_cfg):
    from agent_sessions.main import create_app  # imported first: the module builds an app

    sdir.mkdir(parents=True)
    (sdir / brand.EDITION_FILE).write_bytes(raw)
    with pytest.raises(brand.BrandError) as e:
        brand.load()
    assert e.value.field == "edition" and str(sdir / brand.EDITION_FILE) in e.value.message
    brand.reset()
    with pytest.raises(brand.BrandError):
        create_app(auth_cfg)  # the service refuses to start, as for a bad AGENT_SESSIONS_EDITION


@pytest.mark.skipif(os.geteuid() == 0, reason="root reads any file")
def test_an_unreadable_stored_setting_refuses(sdir):
    sdir.mkdir(parents=True)
    f = sdir / brand.EDITION_FILE
    f.write_text("whitelabel")
    f.chmod(0)
    try:
        with pytest.raises(brand.BrandError, match="unreadable"):
            brand.load()
    finally:
        f.chmod(0o600)


def test_a_pack_with_a_stored_battlelab_refuses_start_as_before(sdir, monkeypatch, tmp_path):
    pack = tmp_path / "pack"
    pack.mkdir(mode=0o700)
    (pack / "brand.toml").write_text('name = "BattleLab"\n')
    sdir.mkdir(parents=True)
    (sdir / brand.EDITION_FILE).write_text("battlelab")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
    with pytest.raises(brand.BrandError, match="needs"):
        brand.load()
    (sdir / brand.EDITION_FILE).write_text("whitelabel")
    assert brand.load().layers == ("builtin", "pack")


# ---- the switch -------------------------------------------------------------------------------


def test_switching_on_changes_nothing_visible_and_persists_across_a_restart(sdir):
    before = brand.current()
    saved = brand_store.set_edition("whitelabel")
    assert not saved.install_error
    b = brand.current()
    assert b is saved.brand and b.edition == brand.WHITELABEL
    # Still BattleLab, with BattleLab's services: only the white-label pages appear.
    assert (b.name, b.renamed, b.battlelab_services) == ("BattleLab", False, True)
    assert b.hq_generals and b.hash != before.hash
    assert (sdir / brand.EDITION_FILE).read_text() == "whitelabel\n"
    assert oct((sdir / brand.EDITION_FILE).stat().st_mode & 0o777) == "0o600"
    assert not list(sdir.glob(".edition*"))  # the temporary file was moved into place
    assert _restart().edition == brand.WHITELABEL
    assert brand_store.edition_state()["source"] == brand.SOURCE_SETTING


def test_a_saved_brand_that_renames_nothing_keeps_the_services_and_updates(sdir, monkeypatch):
    """#2904: a live install saved one HQ setting and never updated itself again."""
    from agent_sessions import update

    monkeypatch.delenv("AGENT_SESSIONS_REPO", raising=False)
    brand_store.set_edition("whitelabel")
    brand_store.save({"hq": {"generals": True}})
    for b in (brand.current(), _restart()):  # as saved, and as read back from disk
        assert (b.name, b.renamed, b.layers) == ("BattleLab", False, ("builtin", "state"))
        assert b.battlelab_services
        assert not update.edition_blocks()

    brand_store.save(_renamed_doc())  # a rename still switches them off
    for b in (brand.current(), _restart()):
        assert b.renamed and not b.battlelab_services
        assert update.edition_blocks()


def test_the_same_edition_writes_nothing(sdir):
    brand_store.set_edition("battlelab")  # the default already
    assert not (sdir / brand.EDITION_FILE).exists()
    brand_store.set_edition("whitelabel")
    st = (sdir / brand.EDITION_FILE).stat()
    brand_store.set_edition("whitelabel")
    assert (sdir / brand.EDITION_FILE).stat().st_ino == st.st_ino


def test_the_kill_switch_holds_after_a_live_switch_both_ways(sdir):
    brand_store.set_edition("whitelabel")
    brand_store.save(_renamed_doc())
    renamed = brand.current()
    assert renamed.name == "Northwind Ops" and not renamed.battlelab_services
    with pytest.raises(brand.ServiceOff):
        brand.require_battlelab_service("Updates")
    pointer = (sdir / brand.POINTER).read_text()

    # Back to BattleLab: the built-in identity and its services, never the partner's name.
    back = brand_store.set_edition("battlelab").brand
    assert brand.current() is back
    assert (back.edition, back.name, back.renamed, back.layers) == (
        brand.BATTLELAB,
        "BattleLab",
        False,
        ("builtin",),
    )
    assert back.battlelab_services and back.hq_contacts == ()
    brand.require_battlelab_service("Updates")  # allowed again
    # The saved brand is kept, untouched.
    assert (sdir / brand.POINTER).read_text() == pointer
    assert _restart().name == "BattleLab"

    # On again: the saved brand comes back, and BattleLab's services are off again at once.
    again = brand_store.set_edition("whitelabel").brand
    assert again.name == "Northwind Ops" and not again.battlelab_services
    assert again.hash == renamed.hash
    with pytest.raises(brand.ServiceOff):
        brand.require_battlelab_service("Updates")
    assert not _restart().battlelab_services


def test_switching_on_over_a_saved_brand_that_no_longer_loads_fails_closed(sdir):
    """As at a start: the switch goes through (Settings → Brand, where it is fixed, needs the
    white-label edition), the broken brand is skipped and named, and BattleLab's services stay
    off: a renamed deck never phones BattleLab because its saved brand broke."""
    brand_store.set_edition("whitelabel")
    brand_store.save(_renamed_doc())
    brand_store.set_edition("battlelab")
    (sdir / brand.POINTER).write_text("not-a-saved-brand\n", encoding="ascii")
    on = brand_store.set_edition("whitelabel").brand
    assert brand.current() is on
    assert on.problem and not on.battlelab_services
    with pytest.raises(brand.ServiceOff):
        brand.require_battlelab_service("Updates")
    assert brand.stored_edition(sdir) == brand.WHITELABEL


def test_an_unknown_value_is_refused_and_changes_nothing(sdir):
    for bad in ("enterprise", "", None, 1, ["whitelabel"]):
        with pytest.raises(brand.BrandError):
            brand_store.set_edition(bad)
    assert not (sdir / brand.EDITION_FILE).exists()
    assert brand.current().edition == brand.BATTLELAB


@pytest.mark.parametrize("value", ["battlelab", "whitelabel"])
def test_an_explicit_environment_locks_the_switch(sdir, monkeypatch, value):
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    with pytest.raises(brand_store.EditionLocked) as e:
        brand_store.set_edition(value)
    assert e.value.reason == "environment"
    assert brand_store.edition_state()["locked"] == "environment"
    assert not (sdir / brand.EDITION_FILE).exists()


def test_a_mounted_pack_cannot_be_switched_off(sdir, monkeypatch, tmp_path):
    pack = tmp_path / "pack"
    pack.mkdir(mode=0o700)
    (pack / "brand.toml").write_text('name = "BattleLab"\n')
    sdir.mkdir(parents=True)
    (sdir / brand.EDITION_FILE).write_text("whitelabel")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
    _restart()
    with pytest.raises(brand_store.EditionLocked) as e:
        brand_store.set_edition("battlelab")
    assert e.value.reason == "pack"
    assert brand_store.edition_state()["locked"] == "pack"
    assert (sdir / brand.EDITION_FILE).read_text() == "whitelabel"
    assert brand.current().layers == ("builtin", "pack")


def test_a_snapshot_that_fails_to_build_writes_nothing(sdir, monkeypatch):
    def boom(environ=None):
        raise brand.BrandError("pack", "broken")

    monkeypatch.setattr(brand, "load", boom)
    with pytest.raises(brand.BrandError):
        brand_store.set_edition("whitelabel")
    assert not (sdir / brand.EDITION_FILE).exists()


def test_a_save_reads_its_layers_under_the_lock_a_switch_takes(sdir):
    """A save racing a switch to BattleLab can't install a white-label brand after the switch:
    the save waits for the lock, then sees the stock edition and is refused."""
    brand_store.set_edition("whitelabel")
    out: dict[str, object] = {}

    def save():
        try:
            brand_store.save(_renamed_doc())
            out["ok"] = True
        except brand.BrandError as e:
            out["error"] = e

    with brand_store._locked(sdir):
        t = threading.Thread(target=save)
        t.start()
        t.join(0.3)
        assert t.is_alive()  # waiting for the lock, before it read any layer
        brand_store._write_edition(sdir, "battlelab")  # a switch committing meanwhile
        brand.install(brand.load())
    t.join(10)
    assert "ok" not in out and isinstance(out["error"], brand.BrandError)
    assert brand.current().edition == brand.BATTLELAB and brand.current().name == "BattleLab"
    assert not (sdir / brand.POINTER).exists()


def test_the_view_says_where_the_edition_comes_from(sdir):
    v = brand_store.edition_state()
    assert v == {
        "edition": "battlelab",
        "source": "default",
        "locked": None,
        "customised": False,
        "renamed": False,
    }
    brand_store.set_edition("whitelabel")
    assert brand_store.edition_state()["customised"] is False
    brand_store.save(_renamed_doc())
    v = brand_store.edition_state()
    assert (v["edition"], v["source"], v["customised"], v["renamed"]) == (
        "whitelabel",
        "setting",
        True,
        True,
    )


# ---- the routes -------------------------------------------------------------------------------


@pytest.fixture
def anyio_backend():
    return "asyncio"


def _client(app, cfg) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="https://testserver",
        headers={"Origin": cfg.origin},
    )


async def _operator(app, cfg) -> httpx.AsyncClient:
    op = _client(app, cfg)
    r = await op.post("/login", data={"username": "marcus", "password": "hunter2"})
    assert r.status_code in (200, 303), r.text
    op.headers["X-CSRF-Token"] = (await op.get("/api/config")).json()["csrf"]
    return op


@pytest.mark.anyio
async def test_the_route_switches_and_config_follows_at_once(auth_cfg, sdir):
    from agent_sessions.main import create_app

    app = create_app(auth_cfg)
    op = await _operator(app, auth_cfg)
    async with contextlib.aclosing(op):
        r = await op.get("/api/brand/edition")
        assert r.status_code == 200 and r.json()["edition"] == "battlelab"
        assert r.headers["cache-control"] == "no-store"
        r = await op.put("/api/brand/edition", json={"edition": "whitelabel"})
        assert r.status_code == 200, r.text
        assert r.json()["edition"]["edition"] == "whitelabel"
        assert r.json()["brand"]["edition"] == "whitelabel"
        cfg = (await op.get("/api/config")).json()
        assert cfg["brand"]["edition"] == "whitelabel" and cfg["brand"]["name"] == "BattleLab"
        assert cfg["brand"]["battlelab_services"] is True
        assert cfg["brand_wizard_due"] is True
        assert (await op.get("/api/brand")).json()["editable"] is True
        r = await op.put("/api/brand/edition", json={"edition": "battlelab"})
        assert r.status_code == 200
        assert (await op.get("/api/config")).json()["brand"]["edition"] == "battlelab"


@pytest.mark.anyio
@pytest.mark.parametrize(
    "body",
    [
        {"edition": "enterprise"},
        {"edition": "whitelabel", "extra": 1},
        {},
        ["whitelabel"],
        "whitelabel",
    ],
)
async def test_the_route_refuses_a_bad_body(auth_cfg, sdir, body):
    from agent_sessions.main import create_app

    app = create_app(auth_cfg)
    op = await _operator(app, auth_cfg)
    async with contextlib.aclosing(op):
        r = await op.put("/api/brand/edition", json=body)
        assert r.status_code == 422
    assert not (sdir / brand.EDITION_FILE).exists()


@pytest.mark.anyio
async def test_the_route_says_why_it_is_locked(auth_cfg, sdir, monkeypatch):
    from agent_sessions.main import create_app

    monkeypatch.setenv(brand.EDITION_ENV, "battlelab")
    app = create_app(auth_cfg)
    op = await _operator(app, auth_cfg)
    async with contextlib.aclosing(op):
        assert (await op.get("/api/brand/edition")).json()["locked"] == "environment"
        r = await op.put("/api/brand/edition", json={"edition": "whitelabel"})
        assert r.status_code == 409 and r.json()["detail"]["locked"] == "environment"
        assert brand.EDITION_ENV in r.json()["detail"]["message"]
    assert not (sdir / brand.EDITION_FILE).exists()


@pytest.mark.anyio
async def test_the_switch_needs_the_login_csrf_and_origin(auth_cfg, sdir):
    from agent_sessions.main import create_app

    app = create_app(auth_cfg)
    async with _client(app, auth_cfg) as anon:
        assert (await anon.get("/api/brand/edition")).status_code == 401
        r = await anon.put("/api/brand/edition", json={"edition": "whitelabel"})
        assert r.status_code in (401, 403)
    op = await _operator(app, auth_cfg)
    async with contextlib.aclosing(op):
        r = await op.put(
            "/api/brand/edition", json={"edition": "whitelabel"}, headers={"X-CSRF-Token": "no"}
        )
        assert r.status_code == 403
        r = await op.put(
            "/api/brand/edition",
            json={"edition": "whitelabel"},
            headers={"Origin": "https://evil.example"},
        )
        assert r.status_code == 403
    assert not (sdir / brand.EDITION_FILE).exists()
    assert brand.current().edition == brand.BATTLELAB


@pytest.mark.anyio
async def test_hq_can_never_switch_the_edition(auth_cfg, sdir):
    """An in-process request (HQ's operations go through ``asgi_call``) is refused even with the
    operator's own cookie, CSRF token and Origin."""
    from agent_sessions.main import create_app

    app = create_app(auth_cfg)
    op = await _operator(app, auth_cfg)
    async with contextlib.aclosing(op):
        cookie = "; ".join(f"{k}={v}" for k, v in op.cookies.items())
        who = asgi_call.Operator(
            headers=(
                (b"cookie", cookie.encode()),
                (b"x-csrf-token", op.headers["X-CSRF-Token"].encode()),
                (b"origin", auth_cfg.origin.encode()),
                (b"host", b"testserver"),
            ),
            scheme="https",
            server=("testserver", 443),
            client=("testclient", 50000),
        )
        r = await asgi_call.call(app, who, "PUT", "/api/brand/edition", {"edition": "whitelabel"})
        assert r.status == 403
    assert not (sdir / brand.EDITION_FILE).exists()


# ---- the relay agent --------------------------------------------------------------------------

_BL_RELAY = "wss://relay.battlelab.superstatus.io/relay/ws"


def _relay_env(tmp_path: Path) -> dict[str, str]:
    (tmp_path / "name").write_text("box")
    (tmp_path / "key").write_text("k" * 32)
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in (brand.EDITION_ENV, brand.BRAND_DIR_ENV, "AGENT_SESSIONS_RELAY_URL")
    }
    env.update(
        AGENT_SESSIONS_RELAY_URL=_BL_RELAY,
        HOMEFREE_CONSOLE_NAME_FILE=str(tmp_path / "name"),
        HOMEFREE_ACCESS_KEY_FILE=str(tmp_path / "key"),
        HOMEFREE_IDENTITY_PATH=str(tmp_path / "id"),
    )
    return env


def test_the_relay_agent_reads_the_edition_from_the_state_dir(sdir, tmp_path):
    from agent_sessions.homefree.__main__ import ConfigError, build_config_from_env

    env = _relay_env(tmp_path)
    assert build_config_from_env(env).relay_url == _BL_RELAY
    brand_store.set_edition("whitelabel")
    assert build_config_from_env(env).relay_url == _BL_RELAY  # unrenamed: still BattleLab's
    brand_store.save(_renamed_doc())
    with pytest.raises(ConfigError, match=r"endpoints\.relay"):
        build_config_from_env(env)  # renamed: never BattleLab's relay
    brand_store.set_edition("battlelab")
    assert build_config_from_env(env).relay_url == _BL_RELAY


def _watch(env, url, stamp, act):
    from agent_sessions.homefree import __main__ as hf

    async def run():
        task = asyncio.create_task(hf._watch_brand(env, url, stamp))
        await asyncio.sleep(0.05)
        await asyncio.to_thread(act)
        return await asyncio.wait_for(task, 5)

    return asyncio.run(run())


def test_the_relay_agent_stops_when_a_rename_takes_its_relay_away(sdir, tmp_path, monkeypatch):
    from agent_sessions.homefree import __main__ as hf

    monkeypatch.setattr(hf, "BRAND_WATCH_S", 0.02)
    env = _relay_env(tmp_path)
    brand_store.set_edition("whitelabel")
    stamp = hf._brand_stamp()
    why = _watch(env, _BL_RELAY, stamp, lambda: brand_store.save(_renamed_doc()))
    assert "no longer allows" in why


def test_the_relay_agent_restarts_when_the_switch_back_changes_its_relay(
    sdir, tmp_path, monkeypatch
):
    from agent_sessions.homefree import __main__ as hf

    monkeypatch.setattr(hf, "BRAND_WATCH_S", 0.02)
    env = _relay_env(tmp_path)
    brand_store.set_edition("whitelabel")
    own = "wss://relay.northwind.example/relay/ws"
    doc = _renamed_doc() | {"endpoints": {"relay": own}}
    brand_store.save(doc)
    assert hf.build_config_from_env(env).relay_url == own
    stamp = hf._brand_stamp()
    why = _watch(env, own, stamp, lambda: brand_store.set_edition("battlelab"))
    assert "another relay" in why


def test_the_relay_agent_keeps_its_connection_when_the_relay_is_unchanged(
    sdir, tmp_path, monkeypatch
):
    from agent_sessions.homefree import __main__ as hf

    monkeypatch.setattr(hf, "BRAND_WATCH_S", 0.02)
    env = _relay_env(tmp_path)
    stamp = hf._brand_stamp()
    with pytest.raises(TimeoutError):
        # White-label on, nothing renamed: the same relay, so the watcher never returns.
        _watch_for(env, _BL_RELAY, stamp, lambda: brand_store.set_edition("whitelabel"), 0.5)
    assert hf._brand_stamp() != stamp  # it did see the change


def _watch_for(env, url, stamp, act, seconds):
    from agent_sessions.homefree import __main__ as hf

    async def run():
        task = asyncio.create_task(hf._watch_brand(env, url, stamp))
        await asyncio.sleep(0.05)
        await asyncio.to_thread(act)
        return await asyncio.wait_for(task, seconds)  # raises TimeoutError while it watches

    return asyncio.run(run())


def test_the_relay_agent_exits_for_a_restart_when_the_brand_moves_its_relay(
    sdir, tmp_path, monkeypatch
):
    from agent_sessions.homefree import __main__ as hf

    async def forever(config):
        await asyncio.Event().wait()

    async def changed(env, url, stamp):
        return "the brand now chooses another relay"

    monkeypatch.setattr(hf, "_run_forever", forever)
    monkeypatch.setattr(hf, "_watch_brand", changed)
    for k, v in _relay_env(tmp_path).items():
        monkeypatch.setenv(k, v)
    with pytest.raises(SystemExit) as e:
        hf.main()
    assert e.value.code == hf.EXIT_BRAND_CHANGED


def test_a_brand_change_stops_every_relay_leg_and_the_reconnect_backoff(sdir, monkeypatch):
    """The reconnect loop (here asleep in its backoff) and every task it started (a relay leg, the
    peer socket) are cancelled before the agent exits: nothing keeps the old relay connection."""
    from agent_sessions.homefree import __main__ as hf

    ended: list[str] = []

    async def leg(name):
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            ended.append(name)
            raise

    async def forever(config):
        asyncio.create_task(leg("session leg"))
        asyncio.create_task(leg("peer socket"))
        await leg("backoff")

    async def changed(env, url, stamp):
        await asyncio.sleep(0.05)
        return "the brand no longer allows this relay"

    monkeypatch.setattr(hf, "_run_forever", forever)
    monkeypatch.setattr(hf, "_watch_brand", changed)
    config = SimpleNamespace(relay_url="wss://relay.example.com/relay/ws")
    why = asyncio.run(hf._supervise(config, {}, ()))
    assert why == "the brand no longer allows this relay"
    assert sorted(ended) == ["backoff", "peer socket", "session leg"]


def test_a_leg_that_ignores_its_cancellation_ends_the_process(sdir, monkeypatch):
    from agent_sessions.homefree import __main__ as hf

    released = asyncio.Event()

    async def stubborn(config):
        while not released.is_set():
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.sleep(0.01)  # swallows every cancellation until released

    async def changed(env, url, stamp):
        return "the brand now chooses another relay"

    class Exited(Exception):
        pass

    exits: list[int] = []

    def fake_exit(code):
        exits.append(code)
        raise Exited

    monkeypatch.setattr(hf, "_run_forever", stubborn)
    monkeypatch.setattr(hf, "_watch_brand", changed)
    monkeypatch.setattr(hf, "STOP_GRACE_S", 0.1)
    monkeypatch.setattr(hf.os, "_exit", fake_exit)
    config = SimpleNamespace(relay_url="wss://relay.example.com/relay/ws")

    async def run():
        try:
            await hf._supervise(config, {}, ())
        except Exited:
            pass
        released.set()  # the real os._exit leaves nothing behind; end the stubborn task here

    asyncio.run(run())
    assert exits == [hf.EXIT_BRAND_CHANGED]
