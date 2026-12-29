"""Custom OpenAI-compatible providers on the agent's page (#2865): `agent_provider_config` and the
routes over it. The files are real, the model list's server is an `httpx.MockTransport`, and the
agent is `fake_opencode_serve.py` as in `test_agent_providers`."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import stat
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import pytest

from agent_sessions import agent_provider_config as conf
from agent_sessions import agent_providers as ap
from test_agent_providers import REAL, client, prov, run  # noqa: F401 — fixtures

KEY = "sk-SYNTHETIC-custom-71ce"
URL = "https://llm.example.com/v1"
MODELS = {"coder": {"name": "coder", "modelID": "coder"}}


def save(d: Path, cid="acme", **kw):
    args = {"create": True, "name": "Acme", "url": URL, "key": KEY, "keep_key": False}
    conf.save(d, cid, **{**args, "models": MODELS, **kw})


def config(d: Path) -> dict:
    return json.loads(next(p for p in d.glob("opencode.json*")).read_text())


def keys(d: Path) -> list[Path]:
    return sorted((d / conf.KEYS_DIR).glob("key-*"))


def row(d: Path, cid="acme") -> dict:
    return next(r for r in conf.listing(d)[0] if r["id"] == cid)


def refused(status: int, fn, *a, **kw) -> str:
    with pytest.raises(conf.ProvidersError) as e:
        fn(*a, **kw)
    assert e.value.status == status, e.value.detail
    assert KEY not in e.value.detail
    return e.value.detail


# --- files ---------------------------------------------------------------------------------------


def test_the_key_is_a_private_file_and_never_config_text(tmp_path):
    d = tmp_path / "opencode"
    save(d)
    (path,) = keys(d)
    assert path.read_text() == KEY
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
    text = (d / "opencode.jsonc").read_text()
    assert KEY not in text and KEY not in (d / conf.KEYS_DIR / conf.RECORD).read_text()
    assert config(d)["providers"]["acme"] == {
        "name": "Acme",
        "package": conf.PACKAGE,
        "settings": {"baseURL": URL, "apiKey": f"{{file:{path}}}"},
        "models": MODELS,
    }
    assert row(d)["key"] == "saved" and KEY not in json.dumps(conf.listing(d))


def test_every_other_setting_and_provider_survives(tmp_path):
    hand = {"name": "Mine", "settings": {"baseURL": "http://box:1/v1", "apiKey": "hand-secret"}}
    before = {"model": "opencode/big-pickle", "agent": {"x": {"ü": 1}}, "providers": {"mine": hand}}
    (tmp_path / "opencode.json").write_text(json.dumps(before))
    save(tmp_path)
    doc = config(tmp_path)
    assert doc["providers"].pop("acme") and doc == before
    conf.delete(tmp_path, "acme")
    assert config(tmp_path) == before
    assert keys(tmp_path) == []


def test_a_hand_written_provider_is_read_only_even_when_shaped_like_ours(tmp_path):
    ours = {"name": "Box", "package": conf.PACKAGE, "settings": {"baseURL": URL}, "models": MODELS}
    (tmp_path / "opencode.json").write_text(json.dumps({"providers": {"box": ours}}))
    save(tmp_path, key=None)  # there is a record now, and it does not name `box`
    assert row(tmp_path, "box") == {
        "id": "box",
        "name": "Box",
        "host": "llm.example.com",
        "editable": False,
    }
    refused(409, conf.delete, tmp_path, "box")
    refused(409, save, tmp_path, "box", create=False)
    refused(409, conf.saved_key, tmp_path, "box", URL)


def test_an_entry_edited_by_hand_becomes_read_only_and_keeps_its_key_file(tmp_path):
    save(tmp_path)
    doc = config(tmp_path)
    doc["providers"]["acme"]["headers"] = {"X": "1"}
    (tmp_path / "opencode.jsonc").write_text(json.dumps(doc))
    assert row(tmp_path)["editable"] is False
    save(tmp_path, "other", name="Other")  # its sweep must not touch the referenced file
    assert len(keys(tmp_path)) == 2


@pytest.mark.parametrize("broken", ["record", "comments", "two files", "symlink"])
def test_what_cannot_be_read_strictly_is_refused_and_deletes_nothing(tmp_path, broken):
    save(tmp_path)
    cfg = tmp_path / "opencode.jsonc"
    if broken == "record":
        (tmp_path / conf.KEYS_DIR / conf.RECORD).write_text("{nope")
    elif broken == "comments":
        cfg.write_text("// mine\n" + cfg.read_text())
    elif broken == "two files":
        (tmp_path / "opencode.json").write_text("{}")
    else:
        cfg.rename(tmp_path / "real")
        cfg.symlink_to(tmp_path / "real")
    before = cfg.read_text()
    rows, editable = conf.listing(tmp_path)
    assert editable is False and not any(r["editable"] for r in rows)
    refused(409, save, tmp_path, "other")
    refused(409, conf.delete, tmp_path, "acme")
    conf._sweep_keys(tmp_path)
    assert len(keys(tmp_path)) == 1 and cfg.read_text() == before


@pytest.mark.parametrize("step", [1, 2, 3])
def test_a_crash_at_any_write_leaves_a_working_owned_provider(tmp_path, monkeypatch, step):
    """The three rewrites of a save: record, config, record."""
    save(tmp_path)
    real, seen = conf._replace, {"n": 0}

    def crash(path, doc):
        seen["n"] += 1
        if seen["n"] == step:
            raise OSError("power cut")
        real(path, doc)

    monkeypatch.setattr(conf, "_replace", crash)
    with pytest.raises(OSError):
        save(tmp_path, create=False, key="sk-second", name="Acme 2")
    monkeypatch.setattr(conf, "_replace", real)
    now = row(tmp_path)
    assert now["editable"] is True and now["key"] == "saved"
    assert conf.saved_key(tmp_path, "acme", URL) == ("sk-second" if step == 3 else KEY)
    save(tmp_path, create=False, key="sk-third")  # the next write recovers and cleans up
    assert [k.read_text() for k in keys(tmp_path)] == ["sk-third"]


@pytest.mark.parametrize("step", [1, 2])
def test_a_crash_while_removing_never_leaves_a_reference_without_its_key(
    tmp_path, monkeypatch, step
):
    save(tmp_path)
    real, seen = conf._replace, {"n": 0}

    def crash(path, doc):
        seen["n"] += 1
        if seen["n"] == step:
            raise OSError("power cut")
        real(path, doc)

    monkeypatch.setattr(conf, "_replace", crash)
    with pytest.raises(OSError):
        conf.delete(tmp_path, "acme")
    monkeypatch.setattr(conf, "_replace", real)
    if step == 1:
        assert row(tmp_path)["key"] == "saved"
    save(tmp_path, "next", name="Next")
    assert len(keys(tmp_path)) == (2 if step == 1 else 1)


def _disk(monkeypatch, d: Path, fail_at: int | None = None, fail: Path | None = None) -> list[str]:
    """Record what reaches the disk, in order; fail the nth sync of ``d`` or below, or every sync
    of ``fail``. The folders above ``d`` are logged by their whole path."""
    log: list[str] = []
    fsync, replace, unlink = os.fsync, os.replace, Path.unlink
    dirs = {"n": 0}

    def name(p) -> str:
        n = Path(p).name
        return "key" if n.startswith("key-") else n

    def on_fsync(fd):
        path = os.readlink(f"/proc/self/fd/{fd}")
        if stat.S_ISDIR(os.fstat(fd).st_mode):
            ours = Path(path).is_relative_to(d)
            dirs["n"] += ours
            if (ours and dirs["n"] == fail_at) or Path(path) == fail:
                raise OSError("disk")
            log.append(f"sync {name(path)}/" if ours else f"above {path}")
        else:
            log.append("data " + ("key" if name(path) == "key" else "tmp"))
        fsync(fd)

    def on_replace(a, b):
        log.append(f"rename {name(b)}")
        replace(a, b)

    def on_unlink(self, *a, **kw):
        log.append(f"delete {name(self)}")
        unlink(self, *a, **kw)

    monkeypatch.setattr(conf.os, "fsync", on_fsync)
    monkeypatch.setattr(conf.os, "replace", on_replace)
    monkeypatch.setattr(Path, "unlink", on_unlink)
    return log


def _inside(log: list[str]) -> list[str]:
    return [x for x in log if not x.startswith("above ")]


def test_each_step_is_durable_before_the_next(tmp_path, monkeypatch):
    d = tmp_path / "opencode"
    save(d)
    with monkeypatch.context() as m:
        log = _disk(m, d)
        save(d, create=False, key="sk-second")
    keys_, conf_ = f"sync {conf.KEYS_DIR}/", "sync opencode/"
    record = ["data tmp", "rename managed.json", keys_]
    # The folder itself, the new key, the record (both digests), the config, the record, cleanup.
    want = [conf_, "data key", keys_, conf_, *record]
    want += ["data tmp", "rename opencode.jsonc", conf_, *record, "delete key"]
    assert _inside(log) == want
    with monkeypatch.context() as m:
        log = _disk(m, d)
        conf.delete(d, "acme")
    want = ["data tmp", "rename opencode.jsonc", conf_, conf_, *record, "delete key"]
    assert _inside(log) == want


@pytest.mark.parametrize("write", ["save", "default"])
@pytest.mark.parametrize("level", [0, 1, 2])
def test_a_retry_syncs_the_folders_an_earlier_attempt_left(tmp_path, monkeypatch, level, write):
    """The first attempt makes the folders and fails to sync one parent. They exist on the retry,
    which must still sync every parent before it writes anything."""
    d = tmp_path / "a" / "b" / "opencode"
    parents = [d.parent, d.parent.parent, tmp_path]

    def attempt():
        if write == "save":
            save(d)
        else:
            conf.write_default(d, "acme/m")

    with monkeypatch.context() as m:
        log = _disk(m, d, fail=parents[level])
        with pytest.raises(OSError):
            attempt()
    assert d.is_dir() and _inside(log) == []
    with monkeypatch.context() as m:
        log = _disk(m, d)
        attempt()
    before = log[: next(i for i, x in enumerate(log) if x.startswith("data "))]
    assert {f"above {p}" for p in parents} <= set(before)


def test_a_parent_this_user_cannot_write_is_left_alone(tmp_path, monkeypatch):
    d = tmp_path / "a" / "opencode"
    access = os.access
    with monkeypatch.context() as m:
        log = _disk(m, d)
        m.setattr(conf.os, "access", lambda p, mode: p != tmp_path and access(p, mode))
        save(d)
    assert {x for x in log if x.startswith("above ")} == {f"above {tmp_path / 'a'}"}


@pytest.mark.parametrize("nth", range(1, 7))
def test_a_failed_sync_stops_before_any_key_is_deleted(tmp_path, monkeypatch, nth):
    """A key change syncs six directories; whichever fails, the old key is still there."""
    save(tmp_path)
    old = keys(tmp_path)[0]
    with monkeypatch.context() as m:
        log = _disk(m, tmp_path, fail_at=nth)
        with pytest.raises(OSError):
            save(tmp_path, create=False, key="sk-second")
    assert "delete key" not in log and old.read_text() == KEY
    now = row(tmp_path)
    assert now["editable"] is True and now["key"] == "saved"


def test_the_saved_key_stays_with_its_origin(tmp_path):
    save(tmp_path)
    keep = {"create": False, "key": None, "keep_key": True}
    save(tmp_path, url="https://llm.example.com/v2", **keep)  # another path, same server
    assert conf.saved_key(tmp_path, "acme", URL) == KEY
    for other in (
        "https://evil.example.com/v1",
        "http://llm.example.com/v1",
        "https://llm.example.com:8443/v1",
    ):
        refused(422, save, tmp_path, url=other, **keep)
        refused(422, conf.saved_key, tmp_path, "acme", other)
    save(tmp_path, create=False, key=None, url="https://evil.example.com/v1")  # key removed
    assert row(tmp_path)["key"] == "none" and keys(tmp_path) == []


def test_a_missing_key_file_is_reported_and_cannot_be_kept(tmp_path):
    save(tmp_path)
    keys(tmp_path)[0].unlink()
    assert row(tmp_path)["key"] == "missing"
    refused(422, save, tmp_path, create=False, key=None, keep_key=True)


def test_a_default_model_the_provider_no_longer_offers_is_cleared(tmp_path):
    save(tmp_path)
    conf.write_default(tmp_path, "acme/coder")
    save(tmp_path, create=False)
    assert config(tmp_path)["model"] == "acme/coder"
    save(tmp_path, create=False, models={"b": {"name": "b", "modelID": "b"}})
    assert "model" not in config(tmp_path)
    conf.write_default(tmp_path, "opencode/big-pickle")
    conf.delete(tmp_path, "acme")
    assert config(tmp_path) == {"model": "opencode/big-pickle"}


# --- validation ----------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "url",
    [
        "",
        "ftp://x/v1",
        "https://",
        "https://u:p@x/v1",
        "https://x/v1?k=1",
        "https://x/v1#a",
        "https://{env:HOME}/v1",
        "https://x:99999/v1",
        "https://x/a b",
        None,
    ],
)
def test_bad_addresses_are_refused(url):
    refused(422, conf.check_url, url)


def test_names_and_models_cannot_carry_a_substitution():
    refused(422, conf.check_name, "{file:/etc/passwd}")
    refused(422, conf.check_models, [{"id": "{env:HOME}"}])
    assert conf.custom_id("Über Größe 2") == "uber-grosse-2"
    refused(422, conf.custom_id, "模型")


@pytest.mark.parametrize(
    "m",
    [
        {"id": "a", "context": 10},
        {"id": "a", "output": 10},
        {"id": "a", "context": 10, "output": 10},
        {"id": "a", "context": 10.5, "output": 1},
        {"id": "a", "context": True, "output": 1},
        {"id": "a", "context": 10**8, "output": 1},
        {"id": "a", "extra": 1},
    ],
)
def test_bad_limits_are_refused(m):
    refused(422, conf.check_models, [m])


def test_good_models():
    got = conf.check_models([{"id": "org/a:free", "context": 100, "output": 10}, {"id": "b"}])
    assert got["org/a:free"]["limit"] == {"context": 100, "output": 10}
    assert "limit" not in got["b"]
    refused(422, conf.check_models, [])
    refused(422, conf.check_models, [{"id": "a"}, {"id": "a"}])
    refused(422, conf.check_models, [{"id": f"m{i}"} for i in range(conf.MAX_MODELS + 1)])


# --- loading models ------------------------------------------------------------------------------


@pytest.fixture
def upstream(monkeypatch):
    """Answers every request with ``state["answer"]`` and records it."""
    state = {"seen": [], "addr": "93.184.216.34", "answer": httpx.Response(200, json={"data": []})}

    async def handler(request):
        state["seen"].append(request)
        answer = state["answer"]
        return await answer(request) if callable(answer) else answer

    async def resolve(host, port):
        return [state["addr"]]

    monkeypatch.setattr(conf, "_TRANSPORT", httpx.MockTransport(handler))
    monkeypatch.setattr(conf, "_resolve", resolve)
    conf._LOADING.clear()
    return state


def fetch(url=URL, key=KEY):
    return run(conf.fetch_models("e", url, key))


def test_the_list_comes_from_the_pinned_address_with_the_key(upstream):
    rows = [{"id": "a"}, {"id": "org/b"}, {"id": "a"}, {"id": "<script>"}, {"id": 3}, "x"]
    upstream["answer"] = httpx.Response(200, json={"data": rows})
    assert fetch() == {"models": ["a", "org/b"], "truncated": False}
    (req,) = upstream["seen"]
    assert str(req.url) == "https://93.184.216.34/v1/models"
    assert req.headers["host"] == "llm.example.com"
    assert req.headers["authorization"] == f"Bearer {KEY}"
    assert req.extensions["sni_hostname"] == "llm.example.com"


@pytest.mark.parametrize(
    ("answer", "says"),
    [
        (httpx.Response(401, text=f"bad {KEY}"), "refused the key (401)"),
        (httpx.Response(302, headers={"location": "http://169.254.169.254/"}), "(302)"),
        (httpx.Response(404), "no model list"),
        (httpx.Response(200, text="<html>"), "did not answer with a model list"),
        (httpx.Response(200, json={"data": "x"}), "did not answer with a model list"),
        (httpx.Response(200, content=b"x" * (conf.LOAD_BYTES + 1)), "too large"),
    ],
)
def test_a_bad_answer_is_a_fixed_message(upstream, answer, says):
    upstream["answer"] = answer
    assert says in refused(502, fetch)
    assert len(upstream["seen"]) == 1  # a redirect is never followed


def test_a_long_list_is_cut_and_says_so(upstream):
    upstream["answer"] = httpx.Response(200, json={"data": [{"id": f"m{i}"} for i in range(1500)]})
    got = fetch()
    assert len(got["models"]) == conf.LOAD_MODELS and got["truncated"] is True


def test_where_a_key_and_a_request_may_go(upstream):
    upstream["addr"] = "10.0.0.9"
    refused(422, fetch, "http://box.lan/v1")  # a key in clear text over the network
    assert fetch("http://box.lan/v1", None) == {"models": [], "truncated": False}
    refused(422, lambda: run(conf.check_address("http://box.lan/v1", has_key=True)))
    upstream["addr"] = "127.0.0.1"
    fetch("http://localhost:1234/v1")
    upstream["addr"] = "169.254.169.254"
    refused(422, fetch, "http://meta/v1", None)
    refused(422, lambda: run(conf.check_address("https://meta/v1", has_key=False)))
    assert len(upstream["seen"]) == 2


def test_the_time_limit_covers_the_lookup_and_a_third_load_is_refused(upstream, monkeypatch):
    monkeypatch.setattr(conf, "LOAD_SECONDS", 0.3)

    async def stuck(host, port):
        await asyncio.sleep(30)

    monkeypatch.setattr(conf, "_resolve", stuck)

    async def flow():
        jobs = (conf.fetch_models("e", URL, None) for _ in range(3))
        return await asyncio.gather(*jobs, return_exceptions=True)

    assert sorted(e.status for e in run(flow())) == [429, 504, 504]
    assert conf._LOADING["e"] == 0


# --- through the routes --------------------------------------------------------------------------

BASE = "/api/agent-providers/ocfake"


def test_add_load_edit_and_remove_through_the_routes(client, prov, upstream, caplog):  # noqa: F811
    caplog.set_level(logging.DEBUG)
    c, _ = client
    texts = []

    def call(method, path, status, body=None):
        r = c.request(method, BASE + path, json=body)
        texts.append(r.text)
        assert r.status_code == status, r.text
        return r.json()

    assert call("POST", "", 200)["custom"] == []
    new = {"name": "Acme Gateway", "base_url": URL + "/", "models": [{"id": "coder"}]}
    out = call("POST", "/custom", 200, {**new, "key": KEY})
    want = {"id": "acme-gateway", "name": "Acme Gateway", "host": "llm.example.com"}
    model = {"id": "coder", "context": None, "output": None}
    assert out["custom"] == [
        {**want, "editable": True, "base_url": URL, "key": "saved", "models": [model]}
    ]
    assert out["custom_editable"] is True
    # Offered at once, and accepted as the default model.
    assert "acme-gateway/coder" in [m["id"] for m in out["models"]]
    out = call("PUT", "/default-model", 200, {"model": "acme-gateway/coder"})
    assert out["default_model"] == "acme-gateway/coder"
    call("POST", "/custom", 409, new)
    call("POST", "/custom", 409, {**new, "name": "Anthropic"})  # would redirect the real one
    call("POST", "/custom", 409, {**new, "name": "OpenCode"})

    upstream["answer"] = httpx.Response(200, json={"data": [{"id": "coder"}]})
    load = {"base_url": URL, "provider": "acme-gateway"}
    assert call("POST", "/custom-models", 200, load)["models"] == ["coder"]
    assert upstream["seen"][-1].headers["authorization"] == f"Bearer {KEY}"
    n = len(upstream["seen"])
    call("POST", "/custom-models", 422, {**load, "base_url": "https://evil.example.com/v1"})
    assert len(upstream["seen"]) == n
    upstream["answer"] = httpx.Response(401, text=KEY)
    call("POST", "/custom-models", 502, load)

    edit = {**new, "name": "Acme 2", "key_action": "keep"}
    call("PUT", "/custom/acme-gateway", 422, {**edit, "base_url": "https://evil.example.com/v1"})
    call("PUT", "/custom/acme-gateway", 422, {**edit, "key": KEY})
    call("PUT", "/custom/acme-gateway", 422, {**edit, "key_action": "replace"})
    out = call("PUT", "/custom/acme-gateway", 200, edit)
    assert out["custom"][0]["name"] == "Acme 2" and out["custom"][0]["key"] == "saved"
    call("PUT", "/custom/nope", 404, edit)
    out = call("DELETE", "/custom/acme-gateway", 200)
    assert out["custom"] == [] and out["default_model"] is None
    assert keys(prov.config) == []
    assert KEY not in "".join(texts) and KEY not in caplog.text
    assert KEY not in (prov.ctl / "started.json").read_text()


def test_a_write_finishes_under_the_lock_when_its_request_is_cancelled(
    prov,  # noqa: F811
    upstream,
    monkeypatch,
):
    save(prov.config)
    entered, go = threading.Event(), threading.Event()
    real = conf.delete

    def slow(*a):
        entered.set()
        go.wait(5)
        real(*a)

    monkeypatch.setattr(conf, "delete", slow)

    async def flow():
        task = asyncio.create_task(ap.remove_custom(prov, "acme"))
        await asyncio.to_thread(entered.wait, 5)
        task.cancel()
        await asyncio.sleep(0.05)
        assert ap._lock(prov.engine_id).locked() and not task.done()
        go.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert not ap._lock(prov.engine_id).locked()

    run(flow())
    assert conf.listing(prov.config)[0] == []


# --- the real binary (opt-in) --------------------------------------------------------------------


def chat_server():
    """A real OpenAI-shaped chat server on loopback: `(server, [(path, authorization, model)])`."""
    seen = []

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["content-length"])))
            seen.append((self.path, self.headers.get("authorization"), body["model"]))
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.end_headers()
            for delta, end in (({"role": "assistant", "content": "PONG"}, None), ({}, "stop")):
                choice = {"index": 0, "delta": delta, "finish_reason": end}
                chunk = {"id": "x", "object": "chat.completion.chunk", "created": 1, "model": "m"}
                self.wfile.write(f"data: {json.dumps({**chunk, 'choices': [choice]})}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, seen


@pytest.mark.skipif(not REAL, reason="set AGENT_SESSIONS_TEST_OPENCODE2_BIN")
def test_real_binary_reaches_the_custom_server_with_the_key(prov, tmp_path):  # noqa: F811
    srv, seen = chat_server()
    prov.entrypoint_path = lambda: REAL
    key = 'sk-"quoted\\back-7'  # the file's text is substituted as text, never as JSON
    url = f"http://127.0.0.1:{srv.server_port}/v1"
    models = [{"id": "org/coder:v1", "context": 32768, "output": 4096}]
    out = run(ap.create_custom(prov, "Acme", url, key, models))
    assert "acme/org/coder:v1" in [m["id"] for m in out["models"]]
    env = {"PATH": os.environ["PATH"], "HOME": str(tmp_path / "home"), **prov.agent_env()}
    (tmp_path / "home").mkdir()
    done = subprocess.run(
        [REAL, "--standalone", "run", "--model", "acme/org/coder:v1", "Reply PONG"],
        env=env,
        cwd=tmp_path / "home",
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=40,
    )
    srv.shutdown()
    assert "PONG" in done.stdout, done.stderr[-500:]
    assert set(seen) == {("/v1/chat/completions", f"Bearer {key}", "org/coder:v1")}
