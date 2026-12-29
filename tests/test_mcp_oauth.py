"""Signing in to a remote MCP server (#2472): discovery, admission, the PKCE flow, renewal.

Everything runs against `mcp_oauth_fixture.OAuthFixture` on loopback. No test contacts a
third-party provider."""

from __future__ import annotations

import threading
import time

import pytest

from agent_sessions import gitwrite, mcp_oauth, mcp_registry
from mcp_oauth_fixture import OAuthFixture

ORIGIN = "https://battlelab.example"
SID = "0123456789abcdef"


@pytest.fixture
def loopback(monkeypatch):
    monkeypatch.setattr(mcp_registry, "_ALLOW_LOOPBACK_HTTP", True)
    monkeypatch.setattr(mcp_oauth, "_pending", {})
    monkeypatch.setattr(mcp_oauth, "_tokens", {})
    monkeypatch.setattr(mcp_oauth, "_refused", {})
    monkeypatch.setattr(mcp_oauth, "_flights", {})
    made: list[OAuthFixture] = []

    def make(**kw) -> OAuthFixture:
        fx = OAuthFixture(**kw)
        made.append(fx)
        return fx

    yield make
    for fx in made:
        fx.close()


def _sign_in(fx: OAuthFixture, session: str = "sess-1") -> dict:
    url = mcp_oauth.begin(SID, 3, fx.resource, session, ORIGIN)
    code, state = fx.approve(url)
    return mcp_oauth.exchange(mcp_oauth.take(state, session), code)


# ---- discovery ----------------------------------------------------------------------------------


@pytest.mark.parametrize("prm_layout", ["challenge", "path", "root"])
def test_protected_resource_metadata_is_found_with_and_without_a_challenge(loopback, prm_layout):
    fx = loopback(prm_layout=prm_layout)
    facts = mcp_oauth.discover(fx.resource)
    assert facts.issuer == fx.issuer and facts.token_endpoint == fx.issuer + "/token"
    assert facts.revocation_endpoint == fx.issuer + "/revoke" and facts.scope == "mcp.read"


@pytest.mark.parametrize(
    ("issuer_path", "layout"),
    [
        ("", "oauth"),
        ("", "oidc"),
        ("/tenant1", "oauth"),
        ("/tenant1", "oidc"),
        ("/tenant1", "oidc-suffix"),
    ],
)
def test_each_issuer_metadata_location_is_tried_in_order(loopback, issuer_path, layout):
    fx = loopback(issuer_path=issuer_path, as_layout=layout)
    facts = mcp_oauth.discover(fx.resource)
    assert facts.issuer == fx.issuer
    assert facts.authorization_endpoint == fx.issuer + "/authorize"


def test_the_locations_are_the_specs_and_in_its_order():
    assert mcp_oauth.issuer_metadata_urls("https://as.example/tenant1") == [
        "https://as.example/.well-known/oauth-authorization-server/tenant1",
        "https://as.example/.well-known/openid-configuration/tenant1",
        "https://as.example/tenant1/.well-known/openid-configuration",
    ]
    assert mcp_oauth.issuer_metadata_urls("https://as.example") == [
        "https://as.example/.well-known/oauth-authorization-server",
        "https://as.example/.well-known/openid-configuration",
    ]
    assert mcp_oauth.resource_metadata_urls("https://s.example/mcp", None) == [
        "https://s.example/.well-known/oauth-protected-resource/mcp",
        "https://s.example/.well-known/oauth-protected-resource",
    ]


def test_an_issuer_other_than_the_identifier_is_refused(loopback):
    fx = loopback(issuer_path="/tenant1")
    # RFC 8414 §3.3: the document's own URL is NOT what `issuer` is compared with.
    fx.issuer_override = fx.base + "/.well-known/oauth-authorization-server/tenant1"
    with pytest.raises(mcp_oauth.Refused, match="different issuer"):
        mcp_oauth.discover(fx.resource)


def test_metadata_for_another_resource_is_refused(loopback):
    fx = loopback()
    fx.resource_override = fx.base + "/other"
    with pytest.raises(mcp_oauth.Refused, match="different address"):
        mcp_oauth.discover(fx.resource)


def test_the_unsupported_subsets_are_named(loopback):
    fx = loopback()
    fx.pkce_methods = ["plain"]
    with pytest.raises(mcp_oauth.Refused, match="PKCE"):
        mcp_oauth.discover(fx.resource)
    fx.pkce_methods = ["S256"]
    fx.registration = False
    with pytest.raises(mcp_oauth.Refused, match="registered by hand"):
        mcp_oauth.discover(fx.resource)
    fx.registration = True
    fx.client_secret = "shh-not-for-public-clients"
    with pytest.raises(mcp_oauth.Refused, match="with a secret"):
        mcp_oauth.begin(SID, 1, fx.resource, "s", ORIGIN)


def test_a_server_that_asks_for_no_sign_in_says_so(loopback):
    fx = loopback()

    class Open(set):
        def __contains__(self, item):
            return True

    fx.access = Open()
    with pytest.raises(mcp_oauth.Refused, match="does not ask for a sign-in"):
        mcp_oauth.discover(fx.resource)


@pytest.mark.parametrize("where", ["prm", "as", "register", "token"])
def test_a_redirect_on_any_request_is_refused(loopback, where):
    fx = loopback()
    if where in ("prm", "as"):
        fx.redirect_paths.add(fx._prm_path() if where == "prm" else fx._as_path())
        with pytest.raises(mcp_oauth.Refused, match="redirect"):
            mcp_oauth.discover(fx.resource)
        return
    if where == "register":
        fx.redirect_paths.add("/register")
        with pytest.raises(mcp_oauth.Refused, match="redirect"):
            mcp_oauth.begin(SID, 1, fx.resource, "s", ORIGIN)
        return
    url = mcp_oauth.begin(SID, 1, fx.resource, "s", ORIGIN)
    code, state = fx.approve(url)
    fx.redirect_paths.add("/token")
    with pytest.raises(mcp_oauth.Refused, match="redirect"):
        mcp_oauth.exchange(mcp_oauth.take(state, "s"), code)


# ---- admission ----------------------------------------------------------------------------------


def test_admission_refuses_private_targets_on_another_host(monkeypatch):
    registered = "https://mcp.example/mcp"
    answers = {
        "mcp.example": ["203.0.113.9"],
        "as.example": ["10.1.2.3"],
        "ok.example": ["8.8.8.8"],
    }
    monkeypatch.setattr(gitwrite, "resolve_addresses", lambda host: answers.get(host, []))
    for bad in (
        "https://as.example/token",  # resolves private
        "https://127.0.0.1/token",
        "https://[::1]/token",
        "https://169.254.169.254/latest",
        "https://172.16.4.2/revoke",
        "https://[::ffff:10.0.0.1]/x",
        "http://ok.example/token",  # not https
        "https://user@ok.example/token",
        "https://nowhere.example/token",  # resolves to nothing
    ):
        with pytest.raises(mcp_oauth.Refused):
            mcp_oauth._admit(bad, registered, "the endpoint")
    assert mcp_oauth._admit("https://ok.example/token", registered, "x").addrs == ("8.8.8.8",)


def test_admission_allows_a_private_endpoint_only_on_the_registered_host(monkeypatch):
    registered = "https://mcp.internal:8443/mcp"
    monkeypatch.setattr(gitwrite, "resolve_addresses", lambda host: ["10.5.1.6"])
    assert mcp_oauth._admit("https://mcp.internal:8443/token", registered, "x").addrs == (
        "10.5.1.6",
    )
    with pytest.raises(mcp_oauth.Refused, match="private or local"):
        mcp_oauth._admit("https://mcp.internal:9000/token", registered, "x")  # another port
    with pytest.raises(mcp_oauth.Refused, match="private or local"):
        mcp_oauth._admit("https://other.internal:8443/token", registered, "x")


def test_the_connection_goes_to_the_admitted_address_never_a_second_lookup(loopback, monkeypatch):
    """A name that resolves public at admission and private afterwards never gets a connection:
    there is exactly one lookup, and the request is addressed to its answer."""
    fx = loopback()
    lookups: list[str] = []

    def once(host):
        lookups.append(host)
        return ["127.0.0.1"] if len(lookups) == 1 else ["10.0.0.1"]

    monkeypatch.setattr(gitwrite, "resolve_addresses", once)
    monkeypatch.setattr(mcp_oauth, "_test_origins", {("rebind.test", fx.port)})
    url = f"http://rebind.test:{fx.port}{fx._prm_path()}"
    status, _h, _b = mcp_oauth._send("GET", url, fx.resource, "the metadata")
    assert status == 200 and lookups == ["rebind.test"]
    assert ("GET", fx._prm_path()) in fx.requests


# ---- the flow -----------------------------------------------------------------------------------


def test_a_sign_in_ends_in_a_grant_and_a_cached_token(loopback):
    fx = loopback(issuer_path="/tenant1")
    grant = _sign_in(fx)
    assert mcp_oauth.parse_grant(mcp_oauth.dump_grant(grant)) == grant
    assert grant["issuer"] == fx.issuer and grant["resource"] == fx.resource
    token, expires_at = mcp_oauth.cached_token(grant["grant_id"])
    assert token in fx.access and expires_at > time.time() + 3000
    assert fx.clients[grant["client_id"]] == [ORIGIN + mcp_oauth.CALLBACK_PATH]
    # the exchange proved possession of the verifier and named the resource
    assert fx.token_calls[0]["resource"] == fx.resource and fx.token_calls[0]["code_verifier"]


def test_state_is_single_use_bound_to_the_session_and_expires(loopback, monkeypatch):
    fx = loopback()
    url = mcp_oauth.begin(SID, 1, fx.resource, "sess-1", ORIGIN)
    _code, state = fx.approve(url)
    with pytest.raises(mcp_oauth.Refused, match="another browser session"):
        mcp_oauth.take(state, "sess-2")
    with pytest.raises(mcp_oauth.Refused, match="already used"):
        mcp_oauth.take(state, "sess-1")  # consumed by the refused attempt
    with pytest.raises(mcp_oauth.Refused, match="not one BattleLab started"):
        mcp_oauth.take("x" * 43 + "!", "sess-1")
    url = mcp_oauth.begin(SID, 1, fx.resource, "sess-1", ORIGIN)
    _code, state = fx.approve(url)
    real = time.monotonic
    monkeypatch.setattr(mcp_oauth.time, "monotonic", lambda: real() + mcp_oauth.PENDING_TTL_S + 1)
    with pytest.raises(mcp_oauth.Refused, match="expired"):
        mcp_oauth.take(state, "sess-1")


def test_a_second_start_replaces_the_first_pending_sign_in(loopback):
    fx = loopback()
    _c, first = fx.approve(mcp_oauth.begin(SID, 1, fx.resource, "s", ORIGIN))
    _c, second = fx.approve(mcp_oauth.begin(SID, 1, fx.resource, "s", ORIGIN))
    with pytest.raises(mcp_oauth.Refused):
        mcp_oauth.take(first, "s")
    assert mcp_oauth.take(second, "s").server_id == SID


def test_no_public_origin_no_sign_in(loopback):
    fx = loopback()
    for origin in ("", "battlelab.example", "https://battlelab.example/path"):
        with pytest.raises(mcp_oauth.Refused, match="public address"):
            mcp_oauth.begin(SID, 1, fx.resource, "s", origin)
    assert fx.requests == []


def test_a_grant_document_of_the_wrong_shape_is_not_a_grant():
    assert mcp_oauth.parse_grant(None) is None
    assert mcp_oauth.parse_grant(b"not json") is None
    assert mcp_oauth.parse_grant(b'{"v":1,"grant_id":"nope"}') is None
    assert mcp_oauth.parse_grant(b"[1]") is None


# ---- renewal ------------------------------------------------------------------------------------


def _expire(grant):
    mcp_oauth._tokens.pop(grant["grant_id"], None)


@pytest.mark.parametrize("rotate", [True, False])
def test_renewal_with_and_without_rotation(loopback, rotate):
    fx = loopback(rotate=rotate)
    grant = _sign_in(fx)
    _expire(grant)
    committed: list[dict] = []
    token, _exp = mcp_oauth.renew(grant, lambda g: committed.append(g) or True)
    assert token in fx.access and len(committed) == 1
    assert committed[0]["grant_id"] == grant["grant_id"]
    assert (committed[0]["refresh_token"] != grant["refresh_token"]) is rotate
    # a second caller gets the cached token without another request
    calls = len(fx.token_calls)
    assert mcp_oauth.renew(committed[0], lambda g: True)[0] == token
    assert len(fx.token_calls) == calls


def test_concurrent_sessions_sharing_one_grant_spend_one_refresh_token(loopback):
    fx = loopback(rotate=True)
    grant = _sign_in(fx)
    _expire(grant)
    fx.stall.set()
    results: list = []

    def go():
        results.append(mcp_oauth.renew(grant, lambda g: True))

    threads = [threading.Thread(target=go) for _ in range(6)]
    for t in threads:
        t.start()
    time.sleep(0.2)
    fx.release.set()
    for t in threads:
        t.join(5)
    refreshes = [c for c in fx.token_calls if c["grant_type"] == "refresh_token"]
    assert len(refreshes) == 1
    assert len(results) == 6 and len({r[0] for r in results}) == 1


def test_a_stalled_token_endpoint_ends_in_the_wait_cap(loopback, monkeypatch):
    fx = loopback()
    grant = _sign_in(fx)
    _expire(grant)
    fx.stall.set()
    monkeypatch.setattr(mcp_oauth, "RENEW_WAIT_S", 0.3)
    started = time.monotonic()
    with pytest.raises(mcp_oauth.RenewUnavailable, match="in time"):
        mcp_oauth.renew(grant, lambda g: True)
    assert time.monotonic() - started < 2


def test_a_renewal_that_lost_to_a_sign_out_writes_and_caches_nothing(loopback):
    fx = loopback(rotate=True)
    grant = _sign_in(fx)
    _expire(grant)
    with pytest.raises(mcp_oauth.Refused, match="changed while"):
        mcp_oauth.renew(grant, lambda g: False)  # the store says: not the grant you read
    assert mcp_oauth.cached_token(grant["grant_id"]) is None


def test_invalid_grant_means_needs_sign_in(loopback):
    fx = loopback()
    grant = _sign_in(fx)
    _expire(grant)
    fx.invalid_grant = True
    with pytest.raises(mcp_oauth.NeedsSignIn):
        mcp_oauth.renew(grant, lambda g: True)
    assert mcp_oauth.refused_at(grant["grant_id"]) is not None
    mcp_oauth.purge(grant["grant_id"])
    assert mcp_oauth.refused_at(grant["grant_id"]) is None


def test_revocation_is_best_effort(loopback):
    fx = loopback()
    grant = _sign_in(fx)
    assert mcp_oauth.revoke(grant) is True and fx.revoked == [grant["refresh_token"]]
    fx.revoke_status = 503
    assert mcp_oauth.revoke(grant) is False
    assert mcp_oauth.revoke({**grant, "revocation_endpoint": None}) is False
    # a revocation endpoint on a private host elsewhere is never contacted
    assert mcp_oauth.revoke({**grant, "revocation_endpoint": "https://10.0.0.9/revoke"}) is False


def test_a_lifetime_that_is_not_a_sane_number_is_not_trusted():
    reply = b'{"access_token":"at-1","token_type":"Bearer","expires_in":1%s}' % (b"0" * 400)
    _access, expires_at, _refresh = mcp_oauth._token_reply(reply)  # no OverflowError
    assert expires_at - time.time() == pytest.approx(mcp_oauth.DEFAULT_EXPIRES_S, abs=2)
    for bad in (b"true", b'"3600"', b"-5", b"0"):
        doc = b'{"access_token":"at-1","token_type":"Bearer","expires_in":%s}' % bad
        assert mcp_oauth._token_reply(doc)[1] - time.time() == pytest.approx(
            mcp_oauth.DEFAULT_EXPIRES_S, abs=2
        )


def test_the_renewal_margin_follows_the_tokens_own_lifetime(loopback):
    now = time.time()
    mcp_oauth.put_token("a" * 32, "long", now + 3600)
    mcp_oauth.put_token("b" * 32, "short", now + 40)
    assert mcp_oauth.renew_at("a" * 32) == pytest.approx(now + 3540, abs=1)
    assert mcp_oauth.renew_at("b" * 32) == pytest.approx(now + 20, abs=1)
    assert mcp_oauth.cached_token("b" * 32, now=now + 10) is not None
    assert mcp_oauth.cached_token("b" * 32, now=now + 21) is None
    assert mcp_oauth.renew_at("c" * 32) is None


def test_no_error_message_carries_a_token(loopback):
    fx = loopback()
    grant = _sign_in(fx)
    _expire(grant)
    fx.invalid_grant = True
    with pytest.raises(mcp_oauth.Refused) as e:
        mcp_oauth.renew(grant, lambda g: True)
    assert grant["refresh_token"] not in str(e.value)
