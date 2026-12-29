"""A signed-in remote MCP server (#2472) through the registry, the broker, the launcher's relay,
the check and the routes — against `mcp_oauth_fixture.OAuthFixture`. No third-party provider is
contacted."""

# ruff: noqa: F811 - `env` and `http_server` are pytest fixtures imported from test_mcp_servers

from __future__ import annotations

import io
import json
import threading
import time

import pytest

from agent_sessions import (
    mcp_check,
    mcp_launch,
    mcp_oauth,
    mcp_registry,
    secrets_broker,
    variables,
)
from agent_sessions import template_vars as store
from mcp_oauth_fixture import OAuthFixture
from test_mcp_servers import (  # noqa: F401 - `env` and `http_server` are fixtures
    LIB_KEY,
    _bind_shared,
    _check,
    _enable,
    _launch,
    _library_secret,
    _remote,
    env,
    http_server,
)

ORIGIN = "https://battlelab.example"


@pytest.fixture
def provider(env, monkeypatch):
    """A fixture provider factory, with this module's in-memory sign-in state reset."""
    for name in ("_pending", "_tokens", "_refused", "_flights"):
        monkeypatch.setattr(mcp_oauth, name, {})
    monkeypatch.setattr(secrets_broker, "_handed", {})
    monkeypatch.setattr(secrets_broker, "_forced", {})
    made: list[OAuthFixture] = []

    def make(**kw) -> OAuthFixture:
        fx = OAuthFixture(**kw)
        made.append(fx)
        return fx

    yield make
    for fx in made:
        fx.close()


def _server(fx: OAuthFixture, name: str = "oauth1") -> dict:
    return mcp_registry.create(
        {
            "name": name,
            "source": {"kind": "remote", "url": fx.resource},
            "settings": [
                {"key": "Authorization", "kind": "sign_in", "variable": f"{name}_sign_in"}
            ],
        }
    )


def _start(fx: OAuthFixture, rec: dict) -> tuple[str, str]:
    """Start a sign-in as the route does; returns the provider's ``(code, state)``."""
    basis = mcp_registry.grant_basis(rec)
    url = mcp_oauth.begin(rec["id"], rec["rev"], fx.resource, "sess", ORIGIN, basis)
    return fx.approve(url)


def _finish(rec: dict, code: str, state: str) -> dict:
    """Complete a sign-in as the callback does."""
    pending = mcp_oauth.take(state, "sess")
    grant = mcp_oauth.exchange(pending, code)
    mcp_registry.store_grant(rec["id"], pending.server_rev, grant, pending.basis)
    return grant


def _sign_in(fx: OAuthFixture, rec: dict) -> dict:
    return _finish(rec, *_start(fx, rec))


def _bind(pid: str, name: str = "oauth1_sign_in") -> None:
    store.bind_project(pid, [{"name": name, "kind": "secret_file", "ref": "global"}])


def _stored_grant(name: str = "oauth1_sign_in") -> dict | None:
    holder = mcp_registry._global_named(name)
    if holder is None or "file" not in holder:
        return None
    return mcp_oauth.parse_grant(store.file_bytes(holder))


def _ready(env, fx, name="oauth1"):
    """A signed-in server, checked and enabled for project beta."""
    rec = _server(fx, name)
    grant = _sign_in(fx, rec)
    _bind(env["beta"], f"{name}_sign_in")
    assert _check(rec["id"], env["beta"])["outcome"] == "passed"
    return _enable(rec["id"], [env["beta"]]), grant


def _session(env, key: str) -> str:
    """A live launch in project beta under ``key``; returns its capability token."""
    env["table"][key] = env["beta"]
    env["live"].add(key)
    return _launch(key)[1]


def _expire(grant: dict) -> None:
    mcp_oauth.drop_token(grant["grant_id"])


# ---- the setting --------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "setting, words",
    [
        ({"key": "X-Api-Key", "kind": "sign_in", "variable": "v"}, "Authorization header"),
        ({"key": "Authorization", "kind": "sign_in"}, "names a variable"),
        ({"key": "Authorization", "kind": "sign_in", "variable": "v", "prefix": "B "}, "fills in"),
        ({"key": "Authorization", "kind": "sign_in", "variable": "v", "value": "x"}, "fills in"),
    ],
)
def test_a_sign_in_setting_is_the_authorization_header_and_holds_no_value(env, setting, words):
    with pytest.raises(mcp_registry.RegistryError, match=words):
        mcp_registry.create(
            {
                "name": "bad",
                "source": {"kind": "remote", "url": "https://mcp.example/mcp"},
                "settings": [setting],
            }
        )


def test_a_grant_variable_belongs_to_one_server(provider):
    fx = provider()
    _server(fx, "oauth1")
    with pytest.raises(mcp_registry.RegistryError, match="holds the sign-in of oauth1"):
        mcp_registry.create(
            {
                "name": "other",
                "source": {"kind": "remote", "url": fx.resource},
                "settings": [
                    {"key": "Authorization", "kind": "sign_in", "variable": "oauth1_sign_in"}
                ],
            }
        )
    with pytest.raises(mcp_registry.RegistryError, match="holds the sign-in of oauth1"):
        mcp_registry.create(
            {
                "name": "other",
                "source": {"kind": "remote", "url": fx.resource},
                "settings": [{"key": "X-Key", "kind": "credential", "variable": "oauth1_sign_in"}],
            }
        )


# ---- the grant in Variables ---------------------------------------------------------------------


def test_a_long_refresh_token_is_kept_as_a_secret_file_and_survives_a_reload(env, provider):
    fx = provider(long_tokens=True)
    rec = _server(fx)
    assert mcp_registry.sign_in_state(rec) == {"variable": "oauth1_sign_in", "signed_in": False}
    assert mcp_registry.resolve(rec, mcp_registry.SHARED).missing == ("oauth1_sign_in",)
    grant = _sign_in(fx, rec)
    assert len(grant["refresh_token"]) > 2000  # more than a Variables secret may hold
    held = next(v for v in variables.library()["variables"] if v["name"] == "oauth1_sign_in")
    assert held["kind"] == "secret_file" and held["set"] is True and "value" not in held
    # read back from disk: the stores hold everything a restart needs
    assert _stored_grant() == grant
    state = mcp_registry.sign_in_state(mcp_registry.get(rec["id"]))
    assert state["signed_in"] is True and state["issuer_host"] == "127.0.0.1"
    assert state["needs_sign_in"] is False
    assert grant["refresh_token"] not in json.dumps(state)
    # shared resolves; a project reaches the grant only through its binding
    assert mcp_registry.resolve(rec, mcp_registry.SHARED).missing == ()
    assert mcp_registry.resolve(rec, env["beta"]).missing == ("oauth1_sign_in",)
    _bind(env["beta"])
    assert mcp_registry.resolve(rec, env["beta"]).sources == {"oauth1_sign_in": "shared"}


def test_a_grant_for_another_address_resolves_as_missing(env, provider):
    fx, other = provider(), provider()
    rec = _server(fx)
    grant = _sign_in(fx, rec)
    holder = mcp_registry._global_named("oauth1_sign_in")
    forged = mcp_oauth.dump_grant({**grant, "resource": other.resource})
    variables.put_file(holder["id"], forged, "sign-in.json", holder["updated_at"])
    assert mcp_registry.resolve(rec, mcp_registry.SHARED).missing == ("oauth1_sign_in",)


def test_rotation_keeps_the_check_and_a_new_sign_in_stales_it(env, provider):
    fx = provider(rotate=True, long_tokens=True)
    rec, grant = _ready(env, fx)
    before = mcp_registry.resolve(rec, env["beta"]).digest
    _expire(grant)
    _, token = _launch("claude:b1")
    assert secrets_broker.handle(token, "mcp", rec["id"])["ok"] is True  # renewed, rotated
    rotated = _stored_grant()
    assert rotated["grant_id"] == grant["grant_id"]
    assert (
        rotated["refresh_token"] != grant["refresh_token"] and len(rotated["refresh_token"]) > 2000
    )
    assert mcp_registry.resolve(rec, env["beta"]).digest == before
    row = mcp_registry.status(rec, [env["beta"]])["projects"][0]
    assert row["check"] == "passed" and row["delivered"] is True
    # a new sign-in is a new grant: it needs its own check
    again = _sign_in(fx, rec)
    assert again["grant_id"] != grant["grant_id"]
    assert mcp_registry.resolve(rec, env["beta"]).digest != before
    assert mcp_registry.status(rec, [env["beta"]])["projects"][0]["check"] == "stale"
    assert secrets_broker.handle(token, "mcp", rec["id"])["error"] == "check_required"
    assert mcp_oauth.cached_token(grant["grant_id"]) is None  # the old grant's token is gone


# ---- delivery -----------------------------------------------------------------------------------


def test_delivery_carries_a_bearer_token_and_its_end_and_never_the_grant(env, provider):
    fx = provider(long_tokens=True)
    rec, grant = _ready(env, fx)
    _, token = _launch("claude:b1")
    got = secrets_broker.handle(token, "mcp", rec["id"])
    body = json.loads(open(got["path"]).read())
    access = body["headers"]["Authorization"].removeprefix("Bearer ")
    assert access in fx.access and body["expires_at"] > time.time() + 3000
    assert grant["refresh_token"] not in json.dumps(body)
    # another project's agent gets nothing; agents never see the grant as a secret
    _, other = _launch("claude:a1")
    assert secrets_broker.handle(other, "mcp", rec["id"])["error"] == "not_enabled"
    assert secrets_broker.handle(token, "list") == {"ok": True, "secrets": []}
    assert secrets_broker.handle(token, "path", "oauth1_sign_in")["ok"] is False


def test_an_expired_token_is_minted_once_for_concurrent_sessions(env, provider):
    fx = provider(rotate=True)
    rec, grant = _ready(env, fx)
    _expire(grant)
    calls = len(fx.token_calls)
    fx.stall.set()
    replies: list[dict] = []
    tokens = [_session(env, f"claude:b{n}") for n in range(1, 5)]

    def go(tok):
        replies.append(secrets_broker.handle(tok, "mcp", rec["id"]))

    threads = [threading.Thread(target=go, args=(t,)) for t in tokens]
    for t in threads:
        t.start()
    time.sleep(0.3)
    fx.release.set()
    for t in threads:
        t.join(10)
    assert [r.get("ok") for r in replies] == [True] * 4
    assert len(fx.token_calls) == calls + 1  # one refresh token spent, not four
    handed = {json.loads(open(r["path"]).read())["headers"]["Authorization"] for r in replies}
    assert len(handed) == 1


def test_a_stalled_provider_never_holds_up_an_unrelated_delivery(
    env, provider, http_server, monkeypatch
):
    fx = provider()
    rec, grant = _ready(env, fx)
    # an ordinary server with a fixed credential, enabled for the same project
    _library_secret()
    _bind_shared(env["beta"])
    plain = _remote(http_server["url"])
    assert _check(plain["id"], env["beta"])["outcome"] == "passed"
    plain = _enable(plain["id"], [env["beta"]])
    _expire(grant)
    fx.stall.set()
    monkeypatch.setattr(mcp_oauth, "RENEW_WAIT_S", 3.0)
    slow, fast = _session(env, "claude:b1"), _session(env, "claude:b2")
    result: dict = {}
    waiter = threading.Thread(
        target=lambda: result.update(secrets_broker.handle(slow, "mcp", rec["id"]))
    )
    started = time.monotonic()
    waiter.start()
    time.sleep(0.3)  # the signed-in delivery is now waiting on the provider, outside the fence
    t0 = time.monotonic()
    got = secrets_broker.handle(fast, "mcp", plain["id"])
    assert got["ok"] is True and time.monotonic() - t0 < 1.0
    waiter.join(10)
    assert result == {"ok": False, "error": "sign_in_unavailable"}
    assert time.monotonic() - started < mcp_oauth.RENEW_WAIT_S + 2  # the cap, not the stall
    assert json.loads(open(got["path"]).read())["headers"] == {"Authorization": f"Bearer {LIB_KEY}"}


def _renew_blocked(monkeypatch):
    """Hold the renewal thread right before it talks to the provider."""
    reached, go = threading.Event(), threading.Event()

    def hook(gid):
        reached.set()
        go.wait(10)

    monkeypatch.setattr(mcp_oauth, "_before_renew", hook)
    return reached, go


def test_a_renewal_that_finishes_after_a_sign_out_restores_nothing(env, provider, monkeypatch):
    fx = provider(rotate=True)
    rec, grant = _ready(env, fx)
    _expire(grant)
    reached, go = _renew_blocked(monkeypatch)
    _, token = _launch("claude:b1")
    result: dict = {}
    t = threading.Thread(
        target=lambda: result.update(secrets_broker.handle(token, "mcp", rec["id"]))
    )
    t.start()
    assert reached.wait(5)
    assert mcp_registry.sign_out(rec["id"]) == {"signed_out": True, "revoked": True}
    go.set()
    t.join(10)
    assert result["ok"] is False
    assert _stored_grant() is None  # the late, rotated token was not written back
    assert mcp_oauth.cached_token(grant["grant_id"]) is None
    assert mcp_registry.sign_in_state(mcp_registry.get(rec["id"]))["signed_in"] is False


def test_a_renewal_that_finishes_after_a_newer_sign_in_overwrites_nothing(
    env, provider, monkeypatch
):
    fx = provider(rotate=True)
    rec, grant = _ready(env, fx)
    _expire(grant)
    reached, go = _renew_blocked(monkeypatch)
    _, token = _launch("claude:b1")
    result: dict = {}
    t = threading.Thread(
        target=lambda: result.update(secrets_broker.handle(token, "mcp", rec["id"]))
    )
    t.start()
    assert reached.wait(5)
    monkeypatch.setattr(mcp_oauth, "_before_renew", None)
    newer = _sign_in(fx, rec)
    go.set()
    t.join(10)
    assert result["ok"] is False
    assert _stored_grant() == newer
    assert mcp_oauth.cached_token(grant["grant_id"]) is None
    assert mcp_oauth.cached_token(newer["grant_id"]) is not None


def test_a_refused_renewal_means_needs_sign_in_in_words(env, provider):
    fx = provider()
    rec, grant = _ready(env, fx)
    _expire(grant)
    fx.invalid_grant = True
    _, token = _launch("claude:b1")
    assert secrets_broker.handle(token, "mcp", rec["id"]) == {
        "ok": False,
        "error": "sign_in_required",
    }
    assert "new sign-in" in mcp_launch.REASONS["sign_in_required"]
    state = mcp_registry.sign_in_state(mcp_registry.get(rec["id"]))
    assert state["signed_in"] is True and state["needs_sign_in"] is True
    audit = secrets_broker.access_log(f"mcp:{rec['id']}")
    assert audit[0]["outcome"] == "refused" and audit[0]["reason"] == "sign_in_required"


def test_a_launcher_asking_again_for_the_token_it_holds_gets_a_new_one_once(env, provider):
    fx = provider()
    rec, _grant = _ready(env, fx)
    _, token = _launch("claude:b1")

    def handed() -> str:
        got = secrets_broker.handle(token, "mcp", rec["id"])
        return json.loads(open(got["path"]).read())["headers"]["Authorization"]

    first = handed()
    calls = len(fx.token_calls)
    second = handed()  # the same capability asks again: it was answered 401 with `first`
    assert second != first and len(fx.token_calls) == calls + 1
    third = handed()  # and again at once: bounded, the provider is not asked a second time
    assert third == second and len(fx.token_calls) == calls + 1


# ---- the relay ----------------------------------------------------------------------------------


def _relay(fx, token, expires_at, refetch):
    out = io.BytesIO()
    relay = mcp_launch.Relay(
        fx.resource,
        {"Authorization": f"Bearer {token}"},
        out,
        expires_at=expires_at,
        refetch=refetch,
    )
    return relay, out


def _lines(out: io.BytesIO) -> list[dict]:
    return [json.loads(line) for line in out.getvalue().splitlines() if line.strip()]


def _call(n: int) -> tuple[dict, bytes]:
    msg = {"jsonrpc": "2.0", "id": n, "method": "tools/list"}
    return msg, json.dumps(msg).encode()


def test_the_relay_renews_before_the_token_ends_and_once_after_a_401(provider):
    fx = provider()
    first = fx._issue("c")["access_token"]
    asked: list[int] = []

    def refetch():
        asked.append(1)
        return {
            "headers": {"Authorization": "Bearer " + fx._issue("c")["access_token"]},
            "expires_at": time.time() + 3600,
        }

    relay, out = _relay(fx, first, time.time() + 3600, refetch)
    relay._post(*_call(1))
    assert asked == [] and "result" in _lines(out)[0]
    # about to end (the broker's own margin for this token has been reached) → asked BEFORE
    relay.renew_at = time.time() - 1
    relay._post(*_call(2))
    assert len(asked) == 1 and "result" in _lines(out)[1]
    # the server stops accepting the token mid-session → one renewal, one retry, answered
    fx.access.clear()
    relay._post(*_call(3))
    assert len(asked) == 2 and "result" in _lines(out)[2]
    relay.client.close()


def test_the_relay_retries_once_and_then_says_so(provider):
    fx = provider()
    stale = fx._issue("c")["access_token"]
    fx.access.clear()
    asked: list[int] = []

    def refetch():
        asked.append(1)
        return {"headers": {"Authorization": f"Bearer {stale}"}, "expires_at": time.time() + 3600}

    relay, out = _relay(fx, stale, time.time() + 3600, refetch)
    relay._post(*_call(1))
    assert asked == [1]
    assert "refused this sign-in" in _lines(out)[0]["error"]["message"]

    def refused():
        raise mcp_launch.Refused(mcp_launch.REASONS["sign_in_required"], "sign_in_required")

    relay.refetch = refused
    relay._post(*_call(2))
    assert "new sign-in" in _lines(out)[1]["error"]["message"]
    # without a sign-in the relay behaves as before: a 401 is a 401
    plain, out2 = _relay(fx, stale, None, None)
    plain._post(*_call(3))
    assert _lines(out2)[0]["error"]["message"].startswith("HTTP 401")
    relay.client.close()
    plain.client.close()


def _counting(fx):
    """How many requests reached the provider's MCP endpoint so far."""
    return len(fx.mcp_calls)


@pytest.mark.parametrize("code", ["project_changed", "server_disabled", "credentials_missing"])
def test_a_refused_proactive_renewal_sends_nothing_and_retires_the_token(provider, code):
    """The broker WITHDREW the server (the session moved project, the server was disabled, the
    operator signed out). The provider would still accept the old token: it must never see it."""
    fx = provider()
    token = fx._issue("c")["access_token"]
    asked: list[int] = []

    def refetch():
        asked.append(1)
        raise mcp_launch.Refused(mcp_launch.REASONS[code], code)

    relay, out = _relay(fx, token, time.time() + 3600, refetch)
    relay.renew_at = time.time() - 1  # the margin has been reached
    before = _counting(fx)
    relay._post(*_call(1))
    assert _counting(fx) == before  # zero upstream calls
    assert _lines(out)[0]["error"]["message"] == mcp_launch.REASONS[code]
    assert "Authorization" not in relay.headers and relay.withdrawn
    # every later request too, without asking the broker again and without the token
    relay._post(*_call(2))
    relay._post(*_call(3))
    assert _counting(fx) == before and asked == [1]
    assert [m["error"]["message"] for m in _lines(out)] == [mcp_launch.REASONS[code]] * 3
    relay.client.close()


def test_a_renewal_that_merely_could_not_happen_uses_the_token_only_while_it_lasts(provider):
    fx = provider()
    token = fx._issue("c")["access_token"]

    def refetch():
        raise mcp_launch.Refused(mcp_launch.REASONS["sign_in_unavailable"], "sign_in_unavailable")

    relay, out = _relay(fx, token, time.time() + 30, refetch)
    relay.renew_at = time.time() - 1
    before = _counting(fx)
    relay._post(*_call(1))  # not renewable just now, but the token has not ended: used
    assert _counting(fx) == before + 1 and "result" in _lines(out)[0]
    assert relay.withdrawn is None and "Authorization" in relay.headers
    relay.expires_at = time.time() - 1  # now it has ended
    relay._post(*_call(2))
    assert _counting(fx) == before + 1  # never sent with a token known to be over
    assert "could not be renewed" in _lines(out)[1]["error"]["message"]
    relay.client.close()


def test_a_401_answered_by_a_withdrawal_retires_the_token_too(provider):
    fx = provider()
    token = fx._issue("c")["access_token"]
    fx.access.clear()  # the provider refuses it

    def refetch():
        raise mcp_launch.Refused(mcp_launch.REASONS["not_enabled"], "not_enabled")

    relay, out = _relay(fx, token, time.time() + 3600, refetch)
    relay._post(*_call(1))
    before = _counting(fx)
    relay._post(*_call(2))
    assert _counting(fx) == before and relay.withdrawn == mcp_launch.REASONS["not_enabled"]
    assert [m["error"]["message"] for m in _lines(out)] == [mcp_launch.REASONS["not_enabled"]] * 2
    relay.client.close()


# ---- the check ----------------------------------------------------------------------------------


def test_a_check_mints_a_token_and_withholds_the_token_itself(env, provider):
    fx = provider(long_tokens=True)
    fx.echo = True  # the server leaks the presented header through serverInfo
    rec = _server(fx)
    grant = _sign_in(fx, rec)
    _expire(grant)  # the check has to mint
    row = _check(rec["id"], mcp_registry.SHARED)
    assert row["outcome"] == "passed" and row["tools"] == ["whoami"]
    access = mcp_oauth.held_tokens(grant["grant_id"])[0]
    blob = json.dumps(mcp_registry.checks(rec["id"]))
    assert access not in blob and _stored_grant()["refresh_token"] not in blob


def test_a_check_of_a_signed_out_or_refused_server_fails_in_words(env, provider):
    fx = provider()
    rec = _server(fx)
    row = _check(rec["id"], mcp_registry.SHARED)
    assert row["outcome"] == "failed" and "oauth1_sign_in" in row["steps"][0]["detail"]
    grant = _sign_in(fx, rec)
    _expire(grant)
    fx.invalid_grant = True
    row = _check(rec["id"], mcp_registry.SHARED)
    assert row["outcome"] == "failed"
    assert row["steps"][-1] == {
        "step": "sign-in",
        "ok": False,
        "detail": "the provider refused the renewal; sign in again",
    }


# ---- duplicate ----------------------------------------------------------------------------------


def test_a_duplicate_gets_its_own_sign_in_and_neither_touches_the_other(env, provider):
    fx = provider()
    rec, grant = _ready(env, fx)
    with pytest.raises(mcp_registry.RegistryError, match="its own sign-in"):
        mcp_registry.duplicate(
            rec["id"],
            {"name": "oauth2", "variables": {"oauth1_sign_in": "oauth1_sign_in"}},
            rec["updated_at"],
        )
    copy = mcp_registry.duplicate(rec["id"], {"name": "oauth2"}, rec["updated_at"])
    assert mcp_registry.sign_in_setting(copy)["variable"] == "oauth2_sign_in"
    assert mcp_registry.sign_in_state(copy) == {"variable": "oauth2_sign_in", "signed_in": False}
    assert copy["projects"] == [] and mcp_registry.checks(copy["id"]) == []
    # the copy signs in on its own: a different grant, a different token
    second = _sign_in(fx, copy)
    assert second["grant_id"] != grant["grant_id"]
    assert _stored_grant("oauth1_sign_in") == grant and _stored_grant("oauth2_sign_in") == second
    _bind(env["beta"], "oauth2_sign_in")
    assert _check(copy["id"], env["beta"])["outcome"] == "passed"
    # signing the original out leaves the copy signed in, cached and checked
    mcp_registry.sign_out(rec["id"])
    assert _stored_grant("oauth1_sign_in") is None
    assert _stored_grant("oauth2_sign_in") == second
    assert mcp_oauth.cached_token(second["grant_id"]) is not None
    copy = mcp_registry.get(copy["id"])
    assert mcp_registry.status(copy, [env["beta"]])["projects"][0]["check"] == "passed"
    # and the other way round
    again = _sign_in(fx, mcp_registry.get(rec["id"]))
    mcp_registry.sign_out(copy["id"])
    assert _stored_grant("oauth1_sign_in") == again
    assert mcp_oauth.cached_token(again["grant_id"]) is not None


def test_sign_out_completes_when_the_provider_does_not_answer(env, provider):
    fx = provider()
    rec, grant = _ready(env, fx)
    fx.revoke_status = 503
    assert mcp_registry.sign_out(rec["id"]) == {"signed_out": True, "revoked": False}
    assert _stored_grant() is None and mcp_oauth.cached_token(grant["grant_id"]) is None
    _, token = _launch("claude:b1")
    assert secrets_broker.handle(token, "mcp", rec["id"])["error"] == "credentials_missing"
    assert mcp_registry.sign_out(rec["id"]) == {"signed_out": True, "revoked": False}  # again


def test_a_sign_in_for_a_server_that_moved_is_not_kept(env, provider):
    fx = provider()
    rec = _server(fx)
    code, state = _start(fx, rec)
    mcp_registry.update(rec["id"], {"probe": {"tool": "whoami"}}, rec["updated_at"])  # rev moves
    with pytest.raises(mcp_registry.Conflict, match="changed while you were signing in"):
        _finish(rec, code, state)
    assert _stored_grant() is None


def test_a_callback_that_arrives_after_a_sign_out_resurrects_nothing(env, provider):
    fx = provider()
    rec = _server(fx)
    first = _sign_in(fx, rec)
    # A second sign-in is on its way back from the provider when the operator signs out.
    code, state = _start(fx, rec)
    pending = mcp_oauth.take(state, "sess")  # the callback has begun
    mcp_registry.sign_out(rec["id"])
    late = mcp_oauth.exchange(pending, code)
    with pytest.raises(mcp_registry.Conflict, match="changed while you were signing in"):
        mcp_registry.store_grant(rec["id"], pending.server_rev, late, pending.basis)
    assert _stored_grant() is None
    assert mcp_registry.sign_in_state(mcp_registry.get(rec["id"]))["signed_in"] is False
    assert first["grant_id"] != late["grant_id"]


@pytest.mark.parametrize("holder", ["absent", "empty"])
def test_a_callback_past_its_state_is_stopped_by_a_sign_out_with_nothing_to_clear(
    env, provider, holder
):
    """The sign-out's tombstone: with no grant stored, the holder looks the same before and
    after a sign-out (absent, or empty), and the callback already took its pending state, so
    only the server's sign-out generation can tell it that a sign-out happened."""
    fx = provider()
    rec = _server(fx)
    if holder == "empty":
        _sign_in(fx, rec)
        mcp_registry.sign_out(rec["id"])  # the record stays, unset
        assert "file" not in mcp_registry._global_named("oauth1_sign_in")
    else:
        assert mcp_registry._global_named("oauth1_sign_in") is None
    code, state = _start(fx, mcp_registry.get(rec["id"]))
    pending = mcp_oauth.take(state, "sess")  # the callback has begun
    assert mcp_registry.sign_out(rec["id"]) == {"signed_out": True, "revoked": False}
    late = mcp_oauth.exchange(pending, code)
    with pytest.raises(mcp_registry.Conflict, match="changed while you were signing in"):
        mcp_registry.store_grant(rec["id"], pending.server_rev, late, pending.basis)
    assert _stored_grant() is None
    assert mcp_registry.sign_in_state(mcp_registry.get(rec["id"]))["signed_in"] is False
    # and a sign-in started AFTER that sign-out works
    assert _stored_grant() is None and _sign_in(fx, mcp_registry.get(rec["id"])) == _stored_grant()


def test_a_sign_out_that_lands_during_the_write_takes_the_grant_out_again(
    env, provider, monkeypatch
):
    fx = provider()
    rec = _server(fx)
    code, state = _start(fx, rec)
    pending = mcp_oauth.take(state, "sess")
    grant = mcp_oauth.exchange(pending, code)
    real = variables.put_file

    def put_then_sign_out(*a, **kw):
        out = real(*a, **kw)
        # the operator signs out right after the bytes land, before the callback re-reads
        doc_gen = mcp_registry.get(rec["id"]).get("sign_out_gen", 0)
        with mcp_registry.fence():
            doc = mcp_registry.read()
            mcp_registry._find(doc, rec["id"])["sign_out_gen"] = doc_gen + 1
            mcp_registry._write(doc)
        return out

    monkeypatch.setattr(variables, "put_file", put_then_sign_out)
    with pytest.raises(mcp_registry.Conflict):
        mcp_registry.store_grant(rec["id"], pending.server_rev, grant, pending.basis)
    assert _stored_grant() is None and mcp_oauth.cached_token(grant["grant_id"]) is None


def test_sign_out_ends_a_sign_in_that_is_still_at_the_provider(env, provider):
    fx = provider()
    rec = _server(fx)
    _sign_in(fx, rec)
    code, state = _start(fx, rec)
    mcp_registry.sign_out(rec["id"])
    with pytest.raises(mcp_oauth.Refused, match="expired or was already used"):
        _finish(rec, code, state)
    assert _stored_grant() is None


def test_an_older_callback_never_replaces_a_newer_sign_in(env, provider):
    fx = provider()
    rec = _server(fx)
    _sign_in(fx, rec)
    code, state = _start(fx, rec)
    pending = mcp_oauth.take(state, "sess")  # the older callback has begun
    newer = _sign_in(fx, rec)  # a newer sign-in completes first
    older = mcp_oauth.exchange(pending, code)
    with pytest.raises(mcp_registry.Conflict):
        mcp_registry.store_grant(rec["id"], pending.server_rev, older, pending.basis)
    assert _stored_grant() == newer
    # and two first sign-ins racing: the second finds the record the first created
    other = _server(fx, "oauth9")
    c1, s1 = _start(fx, other)
    p1 = mcp_oauth.take(s1, "sess")
    winner = _sign_in(fx, other)
    with pytest.raises(mcp_registry.Conflict):
        mcp_registry.store_grant(other["id"], p1.server_rev, mcp_oauth.exchange(p1, c1), p1.basis)
    assert _stored_grant("oauth9_sign_in") == winner


def _secret_file(name: str, content: bytes | None, *, agent_access: bool = False) -> dict:
    made = variables.create({"name": name, "kind": "secret_file"})
    if content is not None:
        made = variables.put_file(made["id"], content, "notes.txt", made["updated_at"])
    if agent_access:
        made = variables.update(made["id"], {"agent_access": True}, made["updated_at"])
    return made


def test_a_sign_in_never_adopts_a_secret_file_that_is_not_its_own(env, provider):
    fx = provider()
    precious = b"the operator's own file, nothing to do with a sign-in"
    _secret_file("oauth1_sign_in", precious)
    # refused where the name is chosen: the pages cannot see secret files, the registry can
    with pytest.raises(mcp_registry.RegistryError, match="already in use"):
        _server(fx)
    plain = mcp_registry.create(
        {"name": "oauth1", "source": {"kind": "remote", "url": fx.resource}}
    )
    sign_in = [{"key": "Authorization", "kind": "sign_in", "variable": "oauth1_sign_in"}]
    with pytest.raises(mcp_registry.RegistryError, match="already in use"):
        mcp_registry.update(plain["id"], {"settings": sign_in}, plain["updated_at"])
    holder = mcp_registry._global_named("oauth1_sign_in")
    assert store.file_bytes(holder) == precious  # untouched


def test_a_file_that_appears_under_the_name_after_the_setting_is_saved_is_not_overwritten(
    env, provider
):
    fx = provider()
    rec = _server(fx)
    code, state = _start(fx, rec)  # nothing under the name when the sign-in starts
    precious = b"created by the operator while the sign-in was at the provider"
    _secret_file("oauth1_sign_in", precious, agent_access=True)
    with pytest.raises(mcp_registry.Conflict):
        _finish(rec, code, state)
    # a NEW sign-in sees the record and still refuses it: not its own, and agent-readable
    with pytest.raises(mcp_registry.RegistryError, match="readable by agents|already in use"):
        _sign_in(fx, mcp_registry.get(rec["id"]))
    assert store.file_bytes(mcp_registry._global_named("oauth1_sign_in")) == precious


def test_a_grant_whose_file_agents_may_read_is_not_delivered(env, provider):
    fx = provider()
    rec, grant = _ready(env, fx)
    holder = mcp_registry._global_named("oauth1_sign_in")
    variables.update(holder["id"], {"agent_access": True}, holder["updated_at"])
    # the operator opened the grant's file to agents: the sign-in counts as missing at once
    assert mcp_registry.resolve(rec, env["beta"]).missing == ("oauth1_sign_in",)
    assert mcp_registry.sign_in_state(rec)["signed_in"] is False
    _, token = _launch("claude:b1")
    assert secrets_broker.handle(token, "mcp", rec["id"])["error"] == "credentials_missing"
    with pytest.raises(mcp_registry.RegistryError, match="readable by agents"):
        _sign_in(fx, mcp_registry.get(rec["id"]))


@pytest.mark.parametrize("expires_in", [60, 30, 12])
def test_a_provider_with_short_lived_tokens_is_usable(env, provider, expires_in):
    fx = provider(expires_in=expires_in)
    rec = _server(fx)
    grant = _sign_in(fx, rec)
    token, expires_at = mcp_oauth.cached_token(grant["grant_id"])  # usable, not "about to end"
    renew_at = mcp_oauth.renew_at(grant["grant_id"])
    assert expires_at - renew_at == pytest.approx(expires_in / 2, abs=1.5)
    calls = len(fx.token_calls)
    row = _check(rec["id"], mcp_registry.SHARED)
    assert row["outcome"] == "passed"
    assert len(fx.token_calls) == calls  # the check used the token it had; no renewal per step
    _bind(env["beta"])
    _enable(rec["id"], [env["beta"]])
    _, cap = _launch("claude:b1")
    body = json.loads(open(secrets_broker.handle(cap, "mcp", rec["id"])["path"]).read())
    assert body["expires_at"] - body["renew_at"] == pytest.approx(expires_in / 2, abs=1.5)


def test_a_token_too_short_to_use_is_refused_in_words(env, provider):
    fx = provider(expires_in=5)
    rec = _server(fx)
    with pytest.raises(mcp_oauth.Refused, match="end too soon"):
        _sign_in(fx, rec)
    assert _stored_grant() is None


def test_a_grant_too_large_for_the_vault_is_refused_in_words(env, provider, monkeypatch):
    from agent_sessions import vault_files

    fx = provider(long_tokens=True)
    rec = _server(fx)
    monkeypatch.setattr(vault_files, "MAX_BYTES", 1024)
    with pytest.raises(mcp_registry.RegistryError, match="too large for BattleLab to keep"):
        _sign_in(fx, rec)
    assert _stored_grant() is None


# ---- the routes ---------------------------------------------------------------------------------


def test_the_routes_sign_in_and_out_and_never_return_a_token(env, provider, auth_cfg):
    from fastapi.testclient import TestClient

    from agent_sessions.main import create_app

    fx = provider(long_tokens=True)
    client = TestClient(create_app(auth_cfg), base_url="https://testserver")
    anonymous = client.post("/api/mcp/oauth/callback", json={"state": "x", "code": "y"})
    assert anonymous.status_code in (401, 403)
    client.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        headers={"Origin": auth_cfg.origin},
        follow_redirects=False,
    )
    csrf = client.get("/api/config").json()["csrf"]
    headers = {"X-CSRF-Token": csrf, "Origin": auth_cfg.origin}
    body = {
        "name": "oauth1",
        "source": {"kind": "remote", "url": fx.resource},
        "settings": [{"key": "Authorization", "kind": "sign_in", "variable": "oauth1_sign_in"}],
    }
    sid = client.post("/api/mcp/servers", json=body, headers=headers).json()["id"]
    assert client.post(f"/api/mcp/servers/{sid}/sign-in").status_code == 403  # no CSRF, no Origin
    started = client.post(f"/api/mcp/servers/{sid}/sign-in", headers=headers)
    assert started.status_code == 200
    url = started.json()["authorize_url"]
    assert url.startswith(fx.issuer + "/authorize?")
    assert "redirect_uri=https%3A%2F%2Fyour-domain.example%2Flibrary%2Fmcp%2Fsign-in" in url
    code, state = fx.approve(url)

    def back(**body):
        return client.post("/api/mcp/oauth/callback", json=body, headers=headers)

    # a mutation like any other: no CSRF header, no completion (and the state is not spent)
    assert (
        client.post("/api/mcp/oauth/callback", json={"state": state, "code": code}).status_code
        == 403
    )
    # the provider declined
    assert back(state=state, error="access_denied").json() == {
        "server_id": sid,
        "outcome": "declined",
    }
    # that state is spent
    assert back(state=state, code=code).json() == {"server_id": None, "outcome": "expired"}
    assert back(code=code).status_code == 422
    # a full sign-in
    started = client.post(f"/api/mcp/servers/{sid}/sign-in", headers=headers)
    code, state = fx.approve(started.json()["authorize_url"])
    done = back(state=state, code=code)
    assert done.status_code == 200 and done.json() == {"server_id": sid, "outcome": "ok"}
    detail = client.get(f"/api/mcp/servers/{sid}")
    signed = detail.json()["status"]["sign_in"]
    assert signed["signed_in"] is True and signed["variable"] == "oauth1_sign_in"
    grant = _stored_grant()
    access = mcp_oauth.held_tokens(grant["grant_id"])[0]
    listing = client.get("/api/mcp/servers").text
    for text in (detail.text, listing, started.text, done.text):
        assert grant["refresh_token"] not in text and access not in text
    # the list's state: a server enabled somewhere and signed out needs a sign-in
    _bind(env["beta"])
    assert _check(sid, env["beta"])["outcome"] == "passed"
    _enable(sid, [env["beta"]])
    assert client.get("/api/mcp/servers").json()["servers"][0]["state"] == {"kind": "ready"}
    # sign out: cleared here, revoked there
    assert client.post(f"/api/mcp/servers/{sid}/sign-out").status_code == 403
    out = client.post(f"/api/mcp/servers/{sid}/sign-out", headers=headers)
    assert out.status_code == 200 and out.json()["revoked"] is True
    assert out.json()["status"]["sign_in"] == {"variable": "oauth1_sign_in", "signed_in": False}
    assert fx.revoked == [grant["refresh_token"]] and _stored_grant() is None
    assert client.get("/api/mcp/servers").json()["servers"][0]["state"] == {"kind": "needs_sign_in"}
    # a server without a sign-in setting has nothing to start
    plain = client.post(
        "/api/mcp/servers",
        json={"name": "plain1", "source": {"kind": "remote", "url": fx.resource}},
        headers=headers,
    ).json()["id"]
    refused = client.post(f"/api/mcp/servers/{plain}/sign-in", headers=headers)
    assert refused.status_code == 422 and "no sign-in" in refused.json()["detail"]


def _logged_in(auth_cfg):
    """A logged-in test client and the headers a mutation needs."""
    from fastapi.testclient import TestClient

    from agent_sessions.main import create_app

    client = TestClient(create_app(auth_cfg), base_url="https://testserver")
    client.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        headers={"Origin": auth_cfg.origin},
        follow_redirects=False,
    )
    csrf = client.get("/api/config").json()["csrf"]
    return client, {"X-CSRF-Token": csrf, "Origin": auth_cfg.origin}


def _sign_in_by_route(client, headers, fx, sid: str):
    started = client.post(f"/api/mcp/servers/{sid}/sign-in", headers=headers)
    code, state = fx.approve(started.json()["authorize_url"])
    return client.post(
        "/api/mcp/oauth/callback", json={"state": state, "code": code}, headers=headers
    )


def test_a_new_sign_in_is_checked_before_the_answer_so_new_launches_get_the_server(
    env, provider, auth_cfg
):
    # A session launched between a new sign-in and the next passing check silently went without
    # the server: the new grant staled the check and only the operator's Check renewed it.
    fx = provider(long_tokens=True)
    rec, grant = _ready(env, fx)
    client, headers = _logged_in(auth_cfg)
    done = _sign_in_by_route(client, headers, fx, rec["id"])
    assert done.status_code == 200
    assert done.json() == {"server_id": rec["id"], "outcome": "ok"}
    assert _stored_grant()["grant_id"] != grant["grant_id"]  # a new grant...
    row = mcp_registry.status(mcp_registry.get(rec["id"]), [env["beta"]])["projects"][0]
    assert row["check"] == "passed" and row["delivered"] is True  # ...already checked
    token = _session(env, "claude:b1")
    assert secrets_broker.handle(token, "mcp", rec["id"])["ok"] is True


def test_a_new_sign_in_whose_check_fails_says_so_and_stays_signed_in(
    env, provider, auth_cfg, monkeypatch
):
    fx = provider(long_tokens=True)
    rec, grant = _ready(env, fx)
    ran: list[str] = []

    async def failing(sid, scope):
        ran.append(scope)
        return {"server": sid, "scope": scope, "outcome": "failed"}

    monkeypatch.setattr(mcp_check, "run_check", failing)
    client, headers = _logged_in(auth_cfg)
    done = _sign_in_by_route(client, headers, fx, rec["id"])
    assert done.json() == {"server_id": rec["id"], "outcome": "unchecked"}
    # the shared scope first, then the enabled project still without a passing check
    assert ran == [mcp_registry.SHARED, env["beta"]]
    assert _stored_grant()["grant_id"] != grant["grant_id"]  # the sign-in is kept
    token = _session(env, "claude:b1")
    assert secrets_broker.handle(token, "mcp", rec["id"])["error"] == "check_required"


def test_a_401_without_a_sign_in_setting_hints_at_one(env, provider):
    fx = provider()
    _library_secret()
    rec = _remote(fx.resource)  # a fixed credential the provider does not accept
    row = _check(rec["id"], mcp_registry.SHARED)
    assert row["outcome"] == "failed"
    assert row["steps"][-1] == {"step": "sign-in", "ok": False, "detail": mcp_check.SIGN_IN_HINT}


def test_the_wizard_can_ask_whether_a_server_wants_a_sign_in(env, provider, http_server, auth_cfg):
    from fastapi.testclient import TestClient

    from agent_sessions.main import create_app

    fx = provider()
    client = TestClient(create_app(auth_cfg), base_url="https://testserver")
    assert client.post("/api/mcp/sign-in-probe", json={"url": fx.resource}).status_code in (
        401,
        403,
    )
    client.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        headers={"Origin": auth_cfg.origin},
        follow_redirects=False,
    )
    csrf = client.get("/api/config").json()["csrf"]
    headers = {"X-CSRF-Token": csrf, "Origin": auth_cfg.origin}

    def ask(url):
        return client.post("/api/mcp/sign-in-probe", json={"url": url}, headers=headers)

    assert ask(fx.resource).json() == {"asks_for_sign_in": True}
    assert ask(http_server["url"]).json() == {"asks_for_sign_in": False}  # answers without one
    assert ask("http://example.com/mcp").status_code == 422  # not an address a server may have
    assert mcp_registry.list_servers() == []  # nothing was registered


def test_a_provider_outside_the_supported_subset_is_refused_in_words_by_the_route(
    env, provider, auth_cfg
):
    from fastapi.testclient import TestClient

    from agent_sessions.main import create_app

    fx = provider()
    fx.registration = False
    rec = _server(fx)
    client = TestClient(create_app(auth_cfg), base_url="https://testserver")
    client.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        headers={"Origin": auth_cfg.origin},
        follow_redirects=False,
    )
    csrf = client.get("/api/config").json()["csrf"]
    reply = client.post(
        f"/api/mcp/servers/{rec['id']}/sign-in",
        headers={"X-CSRF-Token": csrf, "Origin": auth_cfg.origin},
    )
    assert reply.status_code == 422 and "registered by hand" in reply.json()["detail"]


def _busy_for(monkeypatch, calls: int) -> list[int]:
    """`variables.create` answers busy ``calls`` times (a memory render holding the secret fence),
    then writes as usual. Returns the attempt counter."""
    from agent_sessions import secretfence

    real = variables.create
    seen = [0]

    def create(body):
        seen[0] += 1
        if seen[0] <= calls:
            raise secretfence.SecretWriteBusy(secretfence.SECRET_WRITE_BUSY)
        return real(body)

    monkeypatch.setattr(variables, "create", create)
    monkeypatch.setattr(mcp_registry.time, "sleep", lambda _s: None)
    return seen


def test_a_sign_in_waits_out_a_busy_store_and_is_kept(env, provider, monkeypatch):
    fx = provider(long_tokens=True)
    rec = _server(fx)
    seen = _busy_for(monkeypatch, 3)
    grant = _sign_in(fx, rec)
    assert seen[0] == 4
    assert _stored_grant()["grant_id"] == grant["grant_id"]


def test_a_store_that_stays_busy_answers_busy_and_gives_the_grant_back(
    env, provider, auth_cfg, monkeypatch
):
    from fastapi.testclient import TestClient

    from agent_sessions.main import create_app

    fx = provider(long_tokens=True)
    client = TestClient(create_app(auth_cfg), base_url="https://testserver")
    client.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        headers={"Origin": auth_cfg.origin},
        follow_redirects=False,
    )
    headers = {"X-CSRF-Token": client.get("/api/config").json()["csrf"], "Origin": auth_cfg.origin}
    sid = _server(fx)["id"]
    started = client.post(f"/api/mcp/servers/{sid}/sign-in", headers=headers)
    code, state = fx.approve(started.json()["authorize_url"])
    _busy_for(monkeypatch, 10**6)
    monkeypatch.setattr(mcp_registry, "GRANT_STORE_BUDGET_S", 0.0)
    done = client.post(
        "/api/mcp/oauth/callback", json={"state": state, "code": code}, headers=headers
    )
    assert done.status_code == 200 and done.json() == {"server_id": sid, "outcome": "busy"}
    assert _stored_grant() is None and mcp_oauth._tokens == {}
    assert len(fx.revoked) == 1  # the provider's grant was given back, not left live
