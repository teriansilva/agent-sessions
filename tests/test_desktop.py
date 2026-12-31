"""Desktop transport, lifecycle and authority tests on a temporary filesystem."""

import asyncio
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import tomllib
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from agent_sessions import desktop
from agent_sessions.homefree import control
from agent_sessions.homefree.appproxy import DESKTOP_HEADER, HOME_FREE_HEADER
from agent_sessions.routes.remote_access import register

ROOT = Path(__file__).resolve().parents[1]


def test_local_status_never_enabled_by_browser_or_relay(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_HOME", str(tmp_path))
    monkeypatch.delenv("AGENT_SESSIONS_DESKTOP", raising=False)
    app = FastAPI()
    register(app, lambda: True, lambda: True)
    with TestClient(app) as client:
        for path, method in [
            ("/api/remote-access", "get"),
            ("/api/remote-access/viewers/disconnect-all", "post"),
        ]:
            call = getattr(client, method)
            assert call(path, headers={DESKTOP_HEADER: "1"}).status_code == 403
            monkeypatch.setenv("AGENT_SESSIONS_DESKTOP", "1")
            assert call(path).status_code == 403
            assert (
                call(path, headers={DESKTOP_HEADER: "1", HOME_FREE_HEADER: "1"}).status_code == 403
            )
            assert (
                call(path, headers=[(DESKTOP_HEADER, "1"), (DESKTOP_HEADER, "1")]).status_code
                == 403
            )
            monkeypatch.delenv("AGENT_SESSIONS_DESKTOP")
        monkeypatch.setenv("AGENT_SESSIONS_DESKTOP", "1")
        folder = tmp_path / "homefree"
        folder.mkdir()
        (folder / "access_key").write_text("never-return-me")
        res = client.get("/api/remote-access", headers={DESKTOP_HEADER: "1"})
        assert res.status_code == 200 and res.json()["configured"] and not res.json()["online"]
        assert res.headers["cache-control"] == "no-store" and "never-return-me" not in res.text


def test_private_control_socket_and_cancellation(tmp_path):
    async def run():
        manager = control.ViewerControl(tmp_path)
        server = asyncio.create_task(manager.serve())

        async def viewer():
            with manager.connected():
                await asyncio.Event().wait()

        t = asyncio.create_task(viewer())
        try:
            async with asyncio.timeout(4):
                while not manager.path.is_socket():
                    await asyncio.sleep(0.01)
                assert manager.path.stat().st_mode & 0o777 == 0o600
                result = await control.request(tmp_path, "status")
                assert len(result["viewers"]) == 1
                reply = await control.request(tmp_path, "disconnect-all")
                assert reply["viewers"] == [] and t.cancelled()
        finally:
            t.cancel()
            server.cancel()
            await asyncio.gather(t, server, return_exceptions=True)

    asyncio.run(run())


def test_production_stdio_pump_and_scope(tmp_path):
    async def run():
        path = tmp_path / "test.sock"
        received = []

        async def healthy(reader, writer):
            received.append((await reader.readuntil(b"\r\n\r\n")).lower())
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK")
            await writer.drain()
            writer.close()

        server = await asyncio.start_unix_server(healthy, path)
        reader = asyncio.StreamReader()
        from agent_sessions.homefree.mux import Mux

        browser = Mux(is_initiator=True, on_send=reader.feed_data)

        class Output:
            def write(self, data):
                browser.feed(data)

            def flush(self):
                pass

        task = asyncio.create_task(desktop.pump(reader, Output(), path))
        async with server, asyncio.timeout(4):
            stream = browser.open(
                json.dumps(
                    {
                        "k": "http",
                        "path": "/healthz",
                        "headers": {"x-battlelab-home-free": "1", "X-BattleLab-Desktop": "0"},
                    }
                ).encode()
            )
            await stream.end()
            answer = b""
            while part := await stream.read():
                answer += part
            assert answer.endswith(b"OK")
            assert b"x-battlelab-home-free:" not in received[0]
            assert received[0].count(b"x-battlelab-desktop: 1") == 1
            reader.feed_eof()
            await task

    asyncio.run(run())


def test_a_turns_progress_arrives_while_it_runs_and_outlives_the_request_limit(
    tmp_path, monkeypatch
):
    from agent_sessions.homefree import appproxy
    from agent_sessions.homefree.mux import Mux

    monkeypatch.setattr(appproxy, "APP_TIMEOUT", 0.2)

    async def run():
        path = tmp_path / "test.sock"
        finish, left = asyncio.Event(), asyncio.Event()

        async def turn(reader, writer):
            await reader.readuntil(b"\r\n\r\n")
            writer.write(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\n"
                b"Set-Cookie: agent_sessions=secret; HttpOnly; Secure\r\n"
                b"Connection: close\r\n\r\nprogress\n"
            )
            await writer.drain()
            gone = asyncio.ensure_future(reader.read())
            await asyncio.wait(
                {gone, asyncio.ensure_future(finish.wait())}, return_when=asyncio.FIRST_COMPLETED
            )
            if finish.is_set():
                writer.write(b"turn\n")
            else:
                left.set()
            writer.close()

        server = await asyncio.start_unix_server(turn, path)
        reader = asyncio.StreamReader()
        browser = Mux(is_initiator=True, on_send=reader.feed_data)
        output = SimpleNamespace(write=browser.feed, flush=lambda: None)
        task = asyncio.create_task(desktop.pump(reader, output, path))

        async def ask():
            stream = browser.open(
                json.dumps(
                    {"k": "http", "method": "POST", "path": "/api/missions/msn_1/message/stream"}
                ).encode()
            )
            await stream.end()
            seen = b""
            while not seen.endswith(b"progress\n"):
                part = await stream.read()
                assert part, "the progress must arrive before the turn ends"
                seen += part
            assert b"set-cookie" not in seen.lower(), "the page's script reads this envelope"
            return stream

        async with server, asyncio.timeout(8):
            stream = await ask()
            await asyncio.sleep(0.6)  # silent for three times the limit of an ordinary request
            finish.set()
            assert await stream.read() == b"turn\n"
            assert await stream.read() == b""
            finish.clear()
            (await ask()).reset()  # the page left: the app sees its client go
            await left.wait()
            reader.feed_eof()
            await task

    asyncio.run(run())


@pytest.mark.parametrize("stage", ["fresh", "update", "rollback", "repair", "linux"])
def test_install_and_recovery_use_same_bind(tmp_path, stage):
    root = tmp_path / "release"
    root.mkdir()
    fn = tmp_path / "functions.sh"
    fn.write_text((ROOT / "install.sh").read_text().replace('\nmain "$@"\n', "\n"))
    if stage not in ("fresh", "linux"):
        (root / "env").write_text("AGENT_SESSIONS_DESKTOP=1\n")
    env = dict(
        os.environ,
        HOME=str(tmp_path),
        XDG_CONFIG_HOME=str(tmp_path / "config"),
        AGENT_SESSIONS_HOME=str(root),
        AGENT_SESSIONS_NO_SERVICE="1",
        AGENT_SESSIONS_DESKTOP="1" if stage == "fresh" else "0",
    )
    result = subprocess.run(
        [
            "sh",
            "-ec",
            r"""
        . "$1"
        desktop_bind
        render_homefree_unit
        rel="$PREFIX/new"
        mkdir -p "$rel" "$PREFIX/old"
        ln -s "$rel" "$CURRENT"
        systemctl() { echo "$*" >>"$PREFIX/actions"; }
        curl() {
          echo "$*" >>"$PREFIX/probes"
          [ "$STAGE" != rollback ] || [ "$(readlink "$CURRENT")" = "$PREFIX/old" ]
        }
        sleep() { :; }
        AGENT_SESSIONS_NO_SERVICE=0
        manage_service "$PREFIX/old"
    """,
            "desktop-test",
            str(fn),
        ],
        env={**env, "STAGE": stage},
        capture_output=True,
        text=True,
    )
    rolled_back = stage == "rollback"
    assert (result.returncode != 0) == rolled_back, result.stderr
    assert (root / "current").resolve() == root / ("old" if rolled_back else "new")
    assert (root / "actions").read_text().count("restart ") == (2 if rolled_back else 1)
    probes = (root / "probes").read_text().splitlines()
    assert len(probes) == (11 if rolled_back else 1)
    assert all(("--unix-socket" in cmd) == (stage != "linux") for cmd in probes)
    unit = tmp_path / "config/systemd/user"
    rendered = "\n".join(f.read_text() for f in unit.glob("*.service"))
    if stage == "linux":
        assert "serve --host" in rendered and "HOMEFREE_APP_PORT=" in rendered
        assert "serve --desktop" not in rendered
    else:
        assert "serve --desktop" in rendered
        assert "serve --host" not in rendered
        assert "RuntimeDirectoryMode=0700" in rendered
        assert "HOMEFREE_APP_SOCKET=/run/user/" in rendered
        assert "HOMEFREE_APP_PORT=" not in rendered


def test_desktop_relay_disable_and_restore(tmp_path):
    root = tmp_path / "release"
    root.mkdir()
    (root / "env").write_text("AGENT_SESSIONS_DESKTOP=1\n")
    fn = tmp_path / "functions.sh"
    fn.write_text((ROOT / "install.sh").read_text().replace('\nmain "$@"\n', "\n"))
    subprocess.run(
        [
            "sh",
            "-ec",
            r"""
        . "$1"
        systemctl() { echo "$*" >>"$PREFIX/actions"; }
        AGENT_SESSIONS_NO_SERVICE=0
        test ! -e "$HOMEFREE_DIR"
        homefree_enable --restore
        test "$(stat -c %a "$HOMEFREE_KEY_FILE")" = 600
        login="$(cat "$HOMEFREE_KEY_FILE")"
        name="$(cat "$HOMEFREE_NAME_FILE")"
        test -n "$name"
        homefree_key_valid "$login"
        homefree_disable
        test ! -e "$HOMEFREE_KEY_FILE"
        test -f "$HOMEFREE_DISABLED_KEY"
        homefree_enable --restore
        test ! -e "$HOMEFREE_DISABLED_KEY"
        test "$(cat "$HOMEFREE_KEY_FILE")" = "$login"
        test "$(cat "$HOMEFREE_NAME_FILE")" = "$name"
        test ! -e "$HOMEFREE_LOCKDIR"
        grep -q '^Environment=HOMEFREE_APP_SOCKET=' "$HOMEFREE_UNIT"
    """,
            "desktop-relay-test",
            str(fn),
        ],
        env=dict(
            os.environ,
            HOME=str(tmp_path),
            XDG_CONFIG_HOME=str(tmp_path / "config"),
            AGENT_SESSIONS_HOME=str(root),
            AGENT_SESSIONS_NO_SERVICE="1",
            AGENT_SESSIONS_DESKTOP="1",
        ),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=True,
    )
    actions = (root / "actions").read_text().splitlines()
    assert [s.split()[1] for s in actions if s.endswith("agent-sessions-homefree.service")] == [
        "start",
        "stop",
        "disable",
        "start",
    ]


def test_real_serve_never_opens_tcp(tmp_path):
    # Exercise the production CLI and uvicorn against a minimal ASGI app. Avoid
    # launching any of the real app's background services in a developer checkout.
    code = """
import sys, types
from pathlib import Path
from types import SimpleNamespace
from fastapi import FastAPI
from agent_sessions import cli, desktop
app = FastAPI()
@app.get("/healthz")
def health():
    return {"ok": True}
sys.modules["agent_sessions.main"] = types.SimpleNamespace(app=None, create_app=lambda: app)
desktop.socket_path = lambda: Path(sys.argv[1])
sys.exit(cli.main(["serve", "--desktop"]))
"""
    import httpx

    with tempfile.TemporaryDirectory() as private:
        path = Path(private) / "app.sock"
        for stage in ("fresh", "update", "rollback", "repair"):
            child = subprocess.Popen(
                [sys.executable, "-c", code, str(path)],
                env={**os.environ, "AGENT_SESSIONS_DESKTOP": "1", "HOME": str(tmp_path)},
            )
            try:
                with httpx.Client(transport=httpx.HTTPTransport(uds=str(path))) as client:
                    for _ in range(250):
                        assert child.poll() is None, stage
                        try:
                            assert client.get("http://battlelab.localhost/healthz").json()["ok"]
                            break
                        except httpx.ConnectError:
                            time.sleep(0.04)
                    else:
                        pytest.fail(stage)
                proc = Path("/proc") / str(child.pid)
                owned = set()
                for fd in (proc / "fd").iterdir():
                    try:
                        owned.add(fd.readlink().as_posix())
                    except FileNotFoundError:
                        # Uvicorn may close the health probe between readdir and readlink.
                        continue
                assert any(
                    f"socket:[{row.split()[6]}]" in owned
                    for row in (proc / "net/unix").read_text().splitlines()[1:]
                    if row.endswith(f" {path}")
                )
                for table in ("tcp", "tcp6"):
                    for row in (proc / "net" / table).read_text().splitlines()[1:]:
                        fields = row.split()
                        if fields[3] == "0A":
                            assert f"socket:[{fields[9]}]" not in owned, stage
            finally:
                child.terminate()
                child.wait(timeout=10)


# ---- first run (#2078): the desktop image seeds the setup wizard itself ------------------------


@pytest.fixture
def first_run(tmp_path, monkeypatch):
    from agent_sessions import desktop_first_run, prefs

    path = tmp_path / "prefs.json"
    monkeypatch.setenv("AGENT_SESSIONS_PREFS", str(path))
    state = {"projects": {}, "sessions": [], "problems": []}
    monkeypatch.setattr(
        desktop_first_run.projects, "load", lambda *a, **k: state["projects"], raising=True
    )
    monkeypatch.setattr(
        desktop_first_run.engines,
        "scan_all_checked",
        lambda: (state["sessions"], state["problems"]),
    )
    return desktop_first_run, prefs, path, state


def test_a_fresh_desktop_runtime_enters_setup_exactly_once(first_run):
    seed, prefs, path, _ = first_run
    assert seed.seed() == {"onboarded": False, "ui_language": "auto", "fresh": True}
    assert prefs.get_onboarded() is False
    # The wizard ends by storing true; no later seed (a repair, a restart) reopens it.
    prefs.set_onboarded(True)
    assert seed.seed()["onboarded"] is True
    assert json.loads(path.read_text()) == {"onboarded": True, "ui_language": "auto"}


def test_a_preference_some_writer_stored_first_does_not_end_setup(first_run):
    """The defect: `/api/config` infers setup only while prefs.json is EMPTY, so the first key any
    writer stored (a sweep, a saved limit) ended the wizard before anybody saw it."""
    seed, prefs, path, _ = first_run
    path.write_text(
        json.dumps({"feed_alerts_announced": [], "resource_limits": {"max_sessions": 2}})
    )
    assert prefs.has_any_prefs() and prefs.get_onboarded() is None
    assert seed.seed()["onboarded"] is False
    stored = json.loads(path.read_text())
    assert stored["resource_limits"] == {"max_sessions": 2}  # nothing else is touched


@pytest.mark.parametrize("used", ["project", "session"])
def test_a_runtime_somebody_worked_in_is_never_taken_back_through_setup(first_run, used):
    seed, prefs, _, state = first_run
    if used == "project":
        state["projects"] = {"p1": object()}
    else:
        state["sessions"] = [object()]
    assert seed.seed() == {"onboarded": True, "ui_language": "en", "fresh": False}
    assert prefs.get_onboarded() is True


def test_a_finished_setup_and_a_chosen_language_survive_the_seed(first_run):
    seed, prefs, path, state = first_run
    path.write_text(json.dumps({"onboarded": True, "ui_language": "auto", "theme": "x"}))
    before = path.read_text()
    state["sessions"] = []  # even on a runtime that looks untouched
    assert seed.seed() == {"onboarded": True, "ui_language": "auto", "fresh": False}
    assert json.loads(path.read_text()) == json.loads(before)


def test_an_unreadable_store_settles_nothing(first_run):
    seed, prefs, path, state = first_run
    state["problems"] = ["claude: its session store could not be read (OSError)"]
    assert seed.main() == 1
    assert not path.exists() and prefs.get_onboarded() is None


def test_the_onboarded_seed_never_replaces_a_stored_answer(tmp_path):
    from agent_sessions import prefs

    path = tmp_path / "prefs.json"
    assert prefs.seed_onboarded(False, path) is False
    assert prefs.seed_onboarded(True, path) is False
    prefs.set_onboarded(True, path)
    assert prefs.seed_onboarded(False, path) is True


@pytest.mark.parametrize("outcome", ["seeded", "unreadable"])
def test_desktop_init_seeds_first_run_once_and_retries_a_seed_that_failed(tmp_path, outcome):
    root = tmp_path / "release"
    (root / "image/venv/bin").mkdir(parents=True)
    (root / "current").symlink_to(root / "image")
    for name in ("agent-sessions", "python"):
        tool = root / "image/venv/bin" / name
        tool.write_text(
            '#!/bin/sh\necho "$*" >>"$AGENT_SESSIONS_HOME/python-calls"\n'
            + (
                'case "$*" in *desktop_first_run) exit 1 ;; esac\n'
                if outcome == "unreadable"
                else ""
            )
        )
        tool.chmod(0o755)
    fn = tmp_path / "functions.sh"
    fn.write_text((ROOT / "install.sh").read_text().replace('\nmain "$@"\n', "\n"))
    script = r"""
        . "$1"
        systemctl() { :; }
        desktop_bind
        desktop_init
        desktop_init
    """
    result = subprocess.run(
        ["sh", "-ec", script, "desktop-test", str(fn)],
        env=dict(
            os.environ,
            HOME=str(tmp_path),
            XDG_CONFIG_HOME=str(tmp_path / "config"),
            AGENT_SESSIONS_HOME=str(root),
            AGENT_SESSIONS_DESKTOP="1",
        ),
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    calls = (root / "python-calls").read_text().splitlines()
    seeds = [c for c in calls if c == "-I -m agent_sessions.desktop_first_run"]
    # Settled: the marker stops the second run. Unreadable: no marker, so it is tried again.
    assert len(seeds) == (1 if outcome == "seeded" else 2)
    assert (root / "first-run-seeded").exists() == (outcome == "seeded")
    assert (tmp_path / "config/systemd/user/agent-sessions.service").is_file()


def test_the_runtime_script_runs_the_seed_for_an_install_that_predates_it():
    script = (ROOT / "desktop/runtime/desktop").read_text()
    assert '[ ! -f "$AGENT_SESSIONS_HOME/first-run-seeded" ]' in script
    # Setup refuses a host whose WSL still mounts the hybrid cgroup layout, with its own status.
    gate = script.index('[ "$1" = prepare ] && [ ! -f /sys/fs/cgroup/cgroup.controllers ]')
    assert "exit 3" in script[gate : gate + 400]
    assert gate < script.index("systemctl --user start agent-sessions.service")
    # Setup asks the same question first, before the runtime waits for provisioning.
    early = script.index('if [ "$1" = preflight ]; then')
    assert "[ -f /sys/fs/cgroup/cgroup.controllers ] || exit 3" in script[early : early + 120]
    assert early < script.index("bridge|prepare|hold|restart|stop")


def test_the_user_bus_is_started_before_any_verb_that_needs_a_scope():
    script = (ROOT / "desktop/runtime/desktop").read_text()
    gate = script[script.index("  bridge|prepare|hold|restart|stop") : script.index("esac")]
    # First boot installs D-Bus after the user manager started; found on Windows 11 (#2078).
    bus = gate.index('if [ ! -S "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/bus" ]; then')
    assert gate.index('[ -f "$root/provisioned" ]') < bus
    reload = gate.index("systemctl --user daemon-reload", bus)
    assert reload < gate.index("systemctl --user start dbus.socket", bus)


def test_setup_holds_the_runtime_open_and_lets_go_when_its_pipe_closes():
    script = (ROOT / "desktop/runtime/desktop").read_text()
    hold = script[script.index("  hold)") : script.index("  restart)")]
    # The server is started again here: the distribution may have stopped since `prepare`.
    assert "systemctl --user start agent-sessions.service" in hold
    # Reading stdin is the whole lifetime. A timer or `sleep infinity` would outlive a dead setup.
    assert hold.rstrip().endswith("exec cat >/dev/null ;;")
    assert "sleep" not in hold


# ---- containment under WSL (#2078) --------------------------------------------------------------


@pytest.mark.parametrize(
    ("present", "reason"),
    [
        ({"controllers"}, None),
        (set(), "native containment needs the unified cgroup v2 hierarchy"),
        ({"unified"}, "legacy hybrid layout"),
    ],
)
def test_the_hybrid_cgroup_layout_is_refused_and_named(monkeypatch, present, reason):
    """The check is unchanged: no `cgroup.controllers` at the root, no native client. The hybrid
    layout (WSL before its v2 switch) is only SAID apart, because its remedy is a WSL update."""
    from agent_sessions import native_runtime

    paths = {
        "/usr/bin/systemd-run": True,
        "/usr/bin/systemctl": True,
        "/run/user/7/systemd/private": True,
        "/sys/fs/cgroup": True,
        "/sys/fs/cgroup/cgroup.controllers": "controllers" in present,
        "/sys/fs/cgroup/unified": "unified" in present,
    }
    monkeypatch.setenv("XDG_RUNTIME_DIR", "/run/user/7")
    monkeypatch.setattr(native_runtime.os.path, "exists", lambda p: paths.get(str(p), False))
    monkeypatch.setattr(native_runtime.os.path, "isdir", lambda p: paths.get(str(p), False))
    got = native_runtime.Host().available()
    assert (got is None) if reason is None else (reason in got)
    if reason is not None:
        assert got.startswith("native containment needs the unified cgroup v2 hierarchy")


# ---- release channel, version identity and updates on the desktop runtime (#2078) ---------------

_FUNCTIONS = '\nmain "$@"\n'


def _control(home, verb):
    return subprocess.run(
        [sys.executable, str(ROOT / "desktop/runtime/control.py"), verb],
        env={
            "PATH": os.environ["PATH"],
            "HOME": str(home),
            "AGENT_SESSIONS_HOME": str(home),
            "PYTHONPATH": str(ROOT / "src"),
        },
        capture_output=True,
        text=True,
    )


@pytest.mark.parametrize(
    ("verb", "channel"), [("channel-main", "main"), ("channel-stable", "stable")]
)
def test_a_channel_verb_saves_what_settings_would(tmp_path, monkeypatch, verb, channel):
    from agent_sessions import update

    env = tmp_path / "env"
    env.write_text("AGENT_SESSIONS_SECRET_KEY=kept\nAGENT_SESSIONS_CHANNEL=other\n")
    env.chmod(0o600)
    result = _control(tmp_path, verb)
    assert result.returncode == 0, result.stderr
    lines = env.read_text().splitlines()
    assert "AGENT_SESSIONS_SECRET_KEY=kept" in lines
    assert [ln for ln in lines if ln.startswith("AGENT_SESSIONS_CHANNEL=")] == [
        f"AGENT_SESSIONS_CHANNEL={channel}"
    ]
    assert env.stat().st_mode & 0o777 == 0o600
    # The running service reads this file live: what Settings → System → Updates shows.
    monkeypatch.setenv("AGENT_SESSIONS_ENV_FILE", str(env))
    monkeypatch.delenv("AGENT_SESSIONS_CHANNEL", raising=False)
    assert update.settings()["channel"] == channel


def test_a_channel_verb_never_creates_the_env_file(tmp_path):
    # A file holding only the channel would stop the installer generating the install's secrets.
    result = _control(tmp_path, "channel-main")
    assert result.returncode != 0
    assert not (tmp_path / "env").exists()


def test_the_runtime_script_takes_the_channel_as_a_verb_only():
    script = (ROOT / "desktop/runtime/desktop").read_text()
    assert '[ "$#" = 1 ] || exit 2' in script
    assert 'channel-stable|channel-main) exec "$py" -I "$root/control.py" "$1" ;;' in script
    # Nothing else names the channel: a repair (`prepare`) and a start (`bridge`) leave it alone.
    assert script.count("channel-") == 4
    # A start keeps a release the runtime built itself; only a dead pointer returns to the image.
    assert '[ ! -x "$current/venv/bin/agent-sessions" ]' in script


def _image():
    import importlib.util

    spec = importlib.util.spec_from_file_location("bl_image", ROOT / "desktop/runtime/image.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_the_image_carries_the_manual_hq_reads(tmp_path, monkeypatch):
    from agent_sessions import docs_index

    image = _image()
    assert set(image.MANUAL) == {docs_index.SITE_REL, *docs_index.INCLUDES}
    monkeypatch.chdir(ROOT / "desktop/runtime")  # image.py runs from there
    root = tmp_path / "opt/battlelab"
    for name in image.sources():
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(ROOT / name, root / name)
    code = (
        "import sys; sys.path.insert(0, sys.argv[1]);"
        "sys.prefix = sys.argv[2]; from agent_sessions import docs_index as d;"
        "print(d.root()); print(len(d.search('install')))"
    )
    out = subprocess.run(
        [sys.executable, "-c", code, str(root / "src"), str(root / "python")],
        env={"PATH": os.environ["PATH"], "HOME": str(tmp_path)},
        capture_output=True,
        text=True,
        check=True,
    )
    found, hits = out.stdout.split()
    assert Path(found) == root.resolve() and int(hits) > 0


def _reported(tree):
    code = (
        "import sys; sys.path.insert(0, sys.argv[1]);"
        "from agent_sessions.version import get_version; print(get_version())"
    )
    out = subprocess.run(
        [sys.executable, "-c", code, str(tree)],
        env={"PATH": os.environ["PATH"], "HOME": str(tree), "PYTHONPATH": str(ROOT / "src")},
        capture_output=True,
        text=True,
        check=True,
    )
    return out.stdout.strip()


def test_an_image_built_at_a_release_reports_that_release(tmp_path, monkeypatch):
    from agent_sessions import update

    image = _image()
    monkeypatch.setenv("BL_RELEASE", "0.24.1")
    assert image.version() == "0.24.1"
    name, about = image.metadata(image.version())
    (tmp_path / name).parent.mkdir()
    (tmp_path / name).write_bytes(about)
    assert _reported(tmp_path) == "0.24.1"
    # Stable compares exactly this to the newest tag, so the release it ships is not "an update".
    monkeypatch.setattr(update, "get_version", lambda: "0.24.1")
    monkeypatch.setattr(update, "_channel", lambda: "stable")
    monkeypatch.setattr(update, "edition_blocks", lambda: False)
    monkeypatch.setattr(update, "latest_ref", lambda channel, url: "v0.24.1")
    monkeypatch.setenv("AGENT_SESSIONS_HOME", str(tmp_path / "none"))
    assert update.check()["update_available"] is False


@pytest.mark.parametrize("claimed", ["v0.24.1", "0.24", "0.24.1+x", "1.0.0\n"])
def test_an_image_refuses_a_release_name_that_is_not_one(monkeypatch, claimed):
    monkeypatch.setenv("BL_RELEASE", claimed)
    with pytest.raises(ValueError, match="not a release version"):
        _image().version()


def test_a_development_image_reports_its_commit_and_never_a_release(tmp_path, monkeypatch):
    import re

    from agent_sessions import update

    image = _image()
    monkeypatch.delenv("BL_RELEASE", raising=False)
    monkeypatch.chdir(ROOT / "desktop/runtime")  # image.py runs from there
    ver = image.version()
    assert re.fullmatch(r"0\.0\.0\+[0-9a-f]{12}(\.dirty)?", ver)
    name, about = image.metadata(ver)
    (tmp_path / name).parent.mkdir()
    (tmp_path / name).write_bytes(about)
    assert _reported(tmp_path) == ver
    # The main channel compares commits, and reads this one out of the version.
    assert update._running_sha(ver) == ver.split("+")[1].split(".")[0]


def test_release_version_calls_an_unverified_tag_a_development_build(tmp_path):
    repo = tmp_path / "repo"
    (repo / "desktop").mkdir(parents=True)
    for name in ("install.sh", "desktop/release-version"):
        (repo / name).write_bytes((ROOT / name).read_bytes())
    (repo / "desktop/release-version").chmod(0o755)
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(tmp_path),
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_CONFIG_NOSYSTEM": "1",
        **{
            f"GIT_{who}_{what}": "t@battlelabos.com"
            for who in ("AUTHOR", "COMMITTER")
            for what in ("NAME", "EMAIL")
        },
    }

    def git(*args):
        subprocess.run(["git", "-C", str(repo), *args], env=env, check=True, capture_output=True)

    def answer():
        out = subprocess.run(
            [str(repo / "desktop/release-version")], env=env, capture_output=True, text=True
        )
        assert out.returncode == 0, out.stderr
        return out.stdout

    git("init", "-q")
    git("add", "-A")
    git("commit", "-q", "-m", "one")
    assert answer() == ""  # no tag
    git("tag", "v9.9.9")
    assert answer() == ""  # a tag nobody signed
    git("tag", "-a", "-m", "release", "v9.9.10")
    assert answer() == ""  # an annotated one, still unsigned


@pytest.mark.parametrize("layout", ["image", "release", "both", "none"])
def test_the_installer_is_found_in_the_image_and_in_a_built_release(tmp_path, monkeypatch, layout):
    from agent_sessions import update

    current = tmp_path / "current"
    (current / "src").mkdir(parents=True)
    if layout in ("image", "both"):
        (current / "install.sh").write_text("#!/bin/sh\n")
    if layout in ("release", "both"):
        (current / "src/install.sh").write_text("#!/bin/sh\n")
    monkeypatch.setenv("AGENT_SESSIONS_HOME", str(tmp_path))
    want = {
        "image": current / "install.sh",
        "release": current / "src/install.sh",
        "both": current / "src/install.sh",
        "none": None,
    }[layout]
    assert update.installer_path() == want


@pytest.mark.parametrize("version", ["0.24.1", "0.0.0+0123456789ab", ""])
def test_the_channel_and_the_update_switch_survive_desktop_init(tmp_path, version):
    from agent_sessions import envfile

    root = tmp_path / "release"
    (root / "image/venv/bin").mkdir(parents=True)
    (root / "current").symlink_to(root / "image")
    for name in ("agent-sessions", "python"):
        tool = root / "image/venv/bin" / name
        tool.write_text(f'#!/bin/sh\n[ "$1" != version ] || echo "{version}"\n')
        tool.chmod(0o755)
    fn = tmp_path / "functions.sh"
    fn.write_text((ROOT / "install.sh").read_text().replace(_FUNCTIONS, "\n"))

    def init():
        result = subprocess.run(
            ["sh", "-ec", '. "$1"\nsystemctl() { :; }\ndesktop_bind\ndesktop_init', "t", str(fn)],
            env=dict(
                os.environ,
                HOME=str(tmp_path),
                XDG_CONFIG_HOME=str(tmp_path / "config"),
                AGENT_SESSIONS_HOME=str(root),
                AGENT_SESSIONS_DESKTOP="1",
            ),
            capture_output=True,
            text=True,
        )
        assert result.returncode == 0, result.stderr
        return dict(ln.split("=", 1) for ln in (root / "env").read_text().splitlines() if "=" in ln)

    first = init()
    assert "AGENT_SESSIONS_CHANNEL" not in first  # unset reads as stable
    # A kit that is a release updates itself like any install; a development kit starts paused.
    assert first.get("AGENT_SESSIONS_AUTOUPDATE") == (None if version == "0.24.1" else "0")
    # Setup's verb, then the operator resumes updates; a repair runs desktop-init again.
    assert _control(root, "channel-main").returncode == 0
    envfile.update(root / "env", {"AGENT_SESSIONS_AUTOUPDATE": "1"})
    (tmp_path / "config/systemd/user/agent-sessions.service").unlink()
    again = init()
    assert again["AGENT_SESSIONS_CHANNEL"] == "main"
    assert again["AGENT_SESSIONS_AUTOUPDATE"] == "1"
    assert again["AGENT_SESSIONS_DESKTOP"] == "1"
    assert again["AGENT_SESSIONS_WEB_DIST"] == f"{root}/current/web"


@pytest.mark.parametrize("case", ["desktop", "desktop-without-runtime", "network"])
def test_a_desktop_release_build_keeps_the_ui_path_and_refuses_a_ref_without_the_runtime(
    tmp_path, case
):
    root = tmp_path / "home"
    root.mkdir()
    fn = tmp_path / "functions.sh"
    fn.write_text((ROOT / "install.sh").read_text().replace(_FUNCTIONS, "\n"))
    python = tmp_path / "python"
    python.write_text(
        '#!/bin/sh\n[ "$2" = venv ] || exit 0\nmkdir -p "$3/bin"\n'
        'printf "#!/bin/sh\\n" >"$3/bin/pip"\nchmod +x "$3/bin/pip"\n'
    )
    python.chmod(0o755)
    script = r"""
        . "$1"
        desktop_bind
        git() {
          if [ "$1" = clone ]; then
            for _dst in "$@"; do :; done
            mkdir -p "$_dst/src/agent_sessions" "$_dst/web/dist"
            [ "$CASE" = desktop-without-runtime ] || : >"$_dst/src/agent_sessions/desktop.py"
            return 0
          fi
          case "$*" in *--short*) echo abc1234 ;; *) echo abc1234abc1234 ;; esac
        }
        build_web() { :; }
        PY="$2"
        mkdir -p "$PREFIX"
        build_release main
        echo "$rel"
    """
    result = subprocess.run(
        ["sh", "-ec", script, "t", str(fn), str(python)],
        env=dict(
            os.environ,
            HOME=str(tmp_path),
            AGENT_SESSIONS_HOME=str(root),
            AGENT_SESSIONS_DESKTOP="0" if case == "network" else "1",
            CASE=case,
        ),
        capture_output=True,
        text=True,
    )
    if case == "desktop-without-runtime":
        assert result.returncode != 0
        assert "does not contain the Windows desktop runtime" in result.stderr
        assert not list(root.glob("releases/*"))
        assert not list(root.glob(".clone.*"))
        return
    assert result.returncode == 0, result.stderr
    rel = Path(result.stdout.strip().splitlines()[-1])
    if case == "desktop":
        # The env file records $CURRENT/web for the image; a built release answers there too.
        assert os.readlink(rel / "web") == "src/web/dist"
        assert (rel / "web").resolve() == rel / "src/web/dist"
    else:
        assert not (rel / "web").exists()


def test_a_desktop_release_is_built_on_the_interpreter_the_image_ships(tmp_path):
    fn = tmp_path / "functions.sh"
    fn.write_text((ROOT / "install.sh").read_text().replace(_FUNCTIONS, "\n"))

    def resolved(desktop, shipped):
        out = subprocess.run(
            [
                "sh",
                "-ec",
                '. "$1"\nDESKTOP_PYTHON="$2"\nensure_python\necho "$PY"',
                "t",
                str(fn),
                shipped,
            ],
            env={
                "PATH": os.environ["PATH"],
                "HOME": str(tmp_path),
                "AGENT_SESSIONS_HOME": str(tmp_path / "home"),
                "AGENT_SESSIONS_DESKTOP": desktop,
            },
            capture_output=True,
            text=True,
        )
        assert out.returncode == 0, out.stderr
        return out.stdout.strip().splitlines()[-1]

    assert resolved("1", sys.executable) == sys.executable
    # A network install never looks there, and a desktop one without it falls back as before.
    assert resolved("0", sys.executable) != sys.executable or sys.executable.startswith("/usr")
    assert resolved("1", str(tmp_path / "absent"))


def test_the_windows_image_can_install_every_locked_package():
    """The image takes wheels only. A dependency published as source alone must be named in
    prepare.sh, or the Windows build breaks on main after the pull request went green (#3017)."""
    lock = tomllib.loads((ROOT / "uv.lock").read_text())
    packages = {p["name"]: p for p in lock["package"]}
    script = (ROOT / "desktop/runtime/prepare.sh").read_text()
    seen = set(re.findall(r"--prune (\S+)", script))
    image, todo = [], [{"name": "agent-sessions"}]
    while todo:
        want = todo.pop()
        package = packages[want["name"]]
        for extra in want.get("extra", []):
            todo += [d for d in package["optional-dependencies"][extra] if d["name"] not in seen]
        if want["name"] not in seen:
            seen.add(want["name"])
            image.append(package)
            todo += [d for d in package.get("dependencies", []) if d["name"] not in seen]
    assert len(image) > 40  # the walk really followed the lock
    source_only = {p["name"] for p in image if "registry" in p["source"] and not p.get("wheels")}
    assert "--only-binary=:all:" in script
    assert set(re.findall(r"--no-binary=(\S+)", script)) == source_only
    pins = (ROOT / "desktop/runtime/build-constraints.txt").read_text().splitlines()
    assert pins and all(re.fullmatch(r"\S+==\S+ --hash=sha256:[0-9a-f]{64}", p) for p in pins)
