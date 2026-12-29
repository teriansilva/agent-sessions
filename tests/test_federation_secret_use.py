"""Delivered secrets used by the receiver's launches (#2500): template substitution and MCP
credentials, with P1's rules.

What this pins:

* **MCP credentials.** A project MCP server's credential resolves from a delivered secret bound
  into that project under the credential's variable name, only where the project holds no record
  of that name. The binding is the receiving operator's consent (``agent_access`` plays no part
  for a server credential, as for a local one). The resolved-set digest carries the copy, grant
  and committed revision, never a value, so a rotation needs a new check; a revoke, a lapse or an
  unbind is ``credentials_missing`` and ``still_current`` is false (the broker destroys the copy).
* **Template substitution.** A template's library secret field resolves, in a send into a
  session of a project, from a delivered secret bound into that project under the field's name
  with ``agent_access`` on, only where no global record and no project record holds the name. The
  send's snapshot binds the copy's marker, so a revoke, lapse, rotation or ``agent_access`` change
  between the clear and the paste refuses the paste. The value joins the redaction set before
  byte one; the response is masked.
* **A rotation, revoke or lapse racing a launch** never hands out a value of another revision:
  the value is re-checked against the marker the digest or snapshot carries.
* **Playbook secret-reference files never take one** (a file there would outlive a revoke).

Every credential here is SYNTHETIC; every store is under the test's tmp home.
"""

from __future__ import annotations

import os
import threading
import tty
from types import SimpleNamespace

import pytest
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

from agent_sessions import (
    mcp_registry,
    projects,
    secrets_broker,
    session_input,
    template_secrets,
    template_send,
    template_vars,
    templates,
    variables,
)
from agent_sessions.federation import noise, secret_delivery, store

SD = secret_delivery
V1 = "synthetic-token-AAAA-1111-first"
V2 = "synthetic-token-BBBB-2222-second"
LOCAL = "synthetic-local-ZZZZ-9999-own"
UID = "0123456789abcdef0123456789abcdef"
GRANT = "G" * 22
KEY = "claude:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"


@pytest.fixture(autouse=True)
def _seams(monkeypatch):
    monkeypatch.setattr(SD, "_step_hook", None)
    session_input.reset()
    template_secrets._reset_for_tests()
    yield
    session_input.reset()
    template_secrets._reset_for_tests()


def frame(rev: int = 1, seq: int = 1, value: str = V1, *, lease: int = 3600) -> dict:
    return SD.deliver_args(
        {
            "grant_id": GRANT,
            "variable_uid": UID,
            "revision": rev,
            "renewal_seq": seq,
            "lease_seconds": lease,
            "value_b64": SD.encode_value(value),
            "sent_at": SD._wall(),
        }
    )


class Copy:
    """A copy delivered into THIS instance's federation store (the one the launch paths read)."""

    def __init__(self) -> None:
        self.st = store.Store()
        self.peer = self.st.trust(
            noise.public_bytes(X25519PrivateKey.generate()), name="owner", endpoints=[]
        )
        self.mirror = SD.mirror_id_for(self.peer.peer_id, UID)

    def deliver(self, rev: int = 1, seq: int = 1, value: str = V1, **kw) -> None:
        SD.apply_deliver(self.st, self.peer.peer_id, frame(rev, seq, value, **kw), SD._monotonic())

    def bind(self, pid: str, *, name: str = "api_key", agent_access: bool = False) -> None:
        SD.bind(self.st, self.mirror, pid, name=name, agent_access=agent_access)

    def revoke(self, rev: int = 1) -> None:
        SD.apply_revoke(
            self.st, self.peer.peer_id, {"grant_id": GRANT, "variable_uid": UID, "revision": rev}
        )


@pytest.fixture
def folder(tmp_path):
    f = tmp_path / "work"
    f.mkdir()
    return f


@pytest.fixture
def project(folder) -> str:
    return projects.create("Work", folders=[str(folder)], default_folder=str(folder)).id


@pytest.fixture
def copy() -> Copy:
    c = Copy()
    c.deliver()
    return c


# ── MCP credentials ───────────────────────────────────────────────────


@pytest.fixture
def mcp(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_MCP_SERVERS", str(tmp_path / "mcp-servers.json"))


def _server() -> dict:
    return mcp_registry.create(
        {
            "name": "remote1",
            "source": {"kind": "remote", "url": "https://mcp.example.test/mcp"},
            "settings": [
                {
                    "key": "Authorization",
                    "kind": "credential",
                    "variable": "api_key",
                    "prefix": "Bearer ",
                }
            ],
        }
    )


def _pass_check(sid: str, pid: str) -> None:
    rec = mcp_registry.get(sid)
    digest = mcp_registry.resolve(rec, pid).digest
    mcp_registry.record_check(sid, pid, (rec["rev"], digest), "passed", steps=[], tools=["t"])


def _enabled(sid: str, pid: str) -> dict:
    _pass_check(sid, pid)
    rec = mcp_registry.get(sid)
    return mcp_registry.set_projects(sid, [pid], rec["updated_at"])


def _refused(fn, *a, **kw) -> str:
    with pytest.raises(secrets_broker.Refused) as exc:
        fn(*a, **kw)
    return exc.value.code


def test_an_mcp_credential_resolves_from_a_bound_delivered_secret(mcp, project, copy):
    sid = _server()["id"]
    rec = mcp_registry.get(sid)
    assert mcp_registry.resolve(rec, project).missing == ("api_key",)  # not bound: nothing
    copy.bind(project)  # agent_access OFF: a server credential needs only the binding
    r = mcp_registry.resolve(rec, project)
    assert r.missing == () and r.sources == {"api_key": "delivered"}
    assert V1 not in repr(r) and V1 not in r.digest
    _enabled(sid, project)
    d = mcp_registry.deliver(sid, project)
    assert V1.encode() in d.payload and d.digest == r.digest
    row = mcp_registry.status(mcp_registry.get(sid), [project])["projects"][0]
    assert row["credentials"] == "delivered" and row["check"] == "passed"
    assert V1 not in repr(mcp_registry.status(mcp_registry.get(sid), [project]))
    assert mcp_registry.still_current(sid, project, d.digest)
    # The shared scope (a library check) never sees a delivered secret.
    assert mcp_registry.resolve(rec, mcp_registry.SHARED).missing == ("api_key",)


def test_a_projects_own_record_of_the_name_always_wins(mcp, project, copy):
    copy.bind(project)
    sid = _server()["id"]
    template_vars.bind_project(project, [{"name": "api_key", "kind": "secret", "value": LOCAL}])
    r = mcp_registry.resolve(mcp_registry.get(sid), project, with_values=True)
    assert r.sources == {"api_key": "own"} and r.headers["Authorization"] == "Bearer " + LOCAL


def test_a_projects_unusable_record_of_the_name_is_missing_never_the_delivered_one(
    mcp, project, copy
):
    copy.bind(project)
    sid = _server()["id"]
    variables.create({"name": "api_key", "kind": "secret", "value": LOCAL})
    template_vars.bind_project(project, [{"name": "api_key", "kind": "secret", "ref": "global"}])
    gid = next(v["id"] for v in variables.library()["variables"] if v["name"] == "api_key")
    cur = next(v for v in variables.library()["variables"] if v["id"] == gid)
    variables.update(gid, {"clear_value": True}, cur["updated_at"])
    r = mcp_registry.resolve(mcp_registry.get(sid), project)
    assert r.missing == ("api_key",) and r.sources == {"api_key": "missing"}


@pytest.mark.parametrize("how", ["revoke", "lapse", "unbind", "unpair"])
def test_revoke_lapse_unbind_or_unpair_ends_mcp_delivery(mcp, project, copy, how, monkeypatch):
    copy.bind(project)
    sid = _server()["id"]
    _enabled(sid, project)
    d = mcp_registry.deliver(sid, project)
    if how == "revoke":
        copy.revoke()
    elif how == "lapse":
        later = SD._wall() + 3600 + 1
        monkeypatch.setattr(SD, "_wall", lambda: later)
    elif how == "unbind":
        SD.unbind(copy.st, copy.mirror, project)
    else:
        copy.st.revoke(copy.peer.peer_id)
    assert _refused(mcp_registry.deliver, sid, project) == "credentials_missing"
    assert not mcp_registry.still_current(sid, project, d.digest)


def test_a_rotation_stales_the_check_and_the_delivered_copy(mcp, project, copy):
    copy.bind(project)
    sid = _server()["id"]
    _enabled(sid, project)
    d = mcp_registry.deliver(sid, project)
    copy.deliver(2, 2, V2)
    assert not mcp_registry.still_current(sid, project, d.digest)
    assert _refused(mcp_registry.deliver, sid, project) == "check_required"
    _pass_check(sid, project)
    assert V2.encode() in mcp_registry.deliver(sid, project).payload


@pytest.mark.parametrize("race", ["rotate", "revoke"])
def test_a_rotation_or_revoke_racing_the_value_read_never_delivers_another_revision(
    mcp, project, copy, race, monkeypatch
):
    """Between the marker read (the digest) and the value read, the copy moves: the value is
    re-checked against the marker, so the launch is refused, never handed V2 under V1's check."""
    copy.bind(project)
    sid = _server()["id"]
    _enabled(sid, project)
    real = SD.text_for

    def moved(st, holder, **kw):
        if race == "rotate":
            copy.deliver(2, 2, V2)
        else:
            copy.revoke()
        return real(st, holder, **kw)

    monkeypatch.setattr(SD, "text_for", moved)
    assert _refused(mcp_registry.deliver, sid, project) == "credentials_missing"


def test_a_federation_store_that_cannot_be_read_resolves_nothing_delivered(
    mcp, project, copy, monkeypatch
):
    copy.bind(project)
    sid = _server()["id"]

    def broken(*_a, **_k):
        raise store.StoreError("unreadable")

    monkeypatch.setattr(SD, "bound", broken)
    assert mcp_registry.resolve(mcp_registry.get(sid), project).missing == ("api_key",)


# ── template substitution ─────────────────────────────────────────────


@pytest.fixture
def live_session(monkeypatch, folder):
    """A registered writer on a real pty, its session's cwd inside the project's folder."""
    master, slave = os.openpty()
    tty.setraw(slave)
    session_input.register_writer(KEY, master, threading.Lock(), "attached")
    monkeypatch.setattr(
        template_send.engines, "resolve_session", lambda *_a, **_k: SimpleNamespace(cwd=str(folder))
    )
    yield slave
    for fd in (master, slave):
        try:
            os.close(fd)
        except OSError:
            pass


def _drain(fd) -> bytes:
    os.set_blocking(fd, False)
    out = b""
    while True:
        try:
            chunk = os.read(fd, 65536)
        except BlockingIOError:
            return out
        if not chunk:
            return out
        out += chunk


def _template() -> dict:
    return templates.create_template(
        {
            "name": "Deploy",
            "body": "Deploy with {{api_key}} now.",
            "fields": [{"name": "api_key", "source": "library", "kind": "secret"}],
        }
    )


def _send(t: dict) -> dict:
    return template_send.send(
        t["id"], {"session": KEY, "values": {}, "expected_updated_at": t["updated_at"]}
    )


def _status(fn, *a) -> int:
    with pytest.raises(template_send.SendRefused) as exc:
        fn(*a)
    assert V1 not in exc.value.detail and V2 not in exc.value.detail
    return exc.value.status


def test_a_template_may_name_a_secret_only_once_it_is_bound_somewhere(project, copy):
    with pytest.raises(templates.TemplateError):
        _template()  # nothing of that name: refused as before
    copy.bind(project)
    assert _template()["fields"][0]["name"] == "api_key"


def test_a_template_send_substitutes_a_bound_delivered_secret_with_agent_access(
    project, copy, live_session
):
    copy.bind(project, agent_access=True)
    t = _template()
    out = _send(t)
    assert out["masked"] == "Deploy with [secret: api_key] now."
    assert V1 not in repr(out)
    assert V1.encode() in _drain(live_session)
    assert V1 in template_secrets.redaction_values()


def test_a_template_send_refuses_without_agent_access(project, copy, live_session):
    copy.bind(project, agent_access=False)
    t = _template()
    assert _status(_send, t) == 409
    assert _drain(live_session) == b""


def test_a_global_record_of_the_name_always_decides(project, copy, live_session):
    copy.bind(project, agent_access=True)
    t = _template()
    # The template's reference is a dependency: no global of that name can appear under it.
    with pytest.raises(template_vars.VariableInUse):
        variables.create({"name": "api_key", "kind": "secret", "value": LOCAL})
    templates.delete_template(t["id"], t["updated_at"])
    variables.create({"name": "api_key", "kind": "secret", "value": LOCAL})
    t = _template()
    _send(t)
    sent = _drain(live_session)
    assert LOCAL.encode() in sent and V1.encode() not in sent


def test_a_session_outside_the_binding_project_gets_nothing(project, copy, live_session, tmp_path):
    other = tmp_path / "other"
    other.mkdir()
    pid2 = projects.create("Other", folders=[str(other)], default_folder=str(other)).id
    copy.bind(pid2, agent_access=True)
    t = _template()
    assert _status(_send, t) == 409
    assert _drain(live_session) == b""


@pytest.mark.parametrize("how", ["revoke", "lapse", "rotate", "access_off"])
def test_a_change_between_clear_and_paste_refuses_the_paste(
    project, copy, live_session, monkeypatch, how
):
    copy.bind(project, agent_access=True)
    t = _template()
    real = session_input.send_input
    calls: list[bytes] = []

    def wrapped(key, payload, **kw):
        calls.append(payload)
        out = real(key, payload, **kw)
        if len(calls) == 1:
            if how == "revoke":
                copy.revoke()
            elif how == "lapse":
                later = SD._wall() + 3600 + 1
                monkeypatch.setattr(SD, "_wall", lambda: later)
            elif how == "rotate":
                copy.deliver(2, 2, V2)
            else:
                copy.bind(project, agent_access=False)
        return out

    monkeypatch.setattr(template_send.session_input, "send_input", wrapped)
    assert _status(_send, t) == 409
    sent = _drain(live_session)
    assert sent == b"\x01\x0b", "only the clear reached the session"


def test_a_rotation_between_resolution_and_the_snapshot_check_refuses_before_any_write(
    project, copy, live_session, monkeypatch
):
    copy.bind(project, agent_access=True)
    t = _template()
    real = SD.text_for

    def moved(st, holder, **kw):
        out = real(st, holder, **kw)
        copy.deliver(2, 2, V2)  # lands after the value was read, before the re-check
        return out

    monkeypatch.setattr(SD, "text_for", moved)
    assert _status(_send, t) == 409
    assert _drain(live_session) == b""


# ── playbook secret-reference files ───────────────────────────────────


def test_the_project_resolver_never_returns_a_delivered_secret(project, copy):
    """Playbook apply writes a project's secret into a reference file that outlives the launch;
    a delivered copy must end with its revoke or lease, so the resolver never offers one."""
    copy.bind(project, agent_access=True)
    with pytest.raises(template_vars.BindingMissing):
        template_vars.resolver(project).secret("api_key")


# ── Hermes 9471: the template and MCP sinks, and the final-byte window ─

#: A SYNTHETIC value the wire admits (no NUL, no edge whitespace) but a local secret could not
#: hold: a bracketed-paste terminator and carriage returns.
HOSTILE = "synthetic\x1b[201~\recho injected\rtail"


def test_a_delivered_value_with_control_characters_is_never_typed(project, live_session):
    c = Copy()
    c.deliver(value=HOSTILE)
    c.bind(project, agent_access=True)
    t = _template()
    with pytest.raises(template_send.SendRefused) as exc:
        _send(t)
    assert exc.value.status == 409 and HOSTILE not in exc.value.detail
    assert _drain(live_session) == b"", "refused before the clear: zero bytes"


@pytest.mark.parametrize(
    "value",
    [HOSTILE, "synthetic-header\r\nX-Injected: yes", "synthetic-key\nX-Injected: yes"],
)
def test_a_delivered_value_with_control_characters_is_never_an_mcp_credential(mcp, project, value):
    c = Copy()
    c.deliver(value=value)
    c.bind(project)
    sid = _server()["id"]
    r = mcp_registry.resolve(mcp_registry.get(sid), project, with_values=True)
    assert r.missing == ("api_key",) and value not in repr(r)


@pytest.mark.parametrize("how", ["revoke", "unbind", "access_off", "rotate", "unpair"])
def test_a_withdrawal_parked_between_the_final_read_and_byte_one_waits_for_the_byte(
    project, copy, live_session, monkeypatch, how
):
    """The send's last fingerprint read and its first byte of the paste happen inside the
    writers' fence; a withdrawal started in that window (another thread) commits only after the
    byte, never between: the bytes that left were authorized when they left."""
    copy.bind(project, agent_access=True)
    t = _template()
    real_write = os.write
    state: dict = {}

    def withdraw() -> None:
        if how == "revoke":
            copy.revoke()
        elif how == "unbind":
            SD.unbind(copy.st, copy.mirror, project)
        elif how == "access_off":
            copy.bind(project, agent_access=False)
        elif how == "rotate":
            copy.deliver(2, 2, V2)
        else:
            # The route's path (`Federation.revoke`): the store's revoke under the fence.
            copy.st.revoke(copy.peer.peer_id, inner=session_input.mutation_fence)
        state["done_at"] = len(state.get("writes", []))

    def parked(fd, data):
        state.setdefault("writes", []).append(bytes(data))
        if b"\x1b[200~" in bytes(data) and "thread" not in state:
            th = threading.Thread(target=withdraw)
            state["thread"] = th
            th.start()
            th.join(0.5)  # it must NOT be able to commit while the byte is being written
            state["committed_before_byte"] = not th.is_alive()
        return real_write(fd, data)

    monkeypatch.setattr(session_input.os, "write", parked)
    try:
        _send(t)
    except template_send.SendRefused:
        pass  # the Enter after a withdrawal is refused; the point is the paste's byte one
    state["thread"].join(15)
    assert state["committed_before_byte"] is False
    assert not state["thread"].is_alive(), "the withdrawal commits once the write is done"


@pytest.mark.parametrize("deliver", ["header", "env"])
def test_a_lone_line_feed_is_never_an_mcp_credential_in_a_header_or_the_environment(
    mcp, project, deliver
):
    """Hermes 9486: a lone LF passes the template sink's rules (a multi-line paste) but never a
    server credential, which stays one line in a header and in an environment value alike."""
    value = "synthetic-key\nX-Injected: yes"
    c = Copy()
    c.deliver(value=value)
    c.bind(project)
    rec = dict(mcp_registry.get(_server()["id"]))
    if deliver == "env":
        rec["transport"] = "stdio"
        rec["settings"] = [{**rec["settings"][0], "deliver": "env", "key": "API_KEY"}]
    r = mcp_registry.resolve(rec, project, with_values=True)
    assert r.missing == ("api_key",) and r.sources == {"api_key": "missing"}
    assert value not in repr(r)
    assert SD.holds_local_rules(value) and not SD.holds_local_rules(value, single_line=True)
