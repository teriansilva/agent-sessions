"""An agent's own provider settings (#2591): `agent_providers` + its routes.

The driver runs against `fake_opencode_serve.py` as the agent's entrypoint: a real child process
on loopback behind basic auth, so the transport, the password's route (environment, never argv),
the projections and the process teardown are all exercised for real. A real-binary round trip
runs only where `AGENT_SESSIONS_TEST_OPENCODE2_BIN` names an OpenCode 2 executable.
"""

from __future__ import annotations

import ast
import asyncio
import json
import logging
import os
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent_sessions import agent_providers as ap
from agent_sessions.plugins import kinds
from agent_sessions.plugins.manifest import ManifestError, load_bytes

FAKE = Path(__file__).with_name("fake_opencode_serve.py")
SECRET = "sk-SYNTHETIC-SECRET-4f1e9c"


@pytest.fixture
def prov(tmp_path, monkeypatch):
    ctl = tmp_path / "ctl"
    ctl.mkdir()
    entry = tmp_path / "opencode"
    entry.write_text(f"#!{sys.executable}\n" + FAKE.read_text())
    entry.chmod(0o755)
    xdg = {
        "XDG_CONFIG_HOME": str(tmp_path / "x" / "config"),
        "XDG_DATA_HOME": str(tmp_path / "x" / "data"),
        "XDG_STATE_HOME": str(tmp_path / "x" / "state"),
        "XDG_CACHE_HOME": str(tmp_path / "x" / "cache"),
        "FAKE_OC_DIR": str(ctl),
    }
    monkeypatch.setattr(ap.storage, "root", lambda: tmp_path / "plugin-state")
    monkeypatch.setattr(ap, "READY_SECONDS", 10.0)
    monkeypatch.setattr(ap, "POLL_SECONDS", 0.02)
    monkeypatch.setattr(ap, "MODELS_AFTER_CONNECT_SECONDS", 2.0)
    monkeypatch.setattr(ap, "STOP_SECONDS", 2.0)
    ap._ATTEMPTS.clear()
    ap._SLOTS.clear()
    ap._LOCKS.clear()
    ap._BEGINS.clear()
    ap._PROCS.clear()
    monkeypatch.setattr(ap, "_SHUT", False)
    p = SimpleNamespace(
        engine_id="ocfake",
        manifest=SimpleNamespace(providers_kind=ap.SERVE_KIND),
        entrypoint_path=lambda: str(entry),
        agent_env=lambda: dict(xdg),
    )
    p.ctl = ctl
    p.config = Path(xdg["XDG_CONFIG_HOME"]) / "opencode"
    yield p
    asyncio.run(ap.shutdown())


def run(coro):
    return asyncio.run(coro)


def alive_pids(ctl: Path) -> list[int]:
    out = []
    for line in (ctl / "pids").read_text().split():
        try:
            os.kill(int(line), 0)
            out.append(int(line))
        except ProcessLookupError:
            pass
    return out


# --- transport ------------------------------------------------------------------------------------


def test_the_password_goes_in_the_environment_never_argv_and_the_server_is_gone_after(prov):
    out = run(ap.overview(prov))
    started = json.loads((prov.ctl / "started.json").read_text())
    assert started["argv"] == ["serve", "--stdio", "--port", "0"]
    assert started["password_in_env"] is True
    assert ap.PASSWORD_ENV in started["env_names"]
    # BattleLab's own environment is not inherited: only what the driver hands over.
    assert not [n for n in started["env_names"] if n.startswith("AGENT_SESSIONS_")]
    assert started["cwd"].endswith("/workspaces/providers/ocfake")
    assert alive_pids(prov.ctl) == []
    assert out["providers"] == [] and out["default_model"] is None
    assert out["default_model_editable"] is True
    assert {"id": "anthropic", "name": "Anthropic"} in out["integrations"]
    assert [m["id"] for m in out["models"]] == ["opencode/big-pickle"]
    assert out["models"][0]["free"] is True


def test_a_server_that_does_not_print_its_address_is_killed_and_refused(prov, monkeypatch):
    monkeypatch.setattr(ap, "START_SECONDS", 1.0)
    (prov.ctl / "garbage").write_text("")
    with pytest.raises(ap.ProvidersError) as e:
        run(ap.overview(prov))
    assert e.value.status == 502
    assert alive_pids(prov.ctl) == []


def test_an_agent_without_the_kind_starts_nothing(prov):
    prov.manifest = SimpleNamespace(providers_kind="none")
    with pytest.raises(ap.ProvidersError) as e:
        run(ap.overview(prov))
    assert e.value.status == 404
    assert not (prov.ctl / "pids").exists()


# --- the secret surface --------------------------------------------------------------------------


def test_a_key_never_comes_back_in_any_answer_or_log(prov, caplog):
    caplog.set_level(logging.DEBUG)
    out = run(ap.connect_key(prov, "anthropic", SECRET, "work", None))
    blob = json.dumps(out)
    assert SECRET not in blob and "value" not in blob
    assert out["providers"] == [
        {
            "id": "anthropic",
            "name": "Anthropic",
            "credentials": [{"id": "cred_0001x", "label": "work", "active": True, "method": "key"}],
        }
    ]
    # The connected provider's models are listed in the same answer (the vendor loads them late).
    assert "anthropic/claude-sonnet-5" in [m["id"] for m in out["models"]]
    assert SECRET not in caplog.text
    started = json.loads((prov.ctl / "started.json").read_text())
    assert SECRET not in json.dumps(started)


def test_a_vendor_error_is_a_fixed_message_never_its_text(prov, caplog):
    caplog.set_level(logging.DEBUG)
    (prov.ctl / "fail500").write_text("")
    with pytest.raises(ap.ProvidersError) as e:
        run(ap.connect_key(prov, "anthropic", SECRET, None, None))
    assert e.value.status == 502
    assert SECRET not in e.value.detail and "boom" not in e.value.detail
    assert SECRET not in caplog.text


def test_oauth_tokens_never_come_back(prov):
    async def flow():
        a = await ap.begin_oauth(
            prov, "github-copilot", "device", {"deploymentType": "github.com"}, None
        )
        assert await ap.oauth_status(prov, a["attempt"]) == {"status": "pending"}
        assert await ap.oauth_status(prov, a["attempt"]) == {"status": "complete"}

    run(flow())
    out = run(ap.overview(prov))
    assert "tok-SECRET-OAUTH" not in json.dumps(out)
    assert out["providers"][0]["credentials"][0]["method"] == "oauth"


# --- validation ----------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "call",
    [
        lambda p: ap.connect_key(p, "../etc", "k", None, None),
        lambda p: ap.connect_key(p, "anthropic", "", None, None),
        lambda p: ap.connect_key(p, "anthropic", "a\nb", None, None),
        lambda p: ap.connect_key(p, "anthropic", "k", "x" * 81, None),
        lambda p: ap.activate(p, "cred_../x"),
        lambda p: ap.set_default_model(p, "no-slash"),
        lambda p: ap.begin_oauth(p, "github-copilot", "dev ice", None, None),
    ],
)
def test_bad_input_is_refused_before_anything_starts(prov, call):
    with pytest.raises(ap.ProvidersError) as e:
        run(call(prov))
    assert e.value.status == 422
    assert not (prov.ctl / "pids").exists()


def test_unknown_ids_are_refused_though_the_vendor_would_accept_them(prov):
    run(ap.connect_key(prov, "anthropic", SECRET, "work", None))
    with pytest.raises(ap.ProvidersError) as e:
        run(ap.remove(prov, "cred_9999x"))
    assert e.value.status == 404
    with pytest.raises(ap.ProvidersError) as e:
        run(ap.set_default_model(prov, "anthropic/not-a-model"))
    assert e.value.status == 422
    with pytest.raises(ap.ProvidersError) as e:
        run(ap.connect_key(prov, "github-copilot", SECRET, None, None))
    assert e.value.status == 422  # it takes no key
    with pytest.raises(ap.ProvidersError) as e:
        run(ap.integration(prov, "nope"))
    assert e.value.status == 404


def test_answers_follow_the_form_the_vendor_described(prov):
    detail = run(ap.integration(prov, "github-copilot"))
    (method,) = detail["methods"]  # env is not offered; command methods are dropped
    assert method["type"] == "oauth" and method["id"] == "device"
    assert [f["key"] for f in method["fields"]] == ["deploymentType", "enterpriseUrl"]
    assert run(ap.integration(prov, "weird"))["methods"] == []
    with pytest.raises(ap.ProvidersError, match="Enterprise URL is required"):
        run(
            ap.begin_oauth(prov, "github-copilot", "device", {"deploymentType": "enterprise"}, None)
        )
    with pytest.raises(ap.ProvidersError, match="invalid answers"):
        run(ap.begin_oauth(prov, "github-copilot", "device", {"deploymentType": "mars"}, None))
    with pytest.raises(ap.ProvidersError, match="invalid answers"):
        run(ap.begin_oauth(prov, "github-copilot", "device", {"other": "x"}, None))


# --- keys ----------------------------------------------------------------------------------------


def test_make_active_and_remove(prov):
    run(ap.connect_key(prov, "anthropic", SECRET, "work", None))
    out = run(ap.connect_key(prov, "anthropic", SECRET + "2", "home", None))
    creds = {c["label"]: c for c in out["providers"][0]["credentials"]}
    assert creds["home"]["active"] and not creds["work"]["active"]
    out = run(ap.activate(prov, creds["work"]["id"]))
    creds = {c["label"]: c for c in out["providers"][0]["credentials"]}
    assert creds["work"]["active"] and not creds["home"]["active"]
    out = run(ap.remove(prov, creds["home"]["id"]))
    assert [c["label"] for c in out["providers"][0]["credentials"]] == ["work"]
    assert alive_pids(prov.ctl) == []


# --- the default model ---------------------------------------------------------------------------


def test_the_default_model_is_written_to_the_agents_own_config_keeping_other_keys(prov):
    prov.config.mkdir(parents=True)
    (prov.config / "opencode.jsonc").write_text('{"shell": "/bin/zsh"}')
    run(ap.connect_key(prov, "openrouter", SECRET, None, None))
    out = run(ap.set_default_model(prov, "openrouter/meta/muse:free"))  # a slash in the model id
    assert out["default_model"] == "openrouter/meta/muse:free"
    doc = json.loads((prov.config / "opencode.jsonc").read_text())
    assert doc == {"shell": "/bin/zsh", "model": "openrouter/meta/muse:free"}
    assert (prov.config / "opencode.jsonc").stat().st_mode & 0o077 == 0
    assert [p.name for p in prov.config.iterdir()] == ["opencode.jsonc"]  # no temp file left


def test_a_config_with_comments_or_two_files_is_never_rewritten(prov):
    prov.config.mkdir(parents=True)
    original = '{\n  // mine\n  "model": "opencode/big-pickle"\n}\n'
    (prov.config / "opencode.jsonc").write_text(original)
    out = run(ap.overview(prov))
    assert out["default_model_editable"] is False
    with pytest.raises(ap.ProvidersError) as e:
        run(ap.set_default_model(prov, "opencode/big-pickle"))
    assert e.value.status == 409
    assert (prov.config / "opencode.jsonc").read_text() == original
    (prov.config / "opencode.jsonc").write_text('{"model": "opencode/big-pickle"}')
    (prov.config / "opencode.json").write_text("{}")
    out = run(ap.overview(prov))
    assert out["default_model_editable"] is False
    assert out["default_model"] == "opencode/big-pickle"


# --- OAuth attempts ------------------------------------------------------------------------------


def test_an_attempt_spans_separate_requests_and_completes(prov):
    async def flow():
        a = await ap.begin_oauth(
            prov, "github-copilot", "device", {"deploymentType": "github.com"}, "octo"
        )
        assert a["url"] == "https://github.com/login/device"
        assert a["instructions"] == "Enter code: ABCD-1234" and a["mode"] == "auto"
        assert a["expires_at"] > time.time()
        assert len(alive_pids(prov.ctl)) == 1  # the attempt's own server, still running
        assert await ap.oauth_status(prov, a["attempt"]) == {"status": "pending"}
        assert await ap.oauth_status(prov, a["attempt"]) == {"status": "complete"}
        assert alive_pids(prov.ctl) == []  # torn down on completion
        with pytest.raises(ap.ProvidersError) as e:
            await ap.oauth_status(prov, a["attempt"])
        assert e.value.status == 410

    run(flow())
    out = run(ap.overview(prov))
    assert out["providers"][0]["credentials"][0]["label"] == "octo"


def test_a_new_attempt_supersedes_and_cancel_ends_it(prov):
    async def flow():
        a = await ap.begin_oauth(
            prov, "github-copilot", "device", {"deploymentType": "github.com"}, None
        )
        b = await ap.begin_oauth(
            prov, "github-copilot", "device", {"deploymentType": "github.com"}, None
        )
        with pytest.raises(ap.ProvidersError) as e:
            await ap.oauth_status(prov, a["attempt"])
        assert e.value.status == 410
        assert len(alive_pids(prov.ctl)) == 1
        await ap.cancel_oauth(prov, "not-the-token")  # a wrong token ends nothing
        assert len(alive_pids(prov.ctl)) == 1
        await ap.cancel_oauth(prov, b["attempt"])
        assert alive_pids(prov.ctl) == []
        with pytest.raises(ap.ProvidersError) as e:
            await ap.oauth_status(prov, b["attempt"])
        assert e.value.status == 410

    run(flow())
    state = json.loads((prov.ctl / "state.json").read_text())
    assert [a["state"] for a in state["attempts"].values()] == ["cancelled", "cancelled"]


def test_an_attempt_is_torn_down_at_its_expiry(prov):
    (prov.ctl / "expires_ms").write_text("1500")
    (prov.ctl / "polls").write_text("1000")

    async def flow():
        a = await ap.begin_oauth(
            prov, "github-copilot", "device", {"deploymentType": "github.com"}, None
        )
        assert len(alive_pids(prov.ctl)) == 1
        await asyncio.sleep(3.5)
        assert alive_pids(prov.ctl) == []
        with pytest.raises(ap.ProvidersError) as e:
            await ap.oauth_status(prov, a["attempt"])
        assert e.value.status == 410

    run(flow())


def test_a_code_attempt_takes_the_pasted_code(prov):
    async def flow():
        a = await ap.begin_oauth(prov, "codeprov", "paste", None, None)
        assert a["mode"] == "code"
        assert await ap.complete_oauth(prov, a["attempt"], "good") == {"status": "complete"}
        assert alive_pids(prov.ctl) == []
        b = await ap.begin_oauth(prov, "codeprov", "paste", None, None)
        assert await ap.complete_oauth(prov, b["attempt"], "bad") == {"status": "failed"}
        c = await ap.begin_oauth(
            prov, "github-copilot", "device", {"deploymentType": "github.com"}, None
        )
        with pytest.raises(ap.ProvidersError) as e:
            await ap.complete_oauth(prov, c["attempt"], "good")
        assert e.value.status == 409  # an auto attempt finishes on its own

    run(flow())


def test_a_failed_attempt_is_reported_and_torn_down(prov):
    (prov.ctl / "oauth_fail").write_text("")

    async def flow():
        a = await ap.begin_oauth(
            prov, "github-copilot", "device", {"deploymentType": "github.com"}, None
        )
        assert await ap.oauth_status(prov, a["attempt"]) == {"status": "pending"}
        assert await ap.oauth_status(prov, a["attempt"]) == {"status": "failed"}
        assert alive_pids(prov.ctl) == []

    run(flow())


def test_shutdown_ends_every_attempt(prov):
    async def flow():
        await ap.begin_oauth(
            prov, "github-copilot", "device", {"deploymentType": "github.com"}, None
        )
        assert len(alive_pids(prov.ctl)) == 1
        await ap.shutdown()
        assert alive_pids(prov.ctl) == []

    run(flow())


async def _until_gone(ctl: Path, seconds: float = 5.0) -> list[int]:
    """The fake's live pids once they are gone (or whatever is left at the deadline). A killed
    child is reaped by the loop's watcher, so the loop must run while we wait."""
    deadline = time.monotonic() + seconds
    while (left := alive_pids(ctl)) and time.monotonic() < deadline:
        await asyncio.sleep(0.05)
    return left


async def _until_started(ctl: Path, n: int = 1) -> None:
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if (ctl / "pids").exists() and len((ctl / "pids").read_text().split()) >= n:
            return
        await asyncio.sleep(0.02)
    raise AssertionError("the fake server never started")


COPILOT = ("github-copilot", "device", {"deploymentType": "github.com"}, None)


def test_simultaneous_begins_keep_one_server_and_shutdown_reaches_every_child(prov):
    # #2591 review P1: concurrent begins each started a server outside the budget and the last
    # one won the registry; the others stayed alive, unreachable by token and by shutdown.
    async def flow():
        out = await asyncio.gather(*(ap.begin_oauth(prov, *COPILOT) for _ in range(3)))
        assert len(alive_pids(prov.ctl)) == 1  # every superseded attempt's server is gone
        live = 0
        for a in out:
            try:
                await ap.oauth_status(prov, a["attempt"])
                live += 1
            except ap.ProvidersError as e:
                assert e.status == 410
        assert live == 1
        # The surviving sign-in holds one of the agent's two server slots.
        assert ap._slot(prov.engine_id)._value == ap.MAX_SERVERS - 1
        await ap.shutdown()
        assert await _until_gone(prov.ctl) == []
        assert ap._slot(prov.engine_id)._value == ap.MAX_SERVERS
        assert not ap._PROCS

    run(flow())


def test_a_begin_racing_shutdown_leaves_no_server(prov):
    async def flow():
        begin = asyncio.create_task(ap.begin_oauth(prov, *COPILOT))
        await _until_started(prov.ctl)  # its server exists; the begin is still reading lists
        await ap.shutdown()
        with pytest.raises(ap.ProvidersError):
            await begin
        assert await _until_gone(prov.ctl) == []
        assert not ap._ATTEMPTS and not ap._PROCS
        with pytest.raises(ap.ProvidersError) as e:  # nothing starts after shutdown
            await ap.overview(prov)
        assert e.value.status == 503

    run(flow())


@pytest.mark.parametrize("owner", ["request", "sign-in"])
def test_cancelled_while_the_server_starts_leaves_no_server(prov, owner):
    # #2591 review P2: cancellation while awaiting the address line escaped every cleanup.
    (prov.ctl / "slow_url").write_text("5")

    async def flow():
        call = ap.overview(prov) if owner == "request" else ap.begin_oauth(prov, *COPILOT)
        task = asyncio.create_task(call)
        await _until_started(prov.ctl)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert await _until_gone(prov.ctl) == []
        assert not ap._PROCS
        assert ap._slot(prov.engine_id)._value == ap.MAX_SERVERS  # the slot came back

    run(flow())


def test_concurrent_loads_run_at_most_two_servers_per_agent(prov, monkeypatch):
    peak = {"now": 0, "max": 0}
    real = ap._Server.start.__func__

    async def counted(cls, p):
        server = await real(cls, p)
        peak["now"] += 1
        peak["max"] = max(peak["max"], peak["now"])
        close = server.close

        async def closing():
            peak["now"] -= 1
            await close()

        server.close = closing
        return server

    monkeypatch.setattr(ap._Server, "start", classmethod(counted))

    async def flow():
        await asyncio.gather(*(ap.overview(prov) for _ in range(4)))

    run(flow())
    assert peak["max"] == ap.MAX_SERVERS
    assert alive_pids(prov.ctl) == []


# --- the manifest --------------------------------------------------------------------------------


def _manifest(**extra):
    base = Path(kinds.__file__).with_name("first_party") / "opencode2" / "plugin.toml"
    return base.read_text() + extra.get("append", "")


def test_the_kind_is_a_reviewed_vocabulary_word():
    assert ap.SERVE_KIND in kinds.PROVIDER_KINDS
    m = load_bytes(_manifest().encode(), name="plugin.toml", source="first-party")
    assert m.providers_kind == ap.SERVE_KIND
    bad = _manifest().replace('kind = "opencode2-serve"', 'kind = "anything"')
    with pytest.raises(ManifestError):
        load_bytes(bad.encode(), name="plugin.toml", source="first-party")


def test_a_store_with_a_launch_admission_cannot_have_providers():
    # The driver's server opens the store outside any admission (compaction's fence).
    held = _manifest().replace("[launch]\n", '[launch]\nadmission = "sqlite-store-shared"\n', 1)
    with pytest.raises(ManifestError, match="launch admission"):
        load_bytes(held.encode(), name="plugin.toml", source="first-party")


def test_the_opencode2_catalog_recipe_has_providers_and_no_signin():
    recipe = json.loads(
        (
            Path(__file__).resolve().parents[1] / "release/recipes/linux-x64/opencode2.json"
        ).read_text()
    )
    assert recipe["manifest"]["providers"] == {"kind": ap.SERVE_KIND}
    assert "signin" not in recipe["manifest"]


def test_only_the_send_function_talks_http():
    tree = ast.parse(Path(ap.__file__).read_text())
    callers = {
        fn.name
        for fn in ast.walk(tree)
        if isinstance(fn, ast.AsyncFunctionDef | ast.FunctionDef)
        for node in ast.walk(fn)
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "request"
    }
    assert callers == {"_send"}


# --- the routes ----------------------------------------------------------------------------------


@pytest.fixture
def client(prov, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from agent_sessions.routes import agent_providers as routes

    plain = SimpleNamespace(engine_id="plain", manifest=SimpleNamespace(providers_kind="none"))
    table = {"ocfake": prov, "plain": plain}
    monkeypatch.setattr(routes.registry, "get", lambda e: table.get(e), raising=True)
    app = FastAPI()
    calls = {"csrf": 0}

    def logged_in():
        return "admin"

    def csrf():
        calls["csrf"] += 1

    routes.register(app, logged_in=logged_in, csrf_guard=csrf)
    return TestClient(app), calls


def test_the_routes_drive_the_driver_and_refuse_the_rest(client):
    c, calls = client
    r = c.post("/api/agent-providers/ocfake")
    assert r.status_code == 200 and r.json()["providers"] == []
    assert calls["csrf"] == 1
    r = c.post(
        "/api/agent-providers/ocfake/integrations/anthropic/key",
        json={"key": SECRET, "label": "work"},
    )
    assert r.status_code == 200 and SECRET not in r.text
    cred = r.json()["providers"][0]["credentials"][0]["id"]
    assert c.delete(f"/api/agent-providers/ocfake/credentials/{cred}").status_code == 200
    assert c.post("/api/agent-providers/plain").status_code == 404
    assert c.post("/api/agent-providers/nope").status_code == 404
    extra = {"key": "k", "path": "/etc/passwd"}
    assert (
        c.post("/api/agent-providers/ocfake/integrations/anthropic/key", json=extra).status_code
        == 422
    )
    assert (
        c.put("/api/agent-providers/ocfake/default-model", json={"model": "x"}).status_code == 422
    )
    r = c.post("/api/agent-providers/ocfake/signin/status", json={"attempt": "nope"})
    assert r.status_code == 410


def test_every_route_takes_the_csrf_guard_and_none_is_a_get():
    from agent_sessions.routes import agent_providers as routes

    tree = ast.parse(Path(routes.__file__).read_text())
    seen = 0
    for node in ast.walk(tree):
        if not isinstance(node, ast.AsyncFunctionDef):
            continue
        for dec in node.decorator_list:
            if isinstance(dec, ast.Call) and isinstance(dec.func, ast.Attribute):
                seen += 1
                assert dec.func.attr in {"post", "put", "delete"}, node.name
                deps = {kw.arg: ast.unparse(kw.value) for kw in dec.keywords}
                assert deps.get("dependencies") == "write", node.name
    assert seen == 10


# --- the real binary (opt-in) --------------------------------------------------------------------


REAL = os.environ.get("AGENT_SESSIONS_TEST_OPENCODE2_BIN")


@pytest.mark.skipif(
    not REAL, reason="set AGENT_SESSIONS_TEST_OPENCODE2_BIN to an OpenCode 2 binary"
)
def test_real_binary_round_trip(prov, tmp_path):
    prov.entrypoint_path = lambda: REAL
    out = run(ap.overview(prov))
    assert len(out["integrations"]) > 100 and out["models"]
    out = run(ap.connect_key(prov, "openrouter", SECRET, "work", None))
    assert SECRET not in json.dumps(out)
    model = next(m["id"] for m in out["models"] if m["provider"] == "openrouter")
    out = run(ap.set_default_model(prov, model))
    assert out["default_model"] == model
    cred = out["providers"][0]["credentials"][0]["id"]
    out = run(ap.remove(prov, cred))
    assert out["providers"] == []
