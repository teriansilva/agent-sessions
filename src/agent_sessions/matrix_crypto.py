"""End-to-end encryption for the Matrix connector (#3016): the ONLY importer of ``nio``.

``matrix-nio`` supplies the Olm machine and its store. It never opens a connection: every request
is one of `STEPS`, made by the ``ask`` its caller passes (`connector_http`'s fixed table).

* **One device per connector.** The homeserver deletes a device's key messages once a sync with a
  later token was made, so EVERY sync that carries ``since`` hands its answer to `absorb` before
  its token is used again. All work on one connector runs under its `lock`, and everything that
  touches a store runs on ONE thread.
* **Foreign keys are never replaced.** A session that already has keys we didn't make belongs to
  another program (a token copied out of Element): `ForeignKeys`.
* **Who wrote it.** nio checks a message's session against the sender only for verified devices, so
  `decrypt` does it for all: the room key must have come from a device the sender's own account
  lists. Without that, a member could write as somebody else.
* **Who can read it.** The room key goes to every session of exactly the members given, whose
  devices are asked for before each message; any change makes a new key.
* **Signing.** nio has no cross-signing, so `_identity` makes the account's keys and signs this
  session. Keys the account already has are left alone (``signed`` is then False).
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import fcntl
import json
import logging
import os
import secrets
import shutil
import threading
import time
from collections.abc import Awaitable, Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from . import template_secrets

ALGORITHM = "m.megolm.v1.aes-sha2"
#: The requests this module asks for, by name; `connector_http` holds method and path of each.
STEPS = ("upload", "query", "claim", "signing", "signatures", "to_device")
#: One-time keys kept on the homeserver: topped up when fewer than half are left.
KEYS_LOW = 25
#: `ask(step, body, txn)` -> the homeserver's JSON answer. Raises on anything but a yes.
Ask = Callable[..., Awaitable[dict]]

_THREAD = ThreadPoolExecutor(max_workers=1, thread_name_prefix="matrix-crypto")
_OPEN: dict[str, Machine] = {}
_LOCKS: dict[str, threading.Lock] = {}
LOCK_WAIT_S = 30.0
#: Messages whose key hasn't come (kept as ciphertext, across a restart): how long, how many and
#: how much per room. After that they count as unreadable.
WAIT_S = 300.0
WAIT_MAX = 50
WAIT_BYTES = 256 * 1024
#: These need the Commander (a session of HQ's own); the others may pass.
SETUP_CODES = frozenset({"foreign_keys", "no_device", "unreadable"})
#: What an event that couldn't be read is handed on as. No content, no reason from inside.
UNREADABLE = "battlelab.unreadable"
#: ... and one whose key hasn't come: it only holds its place (`hq_inbound`, ``key_wait``).
WAITING = "battlelab.waiting"


class CryptoError(Exception):
    """``code``: ``foreign_keys``, ``no_device``, ``unreadable``, ``no_key``, ``not_theirs``,
    ``bad_event``, ``no_devices``, ``busy``. Never holds key material or a message."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


async def _run(fn, *args):
    return await asyncio.get_running_loop().run_in_executor(_THREAD, fn, *args)


@contextlib.asynccontextmanager
async def lock(iid: str):
    """One at a time per connector. A thread lock: an automation's send has its own event loop."""
    one = _LOCKS.setdefault(iid, threading.Lock())
    end = time.monotonic() + LOCK_WAIT_S
    while not one.acquire(blocking=False):
        if time.monotonic() > end:
            raise CryptoError("busy")
        await asyncio.sleep(0.02)
    try:
        yield
    finally:
        one.release()


def root() -> Path:
    from .connectors import store

    return store.store_path().parent / "matrix-crypto"


def _write(f: Path, text: str) -> None:
    f.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = f.with_name(f"{f.name}.{secrets.token_hex(4)}.new")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o600)
    with os.fdopen(fd, "w") as out:
        out.write(text)
        out.flush()
        os.fsync(out.fileno())
    os.replace(tmp, f)


# ---- how it is going, for Settings ---------------------------------------------------------------


def state(iid: str) -> str | None:
    """``ready``, ``unsigned`` (works; the account's keys are held elsewhere) or one of
    `SETUP_CODES`, as last seen; None when it was never tried."""
    try:
        got = json.loads((root() / iid / "state.json").read_text())
    except (OSError, ValueError):
        return None
    return got if got in {"ready", "unsigned", *SETUP_CODES} else None


def note(iid: str, now: str) -> None:
    if state(iid) != now:
        _write(root() / iid / "state.json", json.dumps(now))


# ---- which rooms were ever encrypted ------------------------------------------------------------

_ROOMS = threading.Lock()


def _rooms(iid: str) -> list[str]:
    f = root() / iid / "rooms.json"
    try:
        got = json.loads(f.read_text())
    except FileNotFoundError:
        return []
    except (OSError, ValueError):
        raise CryptoError("unreadable") from None
    if not isinstance(got, list):
        raise CryptoError("unreadable")
    return got


def was_encrypted(iid: str, room: str) -> bool:
    """Encryption can't be switched off in a room: once seen, a "not encrypted" is not believed."""
    return room in _rooms(iid)


def in_use(iid: str) -> bool:
    """Whether key messages may come: the session is set up (others know its keys, and a room can
    become encrypted at any time), or an encrypted room was seen."""
    try:
        return state(iid) in ("ready", "unsigned") or bool(_rooms(iid))
    except CryptoError:
        return True


def remember(iid: str, room: str) -> None:
    with _ROOMS:
        have = _rooms(iid)
        if room not in have:
            _write(root() / iid / "rooms.json", json.dumps([*have, room]))


def _b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii").rstrip("=")


def _canonical(o: dict) -> bytes:
    bare = {k: v for k, v in o.items() if k not in ("signatures", "unsigned")}
    return json.dumps(bare, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode()


class Machine:
    """One connector's session. Its methods run on `_THREAD` and never wait for the network."""

    def __init__(self, iid: str, user: str, device: str):
        self.iid, self.user, self.device = iid, user, device
        self.dir = root() / iid
        self._load()

    # -- what is on disk

    def _aad(self) -> str:
        return f"matrix-crypto:{self.iid}:{self.user}:{self.device}"

    def _load(self) -> None:
        import nio.crypto
        from nio.store import SqliteStore

        logging.getLogger("nio").setLevel(logging.CRITICAL)  # its lines name people and rooms
        self.dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.dir, 0o700)
        self.held = os.open(self.dir / "owner", os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o600)
        try:
            fcntl.flock(self.held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            os.close(self.held)
            raise CryptoError("busy") from None  # another process has this session open
        try:
            self._open(nio, SqliteStore)
        except BaseException:
            os.close(self.held)
            raise

    def _open(self, nio, sqlite) -> None:
        f = self.dir / "session.json"
        doc = None
        if f.exists():
            try:
                doc = json.loads(f.read_text())
                other = (doc["user"], doc["device"]) != (self.user, self.device)
            except (OSError, ValueError, KeyError, TypeError):
                raise CryptoError("unreadable") from None
            if other:  # the token is another session's now: the old one's keys go
                for old in self.dir.iterdir():
                    if old.name not in ("owner", "rooms.json", "state.json", "account.json"):
                        old.unlink()
                doc = None
        if doc is not None:
            try:
                raw = template_secrets.decrypt(self._aad(), doc["sealed"])
                if raw is None:
                    raise ValueError
                self.meta = json.loads(raw)
            except (OSError, ValueError, KeyError, TypeError):
                raise CryptoError("unreadable") from None
        else:
            self.meta = {"key": secrets.token_urlsafe(32), "made": False, "signed": None}

            self.save()
        db = self.dir / "keys.db"
        if self.meta["made"] and not db.exists():
            raise CryptoError("unreadable")  # its keys are gone: a new one would be a stranger
        db.touch(mode=0o600)
        store = sqlite(
            self.user, self.device, str(self.dir), database_name=db.name,
            pickle_key=self.meta["key"],
        )  # fmt: skip
        self.olm = nio.crypto.Olm(self.user, self.device, store)

    def save(self) -> None:
        sealed = template_secrets.encrypt(self._aad(), json.dumps(self.meta))
        doc = {"user": self.user, "device": self.device, "sealed": sealed}
        _write(self.dir / "session.json", json.dumps(doc))

    def close(self) -> None:
        self.olm.store.database.close()
        os.close(self.held)

    # -- this session's keys

    def own(self) -> dict[str, str]:
        ids = self.olm.account.identity_keys
        return {f"curve25519:{self.device}": ids["curve25519"],
                f"ed25519:{self.device}": ids["ed25519"]}  # fmt: skip

    def upload_body(self) -> dict | None:
        """What to upload now, or None. Made keys are on disk before they are offered."""
        if self.olm.account.shared and (
            self.olm.uploaded_key_count is None or self.olm.uploaded_key_count >= KEYS_LOW
        ):
            return None
        body = self.olm.share_keys()
        self.olm.save_account()
        return body

    def uploaded(self, answer: dict) -> None:
        from nio import KeysUploadResponse

        got = KeysUploadResponse.from_dict(answer)
        if not isinstance(got, KeysUploadResponse):
            raise CryptoError("bad_event")
        self.olm.handle_response(got)
        if not self.meta["made"]:
            self.meta["made"] = True
            self.save()

    def _seeds(self, names: tuple[str, ...]) -> dict[str, str]:
        """The account's private signing keys. They outlive the session: the next sign-in of the
        same account is vouched for by them too."""
        f, aad = self.dir / "account.json", f"matrix-crypto:{self.iid}:{self.user}"
        try:
            doc = json.loads(f.read_text())
            raw = template_secrets.decrypt(aad, doc["sealed"]) if doc["user"] == self.user else None
            seeds = json.loads(raw) if raw is not None else {}
            if set(seeds) == set(names):
                return seeds
        except (OSError, ValueError, KeyError, TypeError):
            pass  # none yet, or lost: `_start` sees that the account has others and leaves them
        seeds = {n: _b64(secrets.token_bytes(32)) for n in names}
        sealed = template_secrets.encrypt(aad, json.dumps(seeds))
        _write(f, json.dumps({"user": self.user, "sealed": sealed}))
        return seeds

    def identity(self) -> tuple[dict, dict]:
        """``(the account's three public signing keys, this session's keys signed by them)``. The
        private halves are on disk before anything is offered."""
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

        names = ("master", "self_signing", "user_signing")
        seeds = self._seeds(names)
        key = {
            n: Ed25519PrivateKey.from_private_bytes(base64.b64decode(seeds[n] + "=")) for n in names
        }
        pub = {n: _b64(k.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))
               for n, k in key.items()}  # fmt: skip

        def signed(o: dict, by: str) -> dict:
            sig = {f"ed25519:{pub[by]}": _b64(key[by].sign(_canonical(o)))}
            return {**o, "signatures": {self.user: sig}}

        keys = {
            n: {"user_id": self.user, "usage": [n], "keys": {f"ed25519:{pub[n]}": pub[n]}}
            for n in names
        }
        body = {
            "master_key": keys["master"],
            "self_signing_key": signed(keys["self_signing"], "master"),
            "user_signing_key": signed(keys["user_signing"], "master"),
        }
        mine = {"algorithms": self.olm._algorithms, "device_id": self.device,
                "user_id": self.user, "keys": self.own()}  # fmt: skip
        return body, {self.user: {self.device: signed(mine, "self_signing")}}

    # -- receiving

    def take(self, got: dict) -> None:
        """The key messages and counts of one sync answer. A message that isn't for us, or can't
        be read, is passed over: it never stops the others."""
        from nio.events import OlmEvent

        events = (got.get("to_device") or {}).get("events")
        for e in events if isinstance(events, list) else ():
            if not isinstance(e, dict) or e.get("type") != "m.room.encrypted":
                continue  # nobody is sent a key on request, and none is taken in clear text
            try:
                ev = OlmEvent.from_dict(e)
                if isinstance(ev, OlmEvent):
                    self.olm.decrypt_event(ev)
            except Exception as x:  # noqa: BLE001
                log.info("matrix crypto: a key message was not usable (%s)", type(x).__name__)
        counts = got.get("device_one_time_keys_count")
        if isinstance(counts, dict):
            n = counts.get("signed_curve25519", 0)
            self.olm.uploaded_key_count = n if type(n) is int and n >= 0 else 0

    def _session(self, room: str, sid: object):
        for by_sender in self.olm.inbound_group_store[room].values():
            if sid in by_sender:
                return by_sender[sid]
        return None

    def open_event(self, room: str, ev: dict) -> dict:
        from nio.events import MegolmEvent

        content = ev.get("content") if isinstance(ev.get("content"), dict) else {}
        if content.get("algorithm") != ALGORITHM:
            raise CryptoError("bad_event")
        s = self._session(room, content.get("session_id"))
        if s is None:
            raise CryptoError("no_key")
        device = next(
            (d for d in self.olm.device_store.active_user_devices(str(ev.get("sender")))
             if d.curve25519 == s.sender_key and d.ed25519 == s.ed25519),
            None,
        )  # fmt: skip
        if device is None or s.forwarding_chain:
            raise CryptoError("not_theirs")
        # Newer clients leave the sender's key and device out: they prove nothing, the session does.
        full = {**ev, "content": {**content, "sender_key": s.sender_key, "device_id": device.id}}
        parsed = MegolmEvent.from_dict(full)
        if not isinstance(parsed, MegolmEvent):
            raise CryptoError("bad_event")
        try:
            clear = self.olm.decrypt_megolm_event(parsed, room)
        except Exception:  # noqa: BLE001 — a replay or a broken message
            raise CryptoError("bad_event") from None
        src = getattr(clear, "source", None)
        if not isinstance(src, dict) or src.get("room_id", room) != room:
            raise CryptoError("bad_event")
        if not isinstance(src.get("type"), str) or not isinstance(src.get("content"), dict):
            raise CryptoError("bad_event")
        # The envelope's facts are the homeserver's; only type and content come from inside.
        return {**ev, "type": src["type"], "content": src["content"]}

    # -- sending

    def learn(self, step: str, answer: dict) -> None:
        from nio import KeysClaimResponse, KeysQueryResponse

        kind = KeysQueryResponse if step == "query" else KeysClaimResponse
        got = kind.from_dict(answer) if step == "query" else kind.from_dict(answer, "")
        if not isinstance(got, kind):
            raise CryptoError("bad_event")
        self.olm.handle_response(got)

    def missing(self, members: list[str]) -> dict:
        return {
            u: dict.fromkeys(ds, "signed_curve25519")
            for u, ds in self.olm.get_missing_sessions(members).items()
        }

    def _readers(self, members: list[str]) -> set[tuple[str, str]]:
        return {
            (u, d.id)
            for u in members
            for d in self.olm.device_store.active_user_devices(u)
            if d.id != self.device and self.olm.session_store.get(d.curve25519)
        }

    def share(self, room: str, members: list[str]) -> tuple[object, list[dict]] | None:
        """The room's new key for every session of ``members``, as message bodies; None while the
        key in use was given to exactly those."""
        want = self._readers(members)
        if not want:
            raise CryptoError("no_devices")
        s = self.olm.outbound_group_sessions.get(room)
        if s is not None and s.shared and not s.expired and s.users_shared_with == want:
            return None
        self.olm.create_outbound_group_session(room)
        s = self.olm.outbound_group_sessions[room]
        bodies = []
        for who, body in self.olm.share_group_session_parallel(
            room, members, ignore_unverified_devices=True
        ):
            s.users_shared_with |= who
            bodies.append(body)
        return s, bodies

    def seal(self, room: str, kind: str, content: dict) -> dict:
        out = self.olm.group_encrypt(room, {"type": kind, "content": content})
        if "m.relates_to" in content:  # the homeserver needs it to join an edit to its message
            out["m.relates_to"] = content["m.relates_to"]
        return out

    # -- messages whose key hasn't come

    def waiting(self) -> dict[str, list]:
        """``{room: [[first seen, event], …]}``."""
        try:
            got = json.loads((self.dir / "waiting.json").read_text())
            return got if isinstance(got, dict) else {}
        except (OSError, ValueError):
            return {}

    def wait(self, room: str, rows: list) -> None:
        doc = self.waiting()
        if doc.get(room, []) != rows:
            doc[room] = rows
            _write(self.dir / "waiting.json", json.dumps({r: v for r, v in doc.items() if v}))


log = logging.getLogger(__name__)


# ---- for the connector's transport --------------------------------------------------------------


async def machine(iid: str, user: str, device: str, ask: Ask) -> Machine:
    """The connector's session, ready to use. Call it, and use it, under `lock`."""
    if not device:
        raise CryptoError("no_device")
    m = _OPEN.get(iid)
    if m is not None and (m.user, m.device) != (user, device):
        await _run(m.close)
        _OPEN.pop(iid)
        m = None
    if m is None:
        m = await _run(Machine, iid, user, device)
        try:
            await _start(m, ask)
        except BaseException:
            await _run(m.close)
            raise
        _OPEN[iid] = m
    await _top_up(m, ask)
    return m


async def _top_up(m: Machine, ask: Ask) -> None:
    body = await _run(m.upload_body)
    if body is not None:
        await _run(m.uploaded, await ask("upload", body))


async def sign(m: Machine, ask: Ask) -> bool:
    """Whether the account vouches for this session, tried again when it didn't yet."""
    if not m.meta["signed"]:
        await _start(m, ask)
    return bool(m.meta["signed"])


async def _start(m: Machine, ask: Ask) -> None:
    """Compare with what the homeserver has for this session, then upload and sign."""
    got = await ask("query", {"device_keys": {m.user: []}})
    there = ((got.get("device_keys") or {}).get(m.user) or {}).get(m.device)
    keys = there.get("keys") if isinstance(there, dict) else None
    if keys and keys != await _run(m.own):
        raise CryptoError("foreign_keys")
    if m.meta["made"] and not keys:
        raise CryptoError("foreign_keys")  # we uploaded them and they are gone: another session
    if not keys and m.olm.account.shared:
        raise CryptoError("foreign_keys")
    await _top_up(m, ask)
    if m.meta["signed"]:
        return
    theirs = (got.get("master_keys") or {}).get(m.user)
    body, signatures = await _run(m.identity)
    ours = body["master_key"]["keys"]
    if theirs and theirs.get("keys") != ours:
        signed = False  # the account signs its sessions elsewhere: left alone
    else:
        try:
            if not theirs:
                await ask("signing", body)
            answer = await ask("signatures", signatures)
            signed = not answer.get("failures")
        except Exception as e:  # noqa: BLE001 — unsigned still encrypts; settings say so
            log.info("matrix crypto: the session stays unsigned (%s)", type(e).__name__)
            signed = False

    def note() -> None:
        m.meta["signed"] = signed
        m.save()

    await _run(note)


async def absorb(m: Machine, got: dict, ask: Ask) -> None:
    """Every answer of a sync that carried ``since``, BEFORE its ``next_batch`` is stored."""
    await _run(m.take, got)
    await _top_up(m, ask)


async def decrypt(m: Machine, room: str, ev: dict, ask: Ask) -> dict:
    """The event as it was before encryption. ``no_key`` may still come right: its key message can
    arrive later. The sender's devices are asked for once when the key's isn't known yet."""
    try:
        return await _run(m.open_event, room, ev)
    except CryptoError as e:
        if e.code != "not_theirs" or not isinstance(ev.get("sender"), str):
            raise
    await _run(m.learn, "query", await ask("query", {"device_keys": {ev["sender"]: []}}))
    return await _run(m.open_event, room, ev)


async def encrypt(
    m: Machine, room: str, content: dict, members: list[str], ask: Ask, kind: str = "m.room.message"
) -> dict:
    """``content`` for exactly ``members``, read live by the caller. A key that didn't reach the
    homeserver whole is never used."""
    await _run(m.learn, "query", await ask("query", {"device_keys": {u: [] for u in members}}))
    want = await _run(m.missing, members)
    if want:
        await _run(m.learn, "claim", await ask("claim", {"one_time_keys": want}))
    shared = await _run(m.share, room, members)
    if shared is not None:
        s, bodies = shared
        for body in bodies:
            await ask("to_device", body, secrets.token_hex(16))
        await _run(s.mark_as_shared)
    await _run(remember, m.iid, room)
    return await _run(m.seal, room, kind, content)


async def read(m: Machine, room: str, events: list[dict], ask: Ask) -> list[dict]:
    """The room's new events in clear, the ones that waited for their key first. One whose key
    isn't here comes back as `WAITING`, one that can't be read, or waited too long, as
    `UNREADABLE`. Anything that wasn't encrypted is not somebody's words here and is left out.

    What waited stays on disk, and comes back at every read, until `let_go` says it is recorded:
    the sync it came with may be long past, so this is its only copy."""
    now = time.time()
    held = (await _run(m.waiting)).get(room, [])
    ids = {ev.get("event_id") for _, ev in held}
    new = [
        [now, ev]
        for ev in events
        if ev.get("type") == "m.room.encrypted" and ev.get("event_id") not in ids
    ]
    out: list[dict] = []
    late: list = []
    n = size = 0
    for at, ev in [*held, *new]:
        try:
            out.append(await decrypt(m, room, ev, ask))
            continue
        except CryptoError as e:
            kind = UNREADABLE
            if e.code == "no_key" and now - at < WAIT_S:
                n, size = n + 1, size + len(json.dumps(ev))
                if n <= WAIT_MAX and size <= WAIT_BYTES:
                    kind = WAITING
        if kind == WAITING and ev.get("event_id") not in ids:
            late.append([at, ev])
        out.append({**ev, "type": kind, "content": {}})
    await _run(m.wait, room, [*held, *late])
    return out


async def let_go(m: Machine, room: str, ids: set[str]) -> None:
    """These events are recorded: their waiting copies go."""
    held = (await _run(m.waiting)).get(room, [])
    await _run(m.wait, room, [r for r in held if r[1].get("event_id") not in ids])


def open_file(data: bytes, ref: dict) -> bytes:
    """An encrypted attachment, its checksum checked before anything is decrypted."""
    from nio.crypto import decrypt_attachment

    try:
        return decrypt_attachment(data, ref["key"]["k"], ref["hashes"]["sha256"], ref["iv"])
    except Exception:  # noqa: BLE001 — a wrong checksum or a broken reference
        raise CryptoError("bad_event") from None


async def forget(iid: str) -> None:
    """The connector was removed, or its token is another session's: its keys go."""
    async with lock(iid):
        m = _OPEN.pop(iid, None)
        if m is not None:
            await _run(m.close)
        await _run(lambda: shutil.rmtree(root() / iid, ignore_errors=True))
