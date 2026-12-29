"""`install.sh --whitelabel [--brand-dir]` (#2551 W7).

Every test runs the installer's real ``main`` (sourced from install.sh, nothing re-implemented) in
a disposable world: its own ``HOME`` with ``XDG_CONFIG_HOME`` / ``XDG_STATE_HOME`` /
``XDG_DATA_HOME``, a temp ``AGENT_SESSIONS_HOME``, and ``systemctl`` stubbed on ``PATH``, so both
unit renderers (the app's and the relay agent's) write real files there and never the host's.
Only the slow, networked steps are replaced: the prerequisites, the git clone and the build. The
fake release's ``venv/bin/python`` runs this checkout's code, so the pack check is the production
loader (``python -m agent_sessions.brand check``), exactly as a real release runs it.

Ownership a test can't create (another user's file, a root-owned pack) is reported to the loader
by a ``sitecustomize`` that rewrites ``st_uid``/``st_mode`` for named paths, the same way
``tests/test_brand_endpoints.py`` feeds the loader fake ``stat`` results.
"""

from __future__ import annotations

import os
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path

import pytest

from agent_sessions import envfile

REPO = Path(__file__).resolve().parents[1]
INSTALL_SH = REPO / "install.sh"
SAMPLE = REPO / "docs" / "whitelabel" / "example-pack"

_FAKE_STAT = """
import os, stat as _st
_spec = os.environ.get("W7_FAKE_OWNER", "")
_rules = [r.rsplit("=", 1) for r in _spec.split(";") if r]
if _rules:
    def _wrap(real):
        def fake(path, *a, **k):
            st = real(path, *a, **k)
            p = os.fsdecode(path) if not isinstance(path, int) else ""
            for prefix, uid in _rules:
                if p == prefix or p.startswith(prefix.rstrip("/") + "/"):
                    v = list(st)
                    v[_st.ST_UID] = int(uid)
                    return os.stat_result(v)
            return st
        return fake
    os.stat = _wrap(os.stat)
    os.lstat = _wrap(os.lstat)
"""


def _key(seed: int = 0) -> str:
    import base64

    k = b"ssh-ed25519"
    blob = len(k).to_bytes(4, "big") + k + (32).to_bytes(4, "big") + bytes([seed]) * 32
    return f"ssh-ed25519 {base64.b64encode(blob).decode()}"


class World:
    """A disposable host: HOME, XDG dirs, the install prefix, a stubbed systemctl."""

    def __init__(self, root: Path):
        self.root = root
        self.home = root / "home"
        self.prefix = root / "prefix"
        self.cfg = self.home / ".config"
        self.bin = root / "bin"
        for d in (self.cfg, self.home / ".local/state", self.home / ".local/share", self.bin):
            d.mkdir(parents=True, exist_ok=True)
        self.calls = root / "systemctl.log"
        stub = self.bin / "systemctl"
        stub.write_text(
            "#!/bin/sh\n"
            f'printf "%s\\n" "$*" >> "{self.calls}"\n'
            'for a in "$@"; do [ "$a" = is-enabled ] && exit 1; done\n'
            # W7_SYSTEMCTL_FAIL=<verb> makes that verb fail, as a manager that refuses it would.
            'for a in "$@"; do [ -n "${W7_SYSTEMCTL_FAIL:-}" ] && [ "$a" = "$W7_SYSTEMCTL_FAIL" ]'
            " && exit 1; done\n"
            "exit 0\n"
        )
        stub.chmod(0o755)
        site = root / "site"
        site.mkdir()
        (site / "sitecustomize.py").write_text(_FAKE_STAT)
        self.site = site
        src = INSTALL_SH.read_text()
        assert src.count('\nmain "$@"\n') == 1
        (root / "install_src.sh").write_text(src.replace('\nmain "$@"\n', "\n:\n"))
        # The installer, with only the networked/slow steps replaced: no prerequisites, and a
        # "build" that lays out a release whose venv runs this checkout's Python.
        (root / "driver.sh").write_text(
            f'. "{root}/install_src.sh"\n'
            "ensure_prereqs() { :; }\n"
            "resolve_ref() { echo v0.0.0-test; }\n"
            "_healthcheck() { return 0; }\n"
            "build_release() {\n"
            '  mkdir -p "$RELEASES"\n'
            '  _n=$(( $(cat "$PREFIX/.fake-n" 2>/dev/null || echo 0) + 1 ))\n'
            '  echo "$_n" > "$PREFIX/.fake-n"\n'
            '  rel="$RELEASES/20990101-$(printf %06d "$_n")-fake"\n'
            '  mkdir -p "$rel/venv/bin" "$rel/src/docs"\n'
            f'  printf \'#!/bin/sh\\nexec "%s" "$@"\\n\' "{sys.executable}"'
            ' > "$rel/venv/bin/python"\n'
            "  printf '#!/bin/sh\\n[ \"$1\" = version ] && echo 0.0.0-test\\nexit 0\\n'"
            ' > "$rel/venv/bin/agent-sessions"\n'
            '  chmod +x "$rel/venv/bin/python" "$rel/venv/bin/agent-sessions"\n'
            "}\n"
            'main "$@"\n'
        )

    @property
    def env_file(self) -> Path:
        return self.prefix / "env"

    @property
    def unit(self) -> Path:
        return self.cfg / "systemd/user/agent-sessions.service"

    @property
    def relay_unit(self) -> Path:
        return self.cfg / "systemd/user/agent-sessions-homefree.service"

    @property
    def current(self) -> Path:
        return self.prefix / "current"

    def run(self, *args: str, fake_owner: str = "", **extra: str) -> subprocess.CompletedProcess:
        env = {k: v for k, v in os.environ.items() if not k.startswith(("AGENT_SESSIONS_", "XDG_"))}
        env.update(
            {
                "HOME": str(self.home),
                "XDG_CONFIG_HOME": str(self.cfg),
                "XDG_STATE_HOME": str(self.home / ".local/state"),
                "XDG_DATA_HOME": str(self.home / ".local/share"),
                "AGENT_SESSIONS_HOME": str(self.prefix),
                "AGENT_SESSIONS_ASSUME_YES": "1",
                "PATH": f"{self.bin}:{os.environ['PATH']}",
                "PYTHONPATH": str(self.site),
                "W7_FAKE_OWNER": fake_owner,
            }
        )
        env.update(extra)
        return subprocess.run(
            ["sh", str(self.root / "driver.sh"), *args],
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=170,
        )

    def snapshot(self) -> dict[str, object]:
        def read(p: Path) -> bytes | None:
            return p.read_bytes() if p.exists() else None

        return {
            "env": read(self.env_file),
            "unit": read(self.unit),
            "relay": read(self.relay_unit),
            "current": os.readlink(self.current) if self.current.is_symlink() else None,
            "releases": sorted(os.listdir(self.prefix / "releases"))
            if (self.prefix / "releases").exists()
            else [],
        }


@pytest.fixture
def world(tmp_path):
    w = World(tmp_path / "w")
    yield w
    for p in [tmp_path, *tmp_path.rglob("*")]:  # read-only fixtures must still be removable
        if p.is_dir() and not p.is_symlink():
            p.chmod(0o700)


def _pack(root: Path, toml: str | None = None, *, trust: bool = False) -> Path:
    """The Northwind sample as an operator installs it (mode 0700/0600), optionally with a
    release-signer trust root, or with its brand.toml replaced."""
    shutil.copytree(SAMPLE, root)
    for p in [root, *root.rglob("*")]:
        p.chmod(0o700 if p.is_dir() else 0o600)
    if toml is not None:  # another brand: the sample's contacts and their media go
        (root / "brand.toml").write_text(toml, encoding="utf-8")
        shutil.rmtree(root / "hq")
    if trust:
        (root / "trust").mkdir(mode=0o700)
        (root / "trust/release-signers").write_text(f"release@northwind {_key()}\n")
        (root / "trust/release-signers").chmod(0o600)
    return root


def _renamed(name: str) -> str:
    esc = name.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")
    return f'id = "nw"\nname = "{esc}"\n[links]\nsource_url = "https://git.acme.test/deck"\n'


# --- decoders: what systemd and the shell read back -----------------------------------------


def _sh_env_value(raw: str) -> str:
    """POSIX sh's reading of one env-file value (systemd's EnvironmentFile= double-quote rules
    are the same subset: \\ " $ ` escaped)."""
    r = subprocess.run(
        ["sh", "-c", 'eval "X=$1"; printf %s "$X"', "_", raw], capture_output=True, text=True
    )
    assert r.returncode == 0, r.stderr
    return r.stdout


def _env_lines(text: str, key: str) -> list[str]:
    return [ln.split("=", 1)[1] for ln in text.splitlines() if ln.startswith(f"{key}=")]


def _unit_environment(unit: str, key: str) -> list[str]:
    """systemd's reading of ``Environment=`` lines: specifiers (%%), then one quoted word with C
    escapes."""
    out = []
    for ln in unit.splitlines():
        if not ln.startswith("Environment="):
            continue
        v = ln.removeprefix("Environment=").replace("%%", "\0")
        assert "%" not in v, f"an unescaped specifier in {ln!r}"
        v = v.replace("\0", "%")
        if v.startswith('"'):
            assert v.endswith('"') and len(v) >= 2, ln
            v = re.sub(r"\\(.)", r"\1", v[1:-1])
        k, _, val = v.partition("=")
        if k == key:
            out.append(val)
    return out


def _description(unit: str) -> str:
    line = next(ln for ln in unit.splitlines() if ln.startswith("Description="))
    v = line.removeprefix("Description=")
    assert not v.endswith("\\"), "a trailing backslash continues the line"
    assert "%" not in v.replace("%%", ""), "an unescaped specifier"
    return v.replace("%%", "%")


# --- the paths ------------------------------------------------------------------------------


def test_help_documents_the_switch(world):
    r = world.run("--help")
    assert r.returncode == 0
    assert "--whitelabel" in r.stdout and "--brand-dir <folder>" in r.stdout
    assert "Licence duties" in r.stdout
    # Not the only way any more (#2858): the edition can be switched in the app.
    assert "Settings -> About -> Edition" in r.stdout
    assert not world.prefix.exists()  # --help installs nothing
    r = world.run("--whitelable")
    assert r.returncode != 0 and "unknown option '--whitelable'" in r.stderr


def test_a_fresh_whitelabel_install_with_a_pack(world, tmp_path):
    pack = _pack(tmp_path / "northwind")
    r = world.run("--whitelabel", "--brand-dir", str(pack), AGENT_SESSIONS_REMOTE="stream")
    assert r.returncode == 0, r.stderr
    env = world.env_file.read_text()
    assert _env_lines(env, "AGENT_SESSIONS_EDITION") == ["whitelabel"]
    assert [envfile.decode(v) for v in _env_lines(env, "AGENT_SESSIONS_BRAND_DIR")] == [str(pack)]
    unit = world.unit.read_text()
    assert _description(unit) == "Northwind Ops"
    assert f"EnvironmentFile={world.env_file}\n" in unit
    relay = world.relay_unit.read_text()
    assert _description(relay) == "Northwind Ops relay agent"
    assert _unit_environment(relay, "AGENT_SESSIONS_EDITION") == ["whitelabel"]
    assert _unit_environment(relay, "AGENT_SESSIONS_BRAND_DIR") == [str(pack)]
    # The installer's own words name the brand, the sample's addresses, and the licence duty.
    assert "Northwind Ops 0.0.0-test installed." in r.stdout
    assert "links.source_url points at git.northwind.example" in r.stdout
    assert f"{world.current}/src/docs/whitelabel.md" in r.stdout and "Licence duties" in r.stdout


def test_a_fresh_whitelabel_install_without_a_pack(world):
    r = world.run("--whitelabel", AGENT_SESSIONS_REMOTE="stream")
    assert r.returncode == 0, r.stderr
    env = world.env_file.read_text()
    assert _env_lines(env, "AGENT_SESSIONS_EDITION") == ["whitelabel"]
    assert _env_lines(env, "AGENT_SESSIONS_BRAND_DIR") == []
    relay = world.relay_unit.read_text()
    assert _unit_environment(relay, "AGENT_SESSIONS_EDITION") == ["whitelabel"]
    assert _unit_environment(relay, "AGENT_SESSIONS_BRAND_DIR") == []
    assert "Settings -> Brand" in r.stdout


def test_a_stock_install_and_upgrade_leave_the_edition_alone(world):
    r = world.run(AGENT_SESSIONS_REMOTE="stream")
    assert r.returncode == 0, r.stderr
    first = world.snapshot()
    r = world.run()
    assert r.returncode == 0, r.stderr
    env = world.env_file.read_text()
    assert "AGENT_SESSIONS_EDITION" not in env and "AGENT_SESSIONS_BRAND_DIR" not in env
    assert world.env_file.read_bytes() == first["env"]
    assert _description(world.unit.read_text()) == "agent-sessions"
    relay = world.relay_unit.read_text()
    assert world.relay_unit.read_bytes() == first["relay"]
    assert _description(relay) == "agent-sessions Home Free relay agent"
    assert "AGENT_SESSIONS_EDITION" not in relay
    assert "agent-sessions 0.0.0-test installed." in r.stdout
    assert "White-label" not in r.stdout


def test_a_whitelabel_upgrade_keeps_the_edition_and_the_pack(world, tmp_path):
    pack = _pack(tmp_path / "my brand $pack")  # a path the env file has to quote
    assert (
        world.run(
            "--whitelabel", "--brand-dir", str(pack), AGENT_SESSIONS_REMOTE="stream"
        ).returncode
        == 0
    )
    first = world.snapshot()
    r = world.run()  # a plain upgrade: no flag, no variable
    assert r.returncode == 0, r.stderr
    after = world.snapshot()
    assert after["env"] == first["env"]
    assert after["relay"] == first["relay"]
    assert after["unit"] == first["unit"]
    assert after["current"] != first["current"]  # it did upgrade
    env = world.env_file.read_text()
    assert _env_lines(env, "AGENT_SESSIONS_EDITION") == ["whitelabel"]
    assert [_sh_env_value(v) for v in _env_lines(env, "AGENT_SESSIONS_BRAND_DIR")] == [str(pack)]
    assert "Northwind Ops 0.0.0-test installed." in r.stdout
    # Re-setting Home Free renders the relay unit again from the env file: still the brand.
    r = world.run(AGENT_SESSIONS_REMOTE="stream")
    assert r.returncode == 0, r.stderr
    assert _unit_environment(world.relay_unit.read_text(), "AGENT_SESSIONS_BRAND_DIR") == [
        str(pack)
    ]


def test_switching_a_stock_install_updates_its_relay_unit_and_keeps_its_relay(world, tmp_path):
    relay = "wss://relay.acme.test/relay/ws"
    assert world.run(AGENT_SESSIONS_REMOTE="stream", AGENT_SESSIONS_RELAY_URL=relay).returncode == 0
    pack = _pack(tmp_path / "northwind")
    r = world.run("--whitelabel", f"--brand-dir={pack}")
    assert r.returncode == 0, r.stderr
    unit = world.relay_unit.read_text()
    assert _unit_environment(unit, "AGENT_SESSIONS_EDITION") == ["whitelabel"]
    assert _unit_environment(unit, "AGENT_SESSIONS_BRAND_DIR") == [str(pack)]
    assert _unit_environment(unit, "AGENT_SESSIONS_RELAY_URL") == [relay]
    assert _description(unit) == "Northwind Ops relay agent"
    assert "daemon-reload" in world.calls.read_text()


def test_a_relay_restart_that_fails_is_reported_and_retried_by_the_next_run(world, tmp_path):
    """The agent reads its unit once at start: a rewritten file it was not restarted onto is a
    partial install, said so, and owed a restart that a later run makes even though the file
    already matches."""
    assert world.run(AGENT_SESSIONS_REMOTE="stream").returncode == 0
    pending = world.prefix / "homefree" / ".unit-refresh-pending"
    pack = _pack(tmp_path / "northwind")
    world.calls.unlink()
    r = world.run("--whitelabel", f"--brand-dir={pack}", W7_SYSTEMCTL_FAIL="try-restart")
    assert r.returncode != 0
    assert "Northwind Ops 0.0.0-test installed." in r.stdout
    assert "relay agent has NOT taken the new edition and brand" in r.stderr
    assert "restarting agent-sessions-homefree.service failed" in r.stderr
    relay = world.relay_unit.read_text()
    assert _unit_environment(relay, "AGENT_SESSIONS_EDITION") == ["whitelabel"]
    assert pending.exists()
    # The next run finds the unit already current and still restarts the agent onto it.
    world.calls.unlink()
    r = world.run()
    assert r.returncode == 0, r.stderr
    assert "retrying the relay agent restart" in r.stdout
    assert "try-restart agent-sessions-homefree.service" in world.calls.read_text()
    assert not pending.exists()
    # Settled: a plain run after that owes the relay nothing.
    world.calls.unlink()
    assert world.run().returncode == 0
    assert "try-restart" not in world.calls.read_text()


def test_a_relay_unit_that_did_not_change_is_not_restarted(world):
    assert world.run(AGENT_SESSIONS_REMOTE="stream").returncode == 0
    world.calls.unlink()
    assert world.run().returncode == 0
    assert "try-restart" not in world.calls.read_text()
    assert not (world.prefix / "homefree" / ".unit-refresh-pending").exists()


def test_no_service_skips_the_app_unit_but_keeps_the_edition(world, tmp_path):
    pack = _pack(tmp_path / "northwind")
    r = world.run("--whitelabel", "--brand-dir", str(pack), AGENT_SESSIONS_NO_SERVICE="1")
    assert r.returncode == 0, r.stderr
    assert not world.unit.exists() and not world.relay_unit.exists()
    assert _env_lines(world.env_file.read_text(), "AGENT_SESSIONS_EDITION") == ["whitelabel"]
    assert not world.calls.exists()


def test_a_relative_brand_dir_flag_is_taken_from_the_working_directory(world, tmp_path):
    _pack(tmp_path / "northwind")
    r = subprocess.run(
        [
            "sh",
            "-c",
            f'cd "{tmp_path}" && exec sh "{world.root}/driver.sh"'
            " --whitelabel --brand-dir northwind",
        ],
        env={
            **{
                k: v for k, v in os.environ.items() if not k.startswith(("AGENT_SESSIONS_", "XDG_"))
            },
            "HOME": str(world.home),
            "XDG_CONFIG_HOME": str(world.cfg),
            "AGENT_SESSIONS_HOME": str(world.prefix),
            "AGENT_SESSIONS_NO_SERVICE": "1",
            "AGENT_SESSIONS_ASSUME_YES": "1",
        },
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=170,
    )
    assert r.returncode == 0, r.stderr
    dirs = _env_lines(world.env_file.read_text(), "AGENT_SESSIONS_BRAND_DIR")
    assert dirs == [str(tmp_path / "northwind")]


# --- a refused pack changes nothing ---------------------------------------------------------


def _installed(world: World, tmp_path: Path) -> dict[str, object]:
    """A running white-label install (app unit, relay unit, env, current) to upgrade from."""
    good = _pack(tmp_path / "installed")
    r = world.run("--whitelabel", "--brand-dir", str(good), AGENT_SESSIONS_REMOTE="stream")
    assert r.returncode == 0, r.stderr
    snap = world.snapshot()
    assert all(snap[k] is not None for k in ("env", "unit", "relay", "current"))
    return snap


def _make_bad(kind: str, tmp_path: Path) -> tuple[Path, str, str]:
    """A pack the loader refuses, the field it names, and the fake owner rule it needs."""
    root = tmp_path / f"bad-{kind}"
    if kind == "invalid-field":
        return _pack(root, _renamed("x" * 49)), "name", ""
    if kind == "name-with-a-newline":
        return _pack(root, _renamed("North\nwind")), "name", ""
    if kind == "name-with-angle-brackets":
        return _pack(root, _renamed("<b>Northwind</b>")), "name", ""
    if kind == "writable-trust-file":
        p = _pack(root, trust=True)
        (p / "trust/release-signers").chmod(0o620)
        return p, "trust/release-signers", ""
    if kind == "world-writable-trust-folder":
        p = _pack(root, trust=True)
        (p / "trust").chmod(0o707)
        return p, "trust", ""
    if kind == "group-writable-pack-folder":
        p = _pack(root, trust=True)
        p.chmod(0o770)
        return p, "pack", ""
    if kind == "trust-file-of-another-user":
        p = _pack(root, trust=True)
        return p, "trust/release-signers", f"{p}/trust/release-signers=4242"
    if kind == "pack-of-another-user":
        p = _pack(root)
        return p, "pack", f"{p}=4242"
    if kind == "symlink-in-the-pack":
        p = _pack(root)
        (p / "kit/mark.svg").unlink()
        (p / "kit/mark.svg").symlink_to(SAMPLE / "kit/mark.svg")
        return p, "pack", ""
    if kind == "symlinked-trust-file":
        p = _pack(root, trust=True)
        real = tmp_path / "signers"
        (p / "trust/release-signers").rename(real)
        (p / "trust/release-signers").symlink_to(real)
        return p, "pack", ""
    raise AssertionError(kind)


_BAD = [
    "invalid-field",
    "name-with-a-newline",
    "name-with-angle-brackets",
    "writable-trust-file",
    "world-writable-trust-folder",
    "group-writable-pack-folder",
    "trust-file-of-another-user",
    "pack-of-another-user",
    "symlink-in-the-pack",
    "symlinked-trust-file",
]


@pytest.mark.parametrize("kind", _BAD)
def test_a_refused_pack_changes_nothing_and_names_the_field(world, tmp_path, kind):
    before = _installed(world, tmp_path)
    bad, field, owner = _make_bad(kind, tmp_path)
    r = world.run("--brand-dir", str(bad), fake_owner=owner)
    assert r.returncode != 0
    assert f"was refused: {field}:" in r.stderr, r.stderr
    assert "Nothing was changed" in r.stderr
    assert world.snapshot() == before  # env, app unit, relay unit, `current`, no half release


def test_a_refused_fresh_install_writes_nothing(world, tmp_path):
    bad, field, _ = _make_bad("invalid-field", tmp_path)
    r = world.run("--whitelabel", "--brand-dir", str(bad), AGENT_SESSIONS_REMOTE="stream")
    assert r.returncode != 0 and f"was refused: {field}:" in r.stderr
    assert world.snapshot() == {
        "env": None,
        "unit": None,
        "relay": None,
        "current": None,
        "releases": [],
    }


def test_an_upgrade_the_new_loader_refuses_keeps_the_running_release(world, tmp_path):
    before = _installed(world, tmp_path)
    pack = Path(envfile.get(world.env_file, "AGENT_SESSIONS_BRAND_DIR") or "")
    (pack / "brand.toml").write_text(_renamed("y" * 60))  # tightened, or edited badly
    r = world.run()
    assert r.returncode != 0 and "was refused: name:" in r.stderr
    assert world.snapshot() == before


def test_a_pack_folder_the_env_file_cant_carry_is_refused_before_any_write(world, tmp_path):
    before = _installed(world, tmp_path)
    odd = _pack(tmp_path / "north\nwind")
    r = world.run("--brand-dir", str(odd))
    assert r.returncode != 0 and "control character" in r.stderr
    assert world.snapshot() == before
    edge = _pack(tmp_path / "northwind ")
    r = world.run("--brand-dir", str(edge))
    assert r.returncode != 0 and "begin or end with a space" in r.stderr
    assert world.snapshot() == before


def test_a_pack_without_the_whitelabel_edition_is_refused(world, tmp_path):
    pack = _pack(tmp_path / "northwind")
    r = world.run("--brand-dir", str(pack))
    assert r.returncode != 0 and "needs the white-label edition" in r.stderr
    assert not world.env_file.exists()


# --- what the loader accepts is installed ---------------------------------------------------


def test_a_service_user_pack_that_no_one_else_can_write_is_accepted(world, tmp_path):
    pack = _pack(tmp_path / "northwind", trust=True)  # 0700 / 0600, owned by the test's user
    r = world.run("--whitelabel", "--brand-dir", str(pack))
    assert r.returncode == 0, r.stderr


def test_a_root_owned_read_only_pack_is_accepted(world, tmp_path):
    pack = _pack(tmp_path / "northwind", trust=True)
    for p in [pack, *pack.rglob("*")]:
        p.chmod(0o555 if p.is_dir() else 0o444)
    r = world.run("--whitelabel", "--brand-dir", str(pack), fake_owner=f"{pack}=0")
    assert r.returncode == 0, r.stderr


_ODD_DIRS = [
    "brand pack",
    'brand "quoted" pack',
    "brand $HOME pack",
    "brand 100% pack",
    "-brand",
    "brand `x` \\ 'pack'",
]


@pytest.mark.parametrize("name", _ODD_DIRS)
def test_a_pack_path_round_trips_through_the_env_file_and_the_relay_unit(world, tmp_path, name):
    pack = _pack(tmp_path / name)
    r = world.run("--whitelabel", "--brand-dir", str(pack), AGENT_SESSIONS_REMOTE="stream")
    assert r.returncode == 0, r.stderr
    raw = _env_lines(world.env_file.read_text(), "AGENT_SESSIONS_BRAND_DIR")
    assert len(raw) == 1
    assert _sh_env_value(raw[0]) == str(pack)  # systemd's EnvironmentFile= subset
    assert envfile.decode(raw[0]) == str(pack)  # the app's own reader (doctor)
    unit = world.relay_unit.read_text()
    assert _unit_environment(unit, "AGENT_SESSIONS_BRAND_DIR") == [str(pack)]
    # And the installer reads its own writing back: an upgrade keeps exactly this folder.
    assert world.run().returncode == 0
    assert _env_lines(world.env_file.read_text(), "AGENT_SESSIONS_BRAND_DIR") == raw


#: Names the loader accepts: each is carried into Description= exactly, or not at all.
_FUZZ_NAMES = [
    'North "wind"',
    "North'wind",
    "Northwind $HOME",
    "Northwind 100% ops",
    "%n%h Northwind",
    "-Northwind",
    "Nörthwind Öps €",
    "Northwind \\",  # a trailing backslash: the unit parser would continue the line
]


@pytest.mark.parametrize("name", _FUZZ_NAMES)
def test_a_name_the_loader_accepts_is_described_exactly_or_not_at_all(world, tmp_path, name):
    pack = _pack(tmp_path / "northwind", _renamed(name))
    r = world.run("--whitelabel", "--brand-dir", str(pack), AGENT_SESSIONS_REMOTE="stream")
    assert r.returncode == 0, r.stderr
    app, relay = _description(world.unit.read_text()), _description(world.relay_unit.read_text())
    if name.endswith("\\"):
        assert app == "agent-sessions"
        assert relay == "agent-sessions Home Free relay agent"
        assert "keep the stock one" in r.stdout
    else:
        assert app == name
        assert relay == f"{name} relay agent"
    # The pack stays exactly what the loader reads, whatever the description did.
    assert [
        envfile.decode(v)
        for v in _env_lines(world.env_file.read_text(), "AGENT_SESSIONS_BRAND_DIR")
    ] == [str(pack)]
    assert f"{name} 0.0.0-test installed." in r.stdout


# --- doctor ---------------------------------------------------------------------------------


def _doctor(env_file: Path, home: Path) -> str:
    env = {k: v for k, v in os.environ.items() if not k.startswith("AGENT_SESSIONS_")}
    env.update({"HOME": str(home), "AGENT_SESSIONS_BRAND_STATE": str(home / "state")})
    r = subprocess.run(
        [sys.executable, "-m", "agent_sessions.cli", "doctor", "--dry-run", "--env", str(env_file)],
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
    )
    assert r.returncode == 0, r.stderr
    return r.stdout


def test_doctor_names_a_renamed_brand_from_the_env_file(tmp_path):
    pack = _pack(tmp_path / "my brand")
    envf = tmp_path / "env"
    quoted = '"' + str(pack).replace("\\", "\\\\").replace('"', '\\"') + '"'
    envf.write_text(f"AGENT_SESSIONS_EDITION=whitelabel\nAGENT_SESSIONS_BRAND_DIR={quoted}\n")
    out = _doctor(envf, tmp_path / "home")
    assert out.splitlines()[0] == "Northwind Ops: the agent CLIs on this machine"


def test_doctor_of_a_stock_install_speaks_as_before(tmp_path):
    envf = tmp_path / "env"
    envf.write_text("AGENT_SESSIONS_PORT=8765\n")
    out = _doctor(envf, tmp_path / "home")
    assert "the agent CLIs on this machine" not in out


def test_the_env_file_reader_decodes_what_the_installer_writes():
    assert envfile.decode('"a \\"b\\" \\$c \\`d\\` \\\\e"') == 'a "b" $c `d` \\e'
    assert envfile.decode("'a $b'") == "a $b"
    assert envfile.decode("/plain/path") == "/plain/path"
    assert stat.S_ISREG(os.stat(INSTALL_SH).st_mode)
