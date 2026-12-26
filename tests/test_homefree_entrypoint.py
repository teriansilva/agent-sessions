"""Tests for the Home Free agent entrypoint config assembly (no live relay)."""

from pathlib import Path

import pytest

from agent_sessions.homefree.__main__ import ConfigError, build_config_from_env


def test_build_config_from_inline_env():
    env = {
        "AGENT_SESSIONS_RELAY_URL": "wss://relay.example/relay/ws",
        "HOMEFREE_CONSOLE_NAME": "viper-8231",
        "HOMEFREE_ACCESS_KEY": "abcdef0123456789abcdef0123456789",
        "HOMEFREE_IDENTITY_PATH": "/tmp/homefree/identity",
    }
    cfg = build_config_from_env(env)
    assert cfg.relay_url == "wss://relay.example/relay/ws"
    assert cfg.console_name == "viper-8231"
    assert cfg.access_key == "abcdef0123456789abcdef0123456789"
    assert cfg.identity_path == Path("/tmp/homefree/identity")


def _base_env(**extra):
    return {
        "AGENT_SESSIONS_RELAY_URL": "wss://relay.example/relay/ws",
        "HOMEFREE_CONSOLE_NAME": "viper-8231",
        "HOMEFREE_ACCESS_KEY": "abcdef0123456789abcdef0123456789",
        "HOMEFREE_IDENTITY_PATH": "/tmp/homefree/identity",
        **extra,
    }


def test_app_mode_refuses_viewers_without_app_port():
    # No HOMEFREE_APP_PORT -> app_port None -> viewer sessions are refused.
    cfg = build_config_from_env(_base_env())
    assert cfg.app_port is None
    assert cfg.app_host == "127.0.0.1"


def test_app_port_enables_app_mode_with_defaults():
    cfg = build_config_from_env(_base_env(HOMEFREE_APP_PORT="8765"))
    assert cfg.app_port == 8765
    assert cfg.app_host == "127.0.0.1"  # loopback by default
    assert cfg.app_origin is None


def test_app_host_and_origin_parsed():
    cfg = build_config_from_env(
        _base_env(
            HOMEFREE_APP_PORT="3402",
            HOMEFREE_APP_HOST="127.0.0.1",
            HOMEFREE_APP_ORIGIN="http://127.0.0.1:3402",
        )
    )
    assert cfg.app_port == 3402
    assert cfg.app_origin == "http://127.0.0.1:3402"


@pytest.mark.parametrize("bad", ["notaport", "80x", ""])
def test_invalid_app_port_non_integer(bad):
    # "" → treated as unset (fail-closed); non-numeric → ConfigError.
    if bad == "":
        assert build_config_from_env(_base_env(HOMEFREE_APP_PORT=bad)).app_port is None
    else:
        with pytest.raises(ConfigError):
            build_config_from_env(_base_env(HOMEFREE_APP_PORT=bad))


@pytest.mark.parametrize("bad", ["0", "65536", "99999"])
def test_app_port_out_of_range(bad):
    with pytest.raises(ConfigError):
        build_config_from_env(_base_env(HOMEFREE_APP_PORT=bad))


def test_file_values_preferred_and_stripped(tmp_path):
    (tmp_path / "name").write_text("falcon-4412\n")
    (tmp_path / "key").write_text("  deadbeefdeadbeefdeadbeefdeadbeef  \n")
    env = {
        "AGENT_SESSIONS_RELAY_URL": "wss://r/relay/ws",
        "HOMEFREE_CONSOLE_NAME_FILE": str(tmp_path / "name"),
        "HOMEFREE_ACCESS_KEY_FILE": str(tmp_path / "key"),
        # inline values are ignored when *_FILE is present
        "HOMEFREE_CONSOLE_NAME": "ignored",
        "HOMEFREE_ACCESS_KEY": "ignored",
        "HOMEFREE_IDENTITY_PATH": str(tmp_path / "identity"),
    }
    cfg = build_config_from_env(env)
    assert cfg.console_name == "falcon-4412"
    assert cfg.access_key == "deadbeefdeadbeefdeadbeefdeadbeef"


@pytest.mark.parametrize(
    "missing",
    [
        "AGENT_SESSIONS_RELAY_URL",
        "HOMEFREE_CONSOLE_NAME",
        "HOMEFREE_ACCESS_KEY",
        "HOMEFREE_IDENTITY_PATH",
    ],
)
def test_missing_required_config_raises(missing):
    env = {
        "AGENT_SESSIONS_RELAY_URL": "wss://r/relay/ws",
        "HOMEFREE_CONSOLE_NAME": "viper-8231",
        "HOMEFREE_ACCESS_KEY": "abcdef0123456789abcdef0123456789",
        "HOMEFREE_IDENTITY_PATH": "/tmp/id",
    }
    del env[missing]
    with pytest.raises(ConfigError):
        build_config_from_env(env)


# --- #2551 W0: a renamed white-label instance never dials BattleLab's relay ------------------

_BL_RELAY = "wss://relay.battlelab.superstatus.io/relay/ws"
_RENAMED_TOML = (
    'id = "northwind"\nname = "Northwind Ops"\n'
    '[links]\nsource_url = "https://git.northwind.example/ops"\n'
)


@pytest.fixture
def renamed_env(tmp_path):
    pack = tmp_path / "pack"
    pack.mkdir(mode=0o700)
    (pack / "brand.toml").write_text(_RENAMED_TOML, encoding="utf-8")
    return {"AGENT_SESSIONS_EDITION": "whitelabel", "AGENT_SESSIONS_BRAND_DIR": str(pack)}


def test_renamed_instance_refuses_battlelabs_relay(renamed_env):
    with pytest.raises(ConfigError, match="your own relay"):
        build_config_from_env(_base_env(AGENT_SESSIONS_RELAY_URL=_BL_RELAY, **renamed_env))


def test_renamed_instance_uses_its_own_relay(renamed_env):
    cfg = build_config_from_env(_base_env(**renamed_env))
    assert cfg.relay_url == "wss://relay.example/relay/ws"


def test_stock_and_unrenamed_whitelabel_keep_battlelabs_relay():
    stock = _base_env(AGENT_SESSIONS_RELAY_URL=_BL_RELAY)
    assert build_config_from_env(stock).relay_url == _BL_RELAY
    wl = _base_env(AGENT_SESSIONS_RELAY_URL=_BL_RELAY, AGENT_SESSIONS_EDITION="whitelabel")
    assert build_config_from_env(wl).relay_url == _BL_RELAY


def test_a_brand_that_does_not_load_refuses_rather_than_falling_back(tmp_path):
    bad = tmp_path / "bad"
    bad.mkdir(mode=0o700)
    (bad / "brand.toml").write_text('nonsense = "x"\n', encoding="utf-8")
    env = _base_env(AGENT_SESSIONS_EDITION="whitelabel", AGENT_SESSIONS_BRAND_DIR=str(bad))
    with pytest.raises(ConfigError):
        build_config_from_env(env)


# --- #2551 W6: the brand's own relay ----------------------------------------------------------

_NW_RELAY = "wss://relay.northwind.example/relay/ws"


@pytest.fixture
def relay_brand_env(tmp_path):
    pack = tmp_path / "relay-pack"
    pack.mkdir(mode=0o700)
    (pack / "brand.toml").write_text(
        _RENAMED_TOML + f'[endpoints]\nrelay = "{_NW_RELAY}"\n', encoding="utf-8"
    )
    return {"AGENT_SESSIONS_EDITION": "whitelabel", "AGENT_SESSIONS_BRAND_DIR": str(pack)}


def test_the_brands_relay_replaces_the_installers_battlelab_default(relay_brand_env):
    env = _base_env(AGENT_SESSIONS_RELAY_URL=_BL_RELAY, **relay_brand_env)
    assert build_config_from_env(env).relay_url == _NW_RELAY


def test_the_brands_relay_is_used_when_the_unit_names_none(relay_brand_env):
    env = _base_env(**relay_brand_env)
    del env["AGENT_SESSIONS_RELAY_URL"]
    assert build_config_from_env(env).relay_url == _NW_RELAY


def test_an_operators_own_relay_still_wins_over_the_brands(relay_brand_env):
    env = _base_env(**relay_brand_env)  # wss://relay.example/relay/ws, the install's own choice
    assert build_config_from_env(env).relay_url == "wss://relay.example/relay/ws"


def test_a_renamed_instance_without_any_relay_names_the_field(renamed_env):
    env = _base_env(**renamed_env)
    del env["AGENT_SESSIONS_RELAY_URL"]
    with pytest.raises(ConfigError, match=r"endpoints\.relay"):
        build_config_from_env(env)
    with pytest.raises(ConfigError, match=r"endpoints\.relay"):
        build_config_from_env(_base_env(AGENT_SESSIONS_RELAY_URL=_BL_RELAY, **renamed_env))


def test_a_brand_naming_battlelabs_relay_is_refused_at_load(tmp_path):
    pack = tmp_path / "bl-pack"
    pack.mkdir(mode=0o700)
    (pack / "brand.toml").write_text(
        _RENAMED_TOML + f'[endpoints]\nrelay = "{_BL_RELAY}"\n', encoding="utf-8"
    )
    env = _base_env(AGENT_SESSIONS_EDITION="whitelabel", AGENT_SESSIONS_BRAND_DIR=str(pack))
    with pytest.raises(ConfigError, match=r"endpoints\.relay"):
        build_config_from_env(env)
