"""Secret variables delivered to a paired instance (#2500 P1): one scalar secret end to end.

Every credential here is SYNTHETIC. The stores are real files under the test's tmp directory
(conftest pins the variables store, the template-secrets key and the federation directory per
test). Receiver rules are driven through ``secret_delivery.apply_*`` on a real store; the journey,
the lost ack, the restart before the ack, the held handler and the clock skew run between two
real federation services joined by the in-memory transport (``test_federation_service.Net``),
each with its own explicit ``directory=``.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import sqlite3
import threading
import time

import pytest
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from fastapi import FastAPI
from fastapi.testclient import TestClient

from agent_sessions import projects, secrets_broker, template_secrets, variables
from agent_sessions.federation import channel as ch
from agent_sessions.federation import grants, noise, secret_delivery, service, store, verbs
from agent_sessions.homefree import mux as hf_mux
from agent_sessions.routes import federation_secrets
from federation_helpers import until
from test_federation_service import Net, _Node, _same_channel, _stop, _trusted_pair

SD = secret_delivery
#: Synthetic credentials only. Each is at least 8 characters and has no edge whitespace.
V1 = "synthetic-token-AAAA-1111-first"
V2 = "synthetic-token-BBBB-2222-second"
V3 = "synthetic-token-CCCC-3333-third"


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(autouse=True)
def _no_hook(monkeypatch):
    monkeypatch.setattr(SD, "_step_hook", None)


class Crash(Exception):
    """A process death at an application step: nothing after it runs."""


def trusted(st: store.Store, name: str = "owner") -> store.Peer:
    return st.trust(noise.public_bytes(X25519PrivateKey.generate()), name=name, endpoints=[])


def library_secret(name: str = "api_token", value: str = V1) -> dict:
    return variables.create({"name": name, "kind": "secret", "value": value})


def rotate(rec: dict, value: str) -> dict:
    current = next(v for v in variables.library()["variables"] if v["id"] == rec["id"])
    return variables.update(rec["id"], {"value": value}, current["updated_at"])


UID = "0123456789abcdef0123456789abcdef"
GRANT = "G" * 22
GRANT2 = "H" * 22


def frame(
    rev: int = 1,
    seq: int = 1,
    value: str = V1,
    *,
    grant: str = GRANT,
    uid: str = UID,
    lease: int = 3600,
    sent_at: float | None = None,
) -> dict:
    """A ``variable.deliver`` as the receiver's validator returns it."""
    return SD.deliver_args(
        {
            "grant_id": grant,
            "variable_uid": uid,
            "revision": rev,
            "renewal_seq": seq,
            "lease_seconds": lease,
            "value_b64": SD.encode_value(value),
            "sent_at": SD._wall() if sent_at is None else sent_at,
        }
    )


def renewal(rev: int, seq: int, *, grant: str = GRANT, lease: int = 3600, sent_at=None) -> dict:
    return SD.renew_args(
        {
            "grant_id": grant,
            "variable_uid": UID,
            "revision": rev,
            "renewal_seq": seq,
            "lease_seconds": lease,
            "sent_at": SD._wall() if sent_at is None else sent_at,
        }
    )


class Receiver:
    """A receiving store with one trusted owner peer, and a project to bind into."""

    def __init__(self, tmp_path, name: str = "recv") -> None:
        self.st = store.Store(tmp_path / name)
        self.peer = trusted(self.st)
        self.mirror = SD.mirror_id_for(self.peer.peer_id, UID)

    def deliver(self, a: dict, received: float | None = None) -> int:
        return SD.apply_deliver(
            self.st, self.peer.peer_id, a, SD._monotonic() if received is None else received
        )

    def renew(self, a: dict) -> None:
        SD.apply_renew(self.st, self.peer.peer_id, a, SD._monotonic())

    def revoke(self, grant: str = GRANT, rev: int = 1) -> None:
        SD.apply_revoke(
            self.st, self.peer.peer_id, {"grant_id": grant, "variable_uid": UID, "revision": rev}
        )

    def row(self):
        with self.st._connect() as con:
            return con.execute(
                "SELECT * FROM variable_mirrors WHERE mirror_id = ?", (self.mirror,)
            ).fetchone()

    def files(self) -> list[str]:
        return sorted(p.name for p in SD._files(self.st))

    def bind(self, pid: str, name: str = "api_token", agent_access: bool = False) -> dict:
        return SD.bind(self.st, self.mirror, pid, name=name, agent_access=agent_access)

    def resolve(self, pid: str, name: str = "api_token", now: float | None = None) -> str:
        return SD.resolve(self.st, pid, name, now=now)


@pytest.fixture
def project(tmp_path) -> str:
    folder = tmp_path / "work"
    folder.mkdir()
    return projects.create("Work", folders=[str(folder)], default_folder=str(folder)).id


def unusable(fn, *a, **kw) -> str:
    with pytest.raises(SD.Unusable) as exc:
        fn(*a, **kw)
    return exc.value.reason


def refused(fn, *a, **kw) -> str:
    with pytest.raises(SD.Refusal) as exc:
        fn(*a, **kw)
    return exc.value.code


# ── the wire: the 8 KiB cap and the admission rule ────────────────────


def _filled(unit: str, size: int = SD.VALUE_MAX_BYTES) -> str:
    out = "x" * 8  # starts with a non-space so the trimmed form is the value
    while len((out + unit).encode()) <= size - 1:
        out += unit
    out += "y" * (size - len(out.encode()))
    assert len(out.encode()) == size
    return out


SHAPES = {
    "ascii": _filled("A"),
    "non_ascii": _filled("\U0001f600é漢"),
    "escape_heavy": _filled('"\\\x01\x02\x1f\t\n'),
}


@pytest.mark.parametrize("shape", sorted(SHAPES))
def test_the_full_request_of_an_8_kib_value_fits_the_open_limit_for_every_shape(shape):
    value = SHAPES[shape]
    args = {
        "grant_id": "g" * 64,
        "variable_uid": UID,
        "revision": grants.REVISION_MAX,
        "renewal_seq": grants.REVISION_MAX,
        "lease_seconds": SD.LEASE_MAX_S,
        "sent_at": 1e10 + 0.123456789,
        "value_b64": SD.encode_value(value),
    }
    size = SD.admit("variable.deliver", args)
    assert size <= ch.OPEN_INFO_MAX
    assert len(args["value_b64"]) == 10924  # a fixed size, whatever the text
    # The receiver gets the same text back.
    assert SD.deliver_args(args)["value"] == value


def test_8_kib_plus_one_is_refused_before_sending():
    with pytest.raises(SD.TooLarge):
        SD.encode_value(SHAPES["ascii"] + "z")
    # A json string of the same text would not have fitted: base64 is the reason it does.
    assert len(json.dumps(SHAPES["non_ascii"]).encode()) > ch.OPEN_INFO_MAX
    # The receiver's validator refuses such a value too (a sender that ignored the rule).
    raw = base64.b64encode((SHAPES["ascii"] + "z").encode()).decode()
    with pytest.raises(ch.BadArgs):
        SD.deliver_args({**_args_of(frame()), "value_b64": raw})


def _args_of(a: dict) -> dict:
    out = {k: v for k, v in a.items() if k != "value"}
    out["value_b64"] = SD.encode_value(a["value"])
    return out


@pytest.mark.anyio
async def test_the_admission_rule_serializes_exactly_as_channel_call_does(monkeypatch):
    """The bytes `admit` measures are the bytes `Channel.call` puts in the OPEN."""
    seen: list[bytes] = []

    class FakeMux:
        def open(self, info):
            seen.append(bytes(info))
            raise RuntimeError("stop here")

    chan = ch.Channel.__new__(ch.Channel)
    chan._closed = asyncio.Event()
    chan._mux = FakeMux()
    chan.stats = ch.Stats()
    args = _args_of(frame(value=SHAPES["escape_heavy"]))
    with pytest.raises(RuntimeError):
        await chan.call("variable.deliver", args)
    assert len(seen[0]) == SD.admit("variable.deliver", args)


def test_the_validators_refuse_what_the_contract_does_not_carry():
    good = _args_of(frame())
    for bad in (
        {**good, "name": "x"},  # a payload-chosen name is never accepted
        {**good, "target": "/etc/x"},
        {k: v for k, v in good.items() if k != "sent_at"},
        {**good, "variable_uid": "../../x"},
        {**good, "revision": 0},
        {**good, "lease_seconds": SD.LEASE_MAX_S + 1},
        {**good, "sent_at": float("inf")},
        {**good, "value_b64": "not base64!"},
        {**good, "value_b64": base64.b64encode(b"\xff\xfe").decode()},
        {**good, "value_b64": SD.encode_value(" padded-secret ")},
        {**good, "value_b64": SD.encode_value("short")},
    ):
        with pytest.raises(ch.BadArgs):
            SD.deliver_args(bad)
    renew = {k: v for k, v in good.items() if k != "value_b64"}
    assert SD.renew_args(renew)["revision"] == 1
    with pytest.raises(ch.BadArgs):
        SD.renew_args(good)  # a renewal never carries a value


def test_the_four_verbs_are_in_the_peer_table_only():
    for name in ("variable.deliver", "variable.renew", "variable.revoke", "variable.ack"):
        assert name in verbs.PEER and name not in verbs.PAIR


# ── the receiver: revisions, renewals, tombstones ─────────────────────


def test_duplicate_and_out_of_order_deliveries_never_change_the_committed_value(tmp_path, project):
    r = Receiver(tmp_path)
    assert r.deliver(frame(1, 1, V1)) == 1
    assert r.deliver(frame(2, 2, V2)) == 2
    before = tuple(r.row())
    assert r.deliver(frame(1, 3, V1)) == 2  # older: ignored, the committed revision acked
    assert r.deliver(frame(2, 2, V2)) == 2  # a duplicate: acked again, nothing changes
    assert tuple(r.row()) == before
    r.bind(project)
    assert r.resolve(project) == V2
    assert r.files() == [f"{r.mirror}.{GRANT}.2.bin"]


def test_an_equal_revision_with_a_greater_renewal_seq_also_renews(tmp_path, monkeypatch):
    r = Receiver(tmp_path)
    t0 = time.time()
    monkeypatch.setattr(SD, "_wall", lambda: t0)
    r.deliver(frame(1, 1, lease=100, sent_at=t0))
    monkeypatch.setattr(SD, "_wall", lambda: t0 + 50)
    r.deliver(frame(1, 2, lease=100, sent_at=t0 + 50))
    assert r.row()["lease_until"] == t0 + 150 and r.row()["renewal_seq"] == 2


def test_an_unchanged_value_is_renewed_beyond_its_original_expiry(tmp_path, project, monkeypatch):
    r = Receiver(tmp_path)
    t0 = time.time()
    monkeypatch.setattr(SD, "_wall", lambda: t0)
    r.deliver(frame(1, 1, lease=100, sent_at=t0))
    r.bind(project)
    monkeypatch.setattr(SD, "_wall", lambda: t0 + 60)
    r.renew(renewal(1, 2, lease=100, sent_at=t0 + 60))
    assert r.row()["lease_until"] == t0 + 160
    assert r.resolve(project, now=t0 + 130) == V1  # past the ORIGINAL lease, still live
    assert unusable(r.resolve, project, now=t0 + 160) == "lapsed"


def test_reordered_and_duplicate_renewals_change_nothing(tmp_path, monkeypatch):
    r = Receiver(tmp_path)
    t0 = time.time()
    monkeypatch.setattr(SD, "_wall", lambda: t0)
    r.deliver(frame(1, 1, lease=100))
    r.renew(renewal(1, 3, lease=1000))
    before = tuple(r.row())
    assert refused(r.renew, renewal(1, 2, lease=50)) == "stale"  # delayed: an older seq
    assert refused(r.renew, renewal(1, 3, lease=5000)) == "stale"  # a duplicate seq
    assert refused(r.renew, renewal(2, 4, lease=5000)) == "stale"  # not the committed revision
    assert tuple(r.row()) == before


def test_a_renewal_survives_a_restart_because_its_sequence_is_persisted(tmp_path, monkeypatch):
    r = Receiver(tmp_path)
    r.deliver(frame(1, 1))
    r.renew(renewal(1, 5))
    again = store.Store(tmp_path / "recv")  # a restart: a new store object over the same file
    assert refused(SD.apply_renew, again, r.peer.peer_id, renewal(1, 4), SD._monotonic()) == (
        "stale"
    )
    SD.apply_renew(again, r.peer.peer_id, renewal(1, 6), SD._monotonic())
    assert r.row()["renewal_seq"] == 6


def test_a_repair_keeps_its_lease_unless_its_sequence_is_greater(tmp_path, project, monkeypatch):
    r = Receiver(tmp_path)
    t0 = time.time()
    monkeypatch.setattr(SD, "_wall", lambda: t0)
    r.deliver(frame(1, 4, lease=100))
    r.bind(project)
    (SD._values_dir(r.st) / f"{r.mirror}.{GRANT}.1.bin").unlink()  # the value is lost
    SD.reconcile(r.st)
    assert r.row()["needs_repair"] == 1
    assert unusable(r.resolve, project) == "needs_repair"
    monkeypatch.setattr(SD, "_wall", lambda: t0 + 40)
    assert r.deliver(frame(1, 4, lease=500, sent_at=t0 + 40)) == 1  # same seq: lease kept
    assert r.row()["lease_until"] == t0 + 100 and r.row()["needs_repair"] == 0
    assert r.resolve(project) == V1
    (SD._values_dir(r.st) / f"{r.mirror}.{GRANT}.1.bin").unlink()
    SD.reconcile(r.st)
    assert r.deliver(frame(1, 5, lease=500, sent_at=t0 + 40)) == 1  # greater seq: renewed too
    assert r.row()["lease_until"] == t0 + 540


def test_a_same_revision_retry_repairs_a_pending_value(tmp_path, project, monkeypatch):
    r = Receiver(tmp_path)

    def crash(step):
        if step == "after_row":
            raise Crash()

    monkeypatch.setattr(SD, "_step_hook", crash)
    with pytest.raises(Crash):
        r.deliver(frame(1, 1))
    monkeypatch.setattr(SD, "_step_hook", None)
    r.bind(project)
    assert r.files() == [f"{r.mirror}.{GRANT}.1.pending"]
    assert unusable(r.resolve, project) == "needs_repair"  # pending is never used
    assert r.deliver(frame(1, 2)) == 1  # never acknowledged as applied while incomplete
    assert r.resolve(project) == V1 and r.files() == [f"{r.mirror}.{GRANT}.1.bin"]


def test_a_tombstone_is_terminal_against_any_later_deliver_or_renew(tmp_path, project):
    r = Receiver(tmp_path)
    r.deliver(frame(1, 1))
    r.bind(project)
    r.revoke(GRANT, 1)
    assert r.row() is None and r.files() == []
    assert unusable(r.resolve, project) == "not_bound"  # the binding went with the copy
    for late in (frame(1, 2), frame(9, 9, V2)):
        assert refused(r.deliver, late) == "revoked"
    assert refused(r.renew, renewal(1, 10)) == "revoked"
    # A re-grant is a new grant id: it applies (and needs a new binding).
    assert r.deliver(frame(1, 1, V2, grant=GRANT2)) == 1
    assert unusable(r.resolve, project) == "not_bound"


def test_a_regrant_tombstones_the_older_grant_and_drops_its_bindings(tmp_path, project):
    r = Receiver(tmp_path)
    r.deliver(frame(3, 3, V1))
    r.bind(project)
    assert r.deliver(frame(1, 1, V2, grant=GRANT2)) == 1
    assert r.files() == [f"{r.mirror}.{GRANT2}.1.bin"]
    assert unusable(r.resolve, project) == "not_bound"
    assert refused(r.deliver, frame(4, 4, V3)) == "revoked"  # the old grant is over


def test_a_copy_is_bound_to_the_authenticated_peer_never_to_the_payload(tmp_path, project):
    r = Receiver(tmp_path)
    other = trusted(r.st, "other")
    r.deliver(frame(1, 1))
    r.bind(project)
    # The other peer names the same uid: its copy lives under ITS namespace.
    SD.apply_deliver(r.st, other.peer_id, frame(1, 1, V2), SD._monotonic())
    ids = {row["mirror_id"] for row in SD.received(r.st)}
    assert ids == {r.mirror, SD.mirror_id_for(other.peer_id, UID)}
    # A peer can neither revoke nor renew another peer's copy, nor unbind it (Hermes 9453):
    # the revoke names this copy's grant id, and reaches nothing of it.
    SD.apply_revoke(r.st, other.peer_id, {"grant_id": GRANT, "variable_uid": UID, "revision": 1})
    assert r.row() is not None
    assert r.resolve(project) == V1
    mine = next(v for v in SD.received(r.st) if v["mirror_id"] == r.mirror)
    assert mine["bindings"] == [{"project_id": project, "name": "api_token", "agent_access": False}]
    other_grant = {"grant_id": GRANT, "variable_uid": "f" * 32, "revision": 1}
    SD.apply_revoke(r.st, other.peer_id, other_grant)
    assert r.resolve(project) == V1


def test_a_retained_holder_never_outlives_its_own_binding_or_agent_access(tmp_path, project):
    """Hermes 9453: a holder is re-checked against ITS copy, binding and agent access, never
    against whatever holds its name in the project now."""
    st = store.Store()
    a, b = trusted(st, "a"), trusted(st, "b")
    SD.apply_deliver(st, a.peer_id, frame(1, 1, V1), SD._monotonic())
    SD.apply_deliver(st, b.peer_id, frame(1, 1, V2, grant=GRANT2), SD._monotonic())
    ma, mb = SD.mirror_id_for(a.peer_id, UID), SD.mirror_id_for(b.peer_id, UID)
    SD.bind(st, ma, project, name="api_token", agent_access=True)
    holder = SD.offered(st, project)[0]["api_token"]
    assert SD.value_for(st, holder) == V1.encode()
    # agent_access turned off: the old holder serves nothing.
    SD.bind(st, ma, project, name="api_token", agent_access=False)
    assert SD.value_for(st, holder) is None
    # Unbound, and another peer's copy bound under the same name: still nothing, never B's.
    SD.unbind(st, ma, project)
    SD.bind(st, mb, project, name="api_token", agent_access=True)
    assert SD.value_for(st, holder) is None
    assert SD.value_for(st, SD.offered(st, project)[0]["api_token"]) == V2.encode()


def test_a_delivery_racing_a_revoke_ends_with_no_copy_in_either_order(
    tmp_path, project, monkeypatch
):
    # Revoke first: the delivery is refused.
    r = Receiver(tmp_path, "one")
    r.revoke(GRANT, 0)
    assert refused(r.deliver, frame(1, 1)) == "revoked"
    assert r.row() is None and r.files() == []
    # Delivery first, held inside the lock: the revoke waits for it and then deletes it.
    r2 = Receiver(tmp_path, "two")
    gate, entered = threading.Event(), threading.Event()

    def hold(step):
        if step == "before_commit":
            entered.set()
            assert gate.wait(10)

    monkeypatch.setattr(SD, "_step_hook", hold)
    t = threading.Thread(target=lambda: r2.deliver(frame(1, 1)))
    t.start()
    assert entered.wait(10)
    done = threading.Event()
    rv = threading.Thread(target=lambda: (r2.revoke(GRANT, 1), done.set()))
    rv.start()
    time.sleep(0.2)
    assert not done.is_set()  # serialized behind the delivery's lock
    gate.set()
    t.join(10)
    rv.join(10)
    monkeypatch.setattr(SD, "_step_hook", None)
    assert r2.row() is None and r2.files() == []
    assert refused(r2.deliver, frame(1, 2)) == "revoked"


# ── crash consistency: a crash between each step ──────────────────────


STEPS = ("after_pending", "after_row", "after_flip", "after_cleanup")


@pytest.mark.parametrize("step", STEPS)
@pytest.mark.parametrize("case", ["initial", "rotation"])
def test_a_crash_between_application_steps_never_launches_a_mismatched_revision(
    tmp_path, project, monkeypatch, step, case
):
    r = Receiver(tmp_path)
    rev, value, old = (1, V1, None) if case == "initial" else (2, V2, V1)
    if case == "rotation":
        r.deliver(frame(1, 1, V1))

    def crash(at):
        if at == step:
            raise Crash()

    monkeypatch.setattr(SD, "_step_hook", crash)
    with pytest.raises(Crash):
        r.deliver(frame(rev, rev, value))
    monkeypatch.setattr(SD, "_step_hook", None)
    # A restart: a new store object, the reconciler, then launches.
    st2 = store.Store(tmp_path / "recv")
    SD.reconcile(st2)
    row = r.row()
    if row is not None:
        SD.bind(st2, r.mirror, project, name="api_token", agent_access=False)

    def launch():
        try:
            return SD.resolve(st2, project, "api_token")
        except SD.Unusable as exc:
            return exc.reason

    got = launch()
    # Whatever survived: a value launched is the one of the row's committed revision.
    if row is not None and got in (V1, V2):
        assert got == {1: V1, 2: V2}[row["revision"]]
    if step == "after_pending":
        assert got == (old or "not_bound")
    elif step == "after_row":
        assert got == "needs_repair"  # the row says the new revision; its value is not visible
    else:
        assert got == value
    # Every file left is the committed visible value: a pending or an older one never survives.
    if row is not None and not r.row()["needs_repair"]:
        assert r.files() == [f"{r.mirror}.{GRANT}.{r.row()['revision']}.bin"]
    else:
        assert r.files() == []
    # The owner's retry of the same revision completes it; only then is it acknowledged.
    assert r.deliver(frame(rev, rev + 10, value)) == rev
    if row is None:
        SD.bind(st2, r.mirror, project, name="api_token", agent_access=False)
    assert launch() == value
    assert r.files() == [f"{r.mirror}.{GRANT}.{rev}.bin"]


def test_a_restart_mid_handler_commits_nothing(tmp_path, project, monkeypatch):
    r = Receiver(tmp_path)

    def die(step):
        if step == "before_commit":
            raise Crash()

    monkeypatch.setattr(SD, "_step_hook", die)
    with pytest.raises(Crash):
        r.deliver(frame(1, 1))
    monkeypatch.setattr(SD, "_step_hook", None)
    SD.reconcile(store.Store(tmp_path / "recv"))
    assert r.row() is None and r.files() == []


# ── the latest-apply deadline and the clocks ──────────────────────────


def test_a_frame_held_past_the_apply_window_refuses_to_commit(tmp_path, monkeypatch):
    r = Receiver(tmp_path)
    received = SD._monotonic()
    real = time.monotonic

    def late(step):
        if step == "before_commit":
            monkeypatch.setattr(SD, "_monotonic", lambda: real() + SD.APPLY_WINDOW_S + 1)

    monkeypatch.setattr(SD, "_step_hook", late)
    assert refused(r.deliver, frame(1, 1), received) == "too_late"
    monkeypatch.setattr(SD, "_step_hook", None)
    SD.reconcile(r.st)
    assert r.row() is None and r.files() == []


def test_time_spent_waiting_for_the_delivery_lock_counts_against_the_apply_window(
    tmp_path, monkeypatch
):
    """The deadline is checked at the commit itself, after the lock was had: a frame received
    in time that waited behind another holder past the window commits nothing."""
    r = Receiver(tmp_path)
    received = SD._monotonic()
    real = time.monotonic
    held, release = threading.Event(), threading.Event()

    def holder():
        with SD._locked(r.st):
            held.set()
            assert release.wait(10)

    t = threading.Thread(target=holder)
    t.start()
    assert held.wait(10)
    outcome = {}

    def deliver():
        try:
            r.deliver(frame(1, 1), received)
        except SD.Refusal as exc:
            outcome["code"] = exc.code

    d = threading.Thread(target=deliver)
    d.start()
    time.sleep(0.2)  # the delivery is waiting for the lock
    monkeypatch.setattr(SD, "_monotonic", lambda: real() + SD.APPLY_WINDOW_S + 1)
    release.set()
    t.join(10)
    d.join(10)
    assert outcome == {"code": "too_late"}
    SD.reconcile(r.st)
    assert r.row() is None and r.files() == []


def test_a_persisted_lease_never_gains_a_fresh_duration_on_restart(tmp_path, project, monkeypatch):
    r = Receiver(tmp_path)
    t0 = time.time()
    monkeypatch.setattr(SD, "_wall", lambda: t0)
    r.deliver(frame(1, 1, lease=100, sent_at=t0))
    r.bind(project)
    lease = r.row()["lease_until"]
    # A restart later: a new store object, the reconciler, and the owner's duplicate frame.
    monkeypatch.setattr(SD, "_wall", lambda: t0 + 90)
    st2 = store.Store(tmp_path / "recv")
    SD.reconcile(st2)
    SD.apply_deliver(st2, r.peer.peer_id, frame(1, 1, lease=100, sent_at=t0 + 90), SD._monotonic())
    assert r.row()["lease_until"] == lease == t0 + 100
    assert unusable(SD.resolve, st2, project, "api_token", now=t0 + 100) == "lapsed"


def test_a_delayed_open_beyond_the_skew_tolerance_is_refused(tmp_path):
    r = Receiver(tmp_path)
    old = SD._wall() - SD.SKEW_TOLERANCE_S - 1
    assert refused(r.deliver, frame(1, 1, sent_at=old)) == "clock_skew"
    future = SD._wall() + SD.SKEW_TOLERANCE_S + 1
    assert refused(r.deliver, frame(1, 1, sent_at=future)) == "clock_skew"
    r.deliver(frame(1, 1))
    assert refused(r.renew, renewal(1, 2, sent_at=old)) == "clock_skew"
    assert r.row()["renewal_seq"] == 1


@pytest.mark.parametrize(
    ("skew", "delay"),
    [
        (0, 0),
        (0, SD.SKEW_TOLERANCE_S - 1),  # a delayed OPEN, still fresh
        (SD.SKEW_TOLERANCE_S - 1, 0),  # the receiver's clock ahead
        (-(SD.SKEW_TOLERANCE_S - 1), 2 * SD.SKEW_TOLERANCE_S - 10),  # behind, and delayed
    ],
)
def test_delayed_application_across_the_grant_expiry_lapses_by_the_displayed_time(
    tmp_path, project, monkeypatch, skew, delay
):
    """The owner caps the lease at the grant's expiry and shows the latest deletion time; the
    receiver applies as late as its checks allow, with its clock anywhere inside the skew
    contract, and the copy is gone by the displayed time (on the owner's clock) every time."""
    owner = store.Store(tmp_path / "owner")
    r = Receiver(tmp_path)
    peer = trusted(owner, "receiver")
    rec = library_secret()
    t0 = time.time()
    monkeypatch.setattr(SD, "_wall", lambda: t0)
    g = SD.create_variable_grant(
        owner, variable_id=rec["id"], peer_id=peer.peer_id, expires_in=120, accept_risk=True
    )
    monkeypatch.setattr(SD, "_wall", lambda: t0 + 100)
    monkeypatch.setattr(grants, "_clock", lambda: t0 + 100)
    _verb, args, _size = SD.prepare(owner, g.grant_id, peer.peer_id, "deliver")
    assert args["lease_seconds"] == 20  # capped at the grant's expiry
    latest = SD.get_grant(owner, g.grant_id).latest_deletion_at
    assert latest == t0 + 100 + 20 + SD.APPLY_WINDOW_S + SD.SKEW_TOLERANCE_S
    assert latest <= g.expires_at + SD.DELETION_SLACK_S  # outlives the grant by 2.5 min at most
    # True time of application: sent + delay; the receiver's clock reads that plus its skew.
    applied_true = t0 + 100 + delay
    monkeypatch.setattr(SD, "_wall", lambda: applied_true + skew)
    a = SD.deliver_args(args)
    SD.apply_deliver(r.st, r.peer.peer_id, a, SD._monotonic())
    mirror = SD.mirror_id_for(r.peer.peer_id, a["variable_uid"])
    SD.bind(r.st, mirror, project, name="api_token", agent_access=False)
    with r.st._connect() as con:
        lease_until = con.execute(
            "SELECT lease_until FROM variable_mirrors WHERE mirror_id = ?", (mirror,)
        ).fetchone()[0]
    # The receiver deletes when ITS clock reaches lease_until: in true time, lease_until - skew.
    assert lease_until - skew <= latest
    assert lease_until <= applied_true + skew + 20  # never longer than its own lease
    assert unusable(SD.resolve, r.st, project, "api_token", now=lease_until) == "lapsed"
    SD.reconcile(r.st, now=lease_until)
    assert SD.received(r.st) == [] and SD._files(r.st) == []


# ── the owner ─────────────────────────────────────────────────────────


@pytest.fixture
def owner(tmp_path):
    st = store.Store(tmp_path / "owner")
    return st, trusted(st, "receiver")


def test_a_grant_is_one_secret_at_use_with_the_operators_explicit_word(owner):
    st, peer = owner
    rec = library_secret()
    with pytest.raises(SD.DeliveryError) as exc:
        SD.create_variable_grant(st, variable_id=rec["id"], peer_id=peer.peer_id)
    assert exc.value.code == "risk"
    g = SD.create_variable_grant(st, variable_id=rec["id"], peer_id=peer.peer_id, accept_risk=True)
    assert (g.level, g.revision, g.lease_seconds) == ("use", 1, SD.LEASE_DEFAULT_S)
    with pytest.raises(SD.DeliveryError) as exc:
        SD.create_variable_grant(st, variable_id=rec["id"], peer_id=peer.peer_id, accept_risk=True)
    assert exc.value.code == "conflict"  # one live grant per secret and peer
    text = variables.create({"name": "region", "kind": "text", "value": "eu-west-1"})
    with pytest.raises(SD.DeliveryError) as exc:
        SD.create_variable_grant(st, variable_id=text["id"], peer_id=peer.peer_id, accept_risk=True)
    assert exc.value.code == "not_shareable"  # a text variable is #2128's, never delivered here
    # The database is the arbiter of the level.
    with st._write() as con, pytest.raises(sqlite3.IntegrityError):
        con.execute("UPDATE variable_grants SET level = 'view'")


def test_a_received_secret_cannot_be_reshared(tmp_path, monkeypatch):
    r = Receiver(tmp_path)
    r.deliver(frame(1, 1))
    other = trusted(r.st, "third")
    # The receiver's own library is empty: the delivered copy is not a library record.
    monkeypatch.setenv("AGENT_SESSIONS_TEMPLATE_VARS", str(tmp_path / "receiver-vars.json"))
    for vid in (r.mirror, UID):
        with pytest.raises(SD.DeliveryError) as exc:
            SD.create_variable_grant(r.st, variable_id=vid, peer_id=other.peer_id, accept_risk=True)
        assert exc.value.code in ("not_found", "not_shareable")


def test_authorize_has_a_variable_branch_with_one_refusal(owner, monkeypatch):
    st, peer = owner
    stranger = trusted(st, "stranger")
    rec = library_secret()
    g = SD.create_variable_grant(st, variable_id=rec["id"], peer_id=peer.peer_id, accept_risk=True)
    ok = grants.authorize(st, g.grant_id, peer.peer_id, 1, kind="variable", need="use")
    assert ok is not None and ok.variable_id == rec["id"]
    assert (
        grants.authorize(st, g.grant_id, stranger.peer_id, 1, kind="variable", need="use") is None
    )
    assert grants.authorize(st, g.grant_id, peer.peer_id, 2, kind="variable", need="use") is None
    assert grants.authorize(st, g.grant_id, peer.peer_id, 1, kind="variable", need="view") is None
    # A session check never serves a variable grant, nor the other way round.
    assert grants.authorize(st, g.grant_id, peer.peer_id, 1, kind="api") is None
    # The variable is cleared: no longer a set secret.
    current = next(v for v in variables.library()["variables"] if v["id"] == rec["id"])
    variables.update(rec["id"], {"clear_value": True}, current["updated_at"])
    assert grants.authorize(st, g.grant_id, peer.peer_id, 1, kind="variable", need="use") is None
    # The same name again is ANOTHER uid: the grant does not follow it.
    current = next(v for v in variables.library()["variables"] if v["id"] == rec["id"])
    variables.delete(rec["id"], current["updated_at"])
    again = library_secret()
    assert again["id"] != rec["id"]
    assert grants.authorize(st, g.grant_id, peer.peer_id, 1, kind="variable", need="use") is None
    assert SD.prepare(st, g.grant_id, peer.peer_id, "deliver") is None
    assert SD.get_grant(st, g.grant_id).end_reason == "variable_gone"


def test_the_latest_deletion_time_counts_every_frame_sent_acknowledged_or_not(owner, monkeypatch):
    st, peer = owner
    rec = library_secret()
    t0 = time.time()
    monkeypatch.setattr(SD, "_wall", lambda: t0)
    g = SD.create_variable_grant(
        st, variable_id=rec["id"], peer_id=peer.peer_id, lease_seconds=600, accept_risk=True
    )
    SD.prepare(st, g.grant_id, peer.peer_id, "deliver")
    first = SD.get_grant(st, g.grant_id).latest_deletion_at
    assert first == t0 + 600 + SD.DELETION_SLACK_S
    monkeypatch.setattr(SD, "_wall", lambda: t0 + 100)
    _verb, args, _ = SD.prepare(st, g.grant_id, peer.peer_id, "renew")
    assert args["renewal_seq"] == 2 and "value_b64" not in SD.get_grant(st, g.grant_id).__dict__
    assert SD.get_grant(st, g.grant_id).latest_deletion_at == t0 + 700 + SD.DELETION_SLACK_S
    # Revoked and never acknowledged: revoking until the latest time, then lapsed.
    g = SD.revoke_variable_grant(st, g.grant_id)
    assert SD.status(g, t0 + 200) == "revoking"
    assert SD.status(g, t0 + 700 + SD.DELETION_SLACK_S) == "lapsed"
    assert SD.public(g, t0 + 200)["latest_deletion_at"] == t0 + 700 + SD.DELETION_SLACK_S


def test_only_the_newest_revision_is_sent(owner):
    st, peer = owner
    rec = library_secret()
    g = SD.create_variable_grant(st, variable_id=rec["id"], peer_id=peer.peer_id, accept_risk=True)
    rotate(rec, V2)
    rotate(rec, V3)
    verb, args, _ = SD.prepare(st, g.grant_id, peer.peer_id, "deliver")
    assert verb == "variable.deliver" and args["revision"] == 2
    assert base64.b64decode(args["value_b64"]).decode() == V3
    assert [e["event"] for e in SD.grant_events(st, g.grant_id)] == [
        "granted",
        "rotated",
        "delivered",
    ]


@pytest.mark.anyio
async def test_one_request_in_flight_per_peer_and_at_most_four_peers_at_once(tmp_path, monkeypatch):
    st = store.Store(tmp_path / "owner")
    rec = library_secret()
    peers = [trusted(st, f"p{i}") for i in range(7)]
    for p in peers:
        SD.create_variable_grant(st, variable_id=rec["id"], peer_id=p.peer_id, accept_risk=True)
        library_secret(f"extra_{p.peer_id[:6]}", V2)
    for p in peers:
        rid = next(
            v["id"]
            for v in variables.library()["variables"]
            if v["name"] == f"extra_{p.peer_id[:6]}"
        )
        SD.create_variable_grant(st, variable_id=rid, peer_id=p.peer_id, accept_risk=True)
    in_flight: dict[str, int] = {}
    peak_per_peer: dict[str, int] = {}
    active = {"now": 0, "peak": 0}

    class Chan:
        def __init__(self, pid):
            self.pid = pid
            self.closed = False

        async def call(self, verb, args, timeout=None):
            in_flight[self.pid] = in_flight.get(self.pid, 0) + 1
            peak_per_peer[self.pid] = max(peak_per_peer.get(self.pid, 0), in_flight[self.pid])
            active["now"] += 1
            active["peak"] = max(active["peak"], active["now"])
            await asyncio.sleep(0.05)
            active["now"] -= 1
            in_flight[self.pid] -= 1
            if verb == "variable.deliver":
                SD.record_ack(st, args["grant_id"], self.pid, args["revision"])
            return {}

    class Fed:
        _stopped = False

        def __init__(self):
            self.store = st
            self.tasks = set()

        def channel_for(self, pid):
            return Chan(pid)

        def _spawn(self, coro):
            t = asyncio.get_running_loop().create_task(coro)
            self.tasks.add(t)
            return t

    fed = Fed()
    d = SD.Deliverer(fed)
    for p in peers:
        d.kick(p.peer_id)
    await until(lambda: not d._running, timeout=20)
    assert max(peak_per_peer.values()) == 1  # one request in flight per peer
    assert active["peak"] <= SD.PEERS_DELIVERING_MAX
    assert all(SD.status(g, time.time()) == "delivered" for g in SD.list_grants(st))
    assert max(d.buffered.values()) == 0  # nothing held once the frame left


# ── unpair, lapse, and the secret contract ────────────────────────────


def test_unpairing_on_the_receiver_deletes_the_copies_at_once(tmp_path, project):
    r = Receiver(tmp_path)
    r.deliver(frame(1, 1))
    r.bind(project)
    r.st.revoke(r.peer.peer_id)
    assert r.row() is None
    SD.reconcile(r.st)
    assert r.files() == []
    assert unusable(r.resolve, project) == "not_bound"


def test_unpaired_while_offline_the_copy_goes_at_its_lease_end_at_the_latest(
    tmp_path, project, monkeypatch
):
    owner = store.Store(tmp_path / "owner")
    peer = trusted(owner, "receiver")
    rec = library_secret()
    t0 = time.time()
    monkeypatch.setattr(SD, "_wall", lambda: t0)
    g = SD.create_variable_grant(
        owner, variable_id=rec["id"], peer_id=peer.peer_id, lease_seconds=600, accept_risk=True
    )
    _verb, args, _ = SD.prepare(owner, g.grant_id, peer.peer_id, "deliver")
    r = Receiver(tmp_path)
    a = SD.deliver_args(args)
    SD.apply_deliver(r.st, r.peer.peer_id, a, SD._monotonic())
    mirror = SD.mirror_id_for(r.peer.peer_id, a["variable_uid"])
    SD.bind(r.st, mirror, project, name="api_token", agent_access=False)
    # The owner unpairs while the receiver is offline: no revoke can reach it.
    owner.revoke(peer.peer_id)
    g = SD.get_grant(owner, g.grant_id)
    assert g.end_reason == "peer_revoked" and SD.status(g, t0 + 1) == "revoking"
    assert SD.plan(owner, peer.peer_id) == []  # nothing is sent to a key no longer trusted
    assert SD.resolve(r.st, project, "api_token", now=t0 + 599) == V1
    assert unusable(SD.resolve, r.st, project, "api_token", now=t0 + 600) == "lapsed"
    SD.reconcile(r.st, now=t0 + 600)
    assert SD._files(r.st) == []
    assert SD.status(g, g.latest_deletion_at) == "lapsed"


def test_agent_access_stays_off_until_the_receiving_operator_turns_it_on(tmp_path, project):
    st = store.Store()  # THIS instance's federation store, as the broker reads it
    peer = trusted(st)
    SD.apply_deliver(st, peer.peer_id, frame(1, 1), SD._monotonic())
    mirror = SD.mirror_id_for(peer.peer_id, UID)
    offered, refused_ = secrets_broker._offered(project)
    assert "api_token" not in offered  # not bound: nothing offered
    SD.bind(st, mirror, project, name="api_token", agent_access=False)
    offered, refused_ = secrets_broker._offered(project)
    assert "api_token" not in offered and refused_["api_token"] == "access_off"
    SD.bind(st, mirror, project, name="api_token", agent_access=True)
    offered, _ = secrets_broker._offered(project)
    holder = offered["api_token"]
    assert V1 not in json.dumps(holder)
    assert secrets_broker._value(holder) == V1.encode()
    marker = secrets_broker._marker(holder)
    # A rotation makes an earlier copy not current; a revoke makes it unservable.
    SD.apply_deliver(st, peer.peer_id, frame(2, 2, V2), SD._monotonic())
    assert secrets_broker._value(holder) is None
    offered, _ = secrets_broker._offered(project)
    assert secrets_broker._marker(offered["api_token"]) != marker
    SD.apply_revoke(st, peer.peer_id, {"grant_id": GRANT, "variable_uid": UID, "revision": 2})
    offered, _ = secrets_broker._offered(project)
    assert "api_token" not in offered


def test_a_binding_never_shadows_a_projects_own_variable(tmp_path, project):
    r = Receiver(tmp_path)
    r.deliver(frame(1, 1))
    with pytest.raises(SD.DeliveryError) as exc:
        r.bind(project, name="bad name")
    assert exc.value.code == "invalid"
    with pytest.raises(SD.DeliveryError) as exc:
        r.bind("nonexistent-project")
    assert exc.value.code == "not_found"


def test_delivered_values_are_redacted_and_retired_when_deleted(tmp_path, project):
    st = store.Store()
    peer = trusted(st)
    SD.apply_deliver(st, peer.peer_id, frame(1, 1, V1), SD._monotonic())
    assert V1 in template_secrets.redaction_values()
    assert V1 not in template_secrets.redact_text(f"the token is {V1}.")
    SD.apply_deliver(st, peer.peer_id, frame(2, 2, V2), SD._monotonic())  # V1 is replaced
    SD.apply_revoke(st, peer.peer_id, {"grant_id": GRANT, "variable_uid": UID, "revision": 2})
    assert SD._files(st) == []
    values = template_secrets.redaction_values()
    assert V1 in values and V2 in values  # retired: still in transcripts from before


def test_redaction_fails_closed_on_a_delivered_value_that_does_not_open(tmp_path):
    st = store.Store()
    peer = trusted(st)
    SD.apply_deliver(st, peer.peer_id, frame(1, 1), SD._monotonic())
    path = SD._files(st)[0]
    path.write_bytes(path.read_bytes()[:-1] + b"\x00")  # tampered
    with pytest.raises(template_secrets.RedactionUnavailable):
        template_secrets.redaction_values()
    SD.reconcile(st)  # the reconciler removes it and marks the copy for repair
    assert SD._files(st) == []
    template_secrets.redaction_values()


def _app(fed) -> TestClient:
    app = FastAPI()

    def logged_in():
        return "admin"

    def csrf_guard():
        return None

    federation_secrets.register(app, federation=fed, logged_in=logged_in, csrf_guard=csrf_guard)
    return TestClient(app)


def test_no_value_in_any_response_log_or_error(tmp_path, project, caplog):
    caplog.set_level(logging.DEBUG)
    owner = service.Federation(directory=tmp_path / "o", static=X25519PrivateKey.generate())
    recv = service.Federation(directory=tmp_path / "r", static=X25519PrivateKey.generate())
    peer_r = trusted(owner.store, "receiver")
    peer_o = trusted(recv.store, "owner")
    rec = library_secret()
    oc, rc = _app(owner), _app(recv)
    answers = []
    r = oc.post(
        "/api/federation/variable-grants",
        json={"variable_id": rec["id"], "peer_id": peer_r.peer_id, "accept_risk": True},
    )
    assert r.status_code == 201, r.text
    answers.append(r.text)
    gid = r.json()["grant"]["grant_id"]
    _v, args, _ = SD.prepare(owner.store, gid, peer_r.peer_id, "deliver")
    a = SD.deliver_args(args)
    SD.apply_deliver(recv.store, peer_o.peer_id, a, SD._monotonic())
    SD.record_ack(owner.store, gid, peer_r.peer_id, 1)
    mirror = SD.mirror_id_for(peer_o.peer_id, a["variable_uid"])
    for resp in (
        oc.get("/api/federation/variable-grants"),
        oc.get(f"/api/federation/variable-grants?peer={peer_r.peer_id}"),
        oc.get(f"/api/federation/variable-grants/{gid}/events"),
        oc.post("/api/federation/variable-grants", json={"variable_id": rec["id"]}),
        oc.post("/api/federation/variable-grants", json={"variable_id": rec["id"], "x": 1}),
        rc.get("/api/federation/shared-variables"),
        rc.put(
            f"/api/federation/shared-variables/{mirror}/bindings/{project}",
            json={"name": "api_token"},
        ),
        rc.put(
            f"/api/federation/shared-variables/{mirror}/bindings/{project}",
            json={"name": "Not Valid"},
        ),
        rc.put("/api/federation/shared-variables/nope/bindings/x", json={"name": "a"}),
        rc.delete(f"/api/federation/shared-variables/{mirror}/bindings/{project}"),
        oc.post(f"/api/federation/variable-grants/{gid}/revoke"),
    ):
        answers.append(resp.text)
    listed = rc.get("/api/federation/shared-variables").json()["variables"]
    assert listed[0]["mirror_id"] == mirror and listed[0]["bindings"] == []
    b64 = base64.b64encode(V1.encode()).decode()
    for text in [*answers, caplog.text]:
        assert V1 not in text and b64 not in text
    # Nor in either federation.db, nor in plaintext in a value file.
    for st in (owner.store, recv.store):
        assert V1.encode() not in st.db_path.read_bytes()
        for path in SD._files(st):
            assert V1.encode() not in path.read_bytes()


def test_schema_5_migrates_to_6_with_a_backup_first_and_a_newer_file_is_refused(tmp_path):
    d = tmp_path / "fed"
    d.mkdir()
    db = d / store.DB_FILE
    con = sqlite3.connect(db)
    for statements in (
        store._SCHEMA_V1,
        store._SCHEMA_V2,
        store._SCHEMA_V3,
        store._SCHEMA_V4,
        store._SCHEMA_V5,
    ):
        for stmt in statements:
            con.execute(stmt)
    con.execute("PRAGMA user_version=5")
    con.commit()
    con.close()
    st = store.Store(d)
    assert st.list_peers() == []
    con = sqlite3.connect(db)
    assert con.execute("PRAGMA user_version").fetchone()[0] == store.SCHEMA_VERSION == 12
    tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert {
        "variable_grants",
        "variable_grant_events",
        "variable_mirrors",
        "variable_tombstones",
        "variable_bindings",
    } <= tables
    con.close()
    backups = list(d.glob("federation.db.bak-v5-*"))
    assert len(backups) == 1
    old = sqlite3.connect(backups[0])
    assert old.execute("PRAGMA user_version").fetchone()[0] == 5
    old.close()
    # A file from a newer build is refused untouched.
    newer = tmp_path / "newer"
    newer.mkdir()
    con = sqlite3.connect(newer / store.DB_FILE)
    con.execute(f"PRAGMA user_version={store.SCHEMA_VERSION + 1}")
    con.commit()
    con.close()
    before = (newer / store.DB_FILE).read_bytes()
    with pytest.raises(store.StoreUnsupported):
        store.Store(newer).list_peers()
    assert (newer / store.DB_FILE).read_bytes() == before


def test_the_variable_events_are_append_only(owner):
    st, peer = owner
    rec = library_secret()
    g = SD.create_variable_grant(st, variable_id=rec["id"], peer_id=peer.peer_id, accept_risk=True)
    with st._write() as con, pytest.raises(sqlite3.IntegrityError):
        con.execute("DELETE FROM variable_grant_events WHERE grant_id = ?", (g.grant_id,))


# ── two real instances ────────────────────────────────────────────────


class Pair:
    def __init__(self, net, a, b):
        self.net, self.a, self.b = net, a, b

    def mirror(self, uid: str) -> str:
        return SD.mirror_id_for(self.a.peer_id, uid)

    def row(self, uid: str):
        with self.b.store._connect() as con:
            return con.execute(
                "SELECT * FROM variable_mirrors WHERE mirror_id = ?", (self.mirror(uid),)
            ).fetchone()


async def _paired(tmp_path, monkeypatch) -> Pair:
    monkeypatch.setattr(service, "DIAL_TICK_S", 0.05)
    monkeypatch.setattr(SD, "BACKOFF_MIN_S", 0.05)
    monkeypatch.setattr(SD, "BACKOFF_MAX_S", 0.2)
    net = Net()
    a, b = net.add("alpha", tmp_path), net.add("beta", tmp_path)
    a.start()
    b.start()
    await _trusted_pair(net, a, b)
    await _same_channel(a, b)
    return Pair(net, a, b)


def _grant(p: Pair, rec: dict, **kw):
    return SD.create_variable_grant(
        p.a.store, variable_id=rec["id"], peer_id=p.b.peer_id, accept_risk=True, **kw
    )


def _status(p: Pair, gid: str) -> str:
    return SD.status(SD.get_grant(p.a.store, gid), time.time())


@pytest.mark.anyio
async def test_two_instances_grant_deliver_bind_launch_rotate_follow_revoke(
    tmp_path, project, monkeypatch
):
    p = await _paired(tmp_path, monkeypatch)
    try:
        rec = library_secret()
        g = await asyncio.to_thread(_grant, p, rec)
        p.a.secrets.kick(p.b.peer_id)
        await until(lambda: _status(p, g.grant_id) == "delivered")
        mirror = p.mirror(rec["id"])
        await asyncio.to_thread(
            SD.bind, p.b.store, mirror, project, name="api_token", agent_access=False
        )
        assert SD.resolve(p.b.store, project, "api_token") == V1  # the launch resolves locally
        # Rotate on the owner: the peer follows.
        rotate(rec, V2)
        await until(lambda: SD.get_grant(p.a.store, g.grant_id).acked_revision == 2, timeout=10)
        assert SD.resolve(p.b.store, project, "api_token") == V2
        assert [f.name for f in SD._files(p.b.store)] == [f"{mirror}.{g.grant_id}.2.bin"]
        # Revoke: the copy goes and the launch refuses.
        await asyncio.to_thread(SD.revoke_variable_grant, p.a.store, g.grant_id)
        p.a.secrets.kick(p.b.peer_id)
        await until(lambda: _status(p, g.grant_id) == "deleted", timeout=10)
        assert p.row(rec["id"]) is None and SD._files(p.b.store) == []
        with pytest.raises(SD.Unusable):
            SD.resolve(p.b.store, project, "api_token")
        events = [e["event"] for e in SD.grant_events(p.a.store, g.grant_id)]
        for name in ("granted", "delivered", "acked", "rotated", "revoked", "revoke_acked"):
            assert name in events
    finally:
        await _stop(p.a, p.b)


@pytest.mark.anyio
async def test_a_lost_ack_is_followed_by_the_same_revision_and_acked_again(
    tmp_path, project, monkeypatch
):
    p = await _paired(tmp_path, monkeypatch)
    try:
        real = SD.record_ack
        dropped = []

        def lose_first(st, grant_id, peer_id, revision):
            if not dropped:
                dropped.append(revision)
                return None
            return real(st, grant_id, peer_id, revision)

        monkeypatch.setattr(SD, "record_ack", lose_first)
        rec = library_secret()
        g = await asyncio.to_thread(_grant, p, rec)
        p.a.secrets.kick(p.b.peer_id)
        await until(lambda: _status(p, g.grant_id) == "delivered", timeout=10)
        assert dropped == [1]
        row = p.row(rec["id"])
        assert row["revision"] == 1 and row["renewal_seq"] >= 2  # the same revision, again
        delivered = [e for e in SD.grant_events(p.a.store, g.grant_id) if e["event"] == "delivered"]
        assert len(delivered) >= 2 and {e["revision"] for e in delivered} == {1}
    finally:
        await _stop(p.a, p.b)


@pytest.mark.anyio
async def test_a_restart_before_the_ack_is_settled_by_the_next_delivery(
    tmp_path, project, monkeypatch
):
    p = await _paired(tmp_path, monkeypatch)
    real_call = ch.Channel.call
    blocked = {"on": True}

    async def call(self, verb, args=None, **kw):
        if verb == "variable.ack" and blocked["on"]:
            raise ch.CallError("closed")  # the receiver died before its ack left
        return await real_call(self, verb, args, **kw)

    monkeypatch.setattr(ch.Channel, "call", call)
    b2 = None
    try:
        rec = library_secret()
        g = await asyncio.to_thread(_grant, p, rec)
        p.a.secrets.kick(p.b.peer_id)
        await until(lambda: p.row(rec["id"]) is not None, timeout=10)
        created = p.row(rec["id"])["created_at"]
        assert _status(p, g.grant_id) == "pending"
        # The receiver restarts: a new service over the same directory and key.
        static = p.b._static
        await p.b.stop()
        b2 = _Node(
            "beta",
            tmp_path,
            addresses=[{"t": "direct", "url": p.net.url("beta")}],
            name="beta",
            dial=p.net.dial,
            static=static,
        )
        p.net.nodes["beta"] = b2
        blocked["on"] = False
        b2.start()
        await until(lambda: _status(p, g.grant_id) == "delivered", timeout=15)
        row = p.row(rec["id"])
        assert row["revision"] == 1 and row["created_at"] == created  # nothing re-created
    finally:
        await _stop(p.a, *(x for x in (b2,) if x is not None))


@pytest.mark.anyio
async def test_a_handler_held_across_the_callers_timeout_and_reset_refuses_to_commit(
    tmp_path, monkeypatch
):
    """Deterministic: the receiver's handler is held at the durable boundary while the owner's
    call times out and resets the stream; released past the apply window, it commits nothing."""
    p = await _paired(tmp_path, monkeypatch)
    gate, entered = threading.Event(), threading.Event()
    real = time.monotonic

    def hold(step):
        if step == "before_commit":
            entered.set()
            assert gate.wait(10)

    resets = []
    real_reset = hf_mux.Stream.reset

    def reset(self, code):
        resets.append(code)
        return real_reset(self, code)

    monkeypatch.setattr(hf_mux.Stream, "reset", reset)

    async def quiet() -> None:
        return None

    # The owner's own delivery loop stays out of it: this test sends the one frame itself.
    monkeypatch.setattr(p.a.secrets, "round", quiet)
    monkeypatch.setattr(p.a.secrets, "kick", lambda peer_id: None)
    try:
        rec = library_secret()
        g = await asyncio.to_thread(_grant, p, rec)
        monkeypatch.setattr(SD, "_step_hook", hold)
        verb, args, _ = await asyncio.to_thread(
            SD.prepare, p.a.store, g.grant_id, p.b.peer_id, "deliver"
        )
        chan = p.a.channel_for(p.b.peer_id)
        with pytest.raises(ch.CallError) as exc:
            await chan.call(verb, args, timeout=0.5)
        assert exc.value.code == "timeout" and ch.RESET_BUSY in resets
        assert entered.is_set()
        # Past the window on the receiver's monotonic clock, then released.
        monkeypatch.setattr(SD, "_monotonic", lambda: real() + SD.APPLY_WINDOW_S + 1)
        gate.set()
        await asyncio.sleep(0.3)
        monkeypatch.setattr(SD, "_step_hook", None)
        await asyncio.to_thread(SD.reconcile, p.b.store)
        assert p.row(rec["id"]) is None and SD._files(p.b.store) == []
        assert SD.get_grant(p.a.store, g.grant_id).acked_revision == 0
        # The owner still counts that frame in the latest deletion time.
        assert SD.get_grant(p.a.store, g.grant_id).latest_deletion_at is not None
    finally:
        gate.set()
        await _stop(p.a, p.b)


@pytest.mark.anyio
async def test_skewed_clocks_fail_closed_and_the_owner_shows_it(tmp_path, monkeypatch):
    p = await _paired(tmp_path, monkeypatch)
    try:
        real = time.time
        # Both instances run in this process: the RECEIVER's check reads `_wall` inside
        # `_fresh`, so skew it there only.
        real_fresh = SD._fresh

        def skewed_fresh(sent_at, received):
            return real_fresh(sent_at - SD.SKEW_TOLERANCE_S - 60, received)

        monkeypatch.setattr(SD, "_fresh", skewed_fresh)
        rec = library_secret()
        g = await asyncio.to_thread(_grant, p, rec)
        p.a.secrets.kick(p.b.peer_id)
        await until(lambda: SD.get_grant(p.a.store, g.grant_id).refusal == "clock_skew")
        assert p.row(rec["id"]) is None
        assert SD.public(SD.get_grant(p.a.store, g.grant_id), real())["status"] == "pending"
        # The receiving operator sees it too (P2): a fixed code and a time, never a value.
        seen = SD.refusals(p.b.store)
        assert seen[p.a.peer_id]["code"] == "clock_skew"
        assert set(seen[p.a.peer_id]) == {"code", "at"}
        assert SD.refusals(p.a.store) == {}
        # Clocks back within the contract: the next frame applies and clears it.
        monkeypatch.setattr(SD, "_fresh", real_fresh)
        p.a.secrets._backoff.pop(p.b.peer_id, None)
        p.a.secrets.kick(p.b.peer_id)
        await until(lambda: p.a.peer_id not in SD.refusals(p.b.store), timeout=20)
        assert p.row(rec["id"]) is not None
    finally:
        await _stop(p.a, p.b)


@pytest.mark.anyio
async def test_an_ack_from_another_peer_or_for_an_unknown_grant_is_the_same_refusal(
    tmp_path, monkeypatch
):
    p = await _paired(tmp_path, monkeypatch)
    try:
        rec = library_secret()
        g = await asyncio.to_thread(_grant, p, rec)
        chan = p.b.channel_for(p.a.peer_id)
        codes = []
        for gid in (g.grant_id, "Z" * 22):
            with pytest.raises(ch.CallError) as exc:
                await chan.call("variable.ack", {"grant_id": gid, "revision": 5})
            codes.append(exc.value.code)
        assert codes == ["no_grant", "no_grant"]
        assert SD.get_grant(p.a.store, g.grant_id).acked_revision == 0
    finally:
        await _stop(p.a, p.b)


def test_variable_ack_is_checked_on_arrival_and_as_the_last_await():
    import ast
    import inspect

    src = inspect.getsource(SD.variable_ack)
    tree = ast.parse(src.strip())
    awaits = [n for n in ast.walk(tree) if isinstance(n, ast.Await)]
    assert len(awaits) == 3
    last = ast.unparse(awaits[-1])
    assert "grants.authorize" in last and "grants.authorize" in ast.unparse(awaits[0])
