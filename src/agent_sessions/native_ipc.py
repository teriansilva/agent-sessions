"""Private, transport-free worker wire contract (#1278), protocol 1.

The verified socket/peer and capability handshake precede requests; decoding is not admission.
Worker UUIDs identify never-reused contained services. Connection UUIDs identify the NATIVE
protocol connection, and survive browser/IPC reconnects. Request UUIDs correlate one exchange;
operation UUIDs identify immutable journal claims across exchanges and worker reconnects.

An effect request must be durably claimed before any native write. A receipt describes that
claim and stdin handoff, never agent acceptance or completion. Unknown handoff stays occupied.
Callbacks, containment evidence and original authority must be checked by the worker at effect.
No execution guard can be serialized by this contract. Correlation is never permission.

Handshake bytes are private: pass PrivateFrame.data only to the verified socket, never a log,
repr, event or conversation journal. Responses allow normalized observations, never raw native
frames. These helpers open no socket and grant no executable/runtime capability.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import secrets
import uuid
from dataclasses import dataclass

from . import native_attachments, native_questions
from . import native_protocol as _np
from .native_protocol import TASK_METADATA_LIMITS, ProtocolError, validate_text
from .structured_types import normalize_context

PROTOCOL = 1
ADAPTER_VERSION = 1
MAX_FRAME_BYTES = 1_048_576
MAX_TEXT = 200_000
#: A shared user's agent-only note (#2518): the 4,000-char registered note, 8,000 chars of
#: guardrails and the framing around them, with room to spare.
MAX_PREAMBLE = 16_384
MAX_EVENT_TEXT = 20_000
MAX_EVENTS = 100
MAX_INTEGER = 2**53 - 1
ADAPTERS = frozenset(
    {"codex-app-server", "claude-stream-json", "opencode-acp", "opencode2-acp", "copilot-acp"}
)
ACTIONS = frozenset(
    {
        "submit",
        "decide",
        "interrupt",
        "send_now",
        "withdraw",
        "snapshot",
        "events",
        "stop",
        "probe",
    }
)
#: Why a message was settled ``not_sent`` before it was handed to the agent (#1538). A closed set:
#: the operator reads fixed text derived from the code, never exception text. A journal record
#: without one (written before #1538, or a control's own refusal) reads back as ``unexpected``.
REASON_CODES = frozenset(
    {
        "agent_removed",
        "agent_changed",
        "source_store_changed",
        "generation_closed",
        "question_replaced",
        "worker_ended",
        # #1733: its worker stopped because BattleLab could not write the session's record.
        "journal_unwritable",
        # #1897: the caller's authority (a mission's hold, its policy) was withdrawn first.
        "authority_withdrawn",
        "unexpected",
    }
)
#: Why Send now was refused (#1644), closed: `would_stop_background` — only a Stop, which also ends
#: the agent's background tasks, could cut the turn now; `inventory_changed` — what the operator
#: confirmed for Stop all and send (worker, turn, queued head or tasks) is no longer what runs.
SEND_NOW_REFUSALS = frozenset({"would_stop_background", "inventory_changed"})
#: A refusal before any claim because the session's record could not be written (#1733): nothing
#: was claimed or sent, so the pane keeps the draft and offers a NEW send, never a Retry.
JOURNAL_UNWRITABLE = "journal_unwritable"
#: A send refused because this connection's result ledger is full and something still runs, so it
#: cannot retire yet (#1725). Nothing was claimed; the pane says what holds it.
CONVERSATION_FULL = "conversation_full"
#: The revision a send named has moved (#1420): the conversation may have changed under it. A closed
#: reason so the pane can tell it from any other refusal, never by reading the words.
REVISION_MOVED = "revision_changed"
#: A guarded send refused because the caller's authority (a mission's hold on the session, the
#: mission policy) was withdrawn before the worker claimed it (#1897). Nothing was claimed or sent.
AUTHORITY_WITHDRAWN = "authority_withdrawn"
#: A guarded send refused by the app because the session's live worker is from a release that
#: cannot check a caller's authority (#1897). Nothing was sent; Stop and resume starts a new one.
AUTHORITY_UNSUPPORTED = "authority_unsupported"
#: What a refusal's action is (#1725), machine-readable beside its reason, for the pane to offer as
#: a button. Each only ever goes through a route that already exists, with all of its checks:
#: `retry` the same operation id; `stop_resume` the confirmed Stop, then the same id;
#: `resume_with_attachments` the same, for a worker older than a document it was sent.
REMEDIES = frozenset({"stop_resume", "retry", "resume_with_attachments"})


def tasks_digest(task_ids) -> str:
    """The identity of a set of background tasks, as confirmed and as rechecked (#1644)."""
    import hashlib

    return hashlib.sha256("\n".join(sorted(set(task_ids))).encode()).hexdigest()


#: How a worker generation's process floor read (#1724): every agent process listed, the group
#: unreadable (never proof of idle), or no unit of its own (a substituted service manager only).
SCAN_STATES = frozenset({"ok", "unknown", "uncontained"})
#: Why a generation that settled its own background inventory ended (#1724). The reader adds
#: `worker_ended` and `oom` for a generation that could not settle.
#: `rollover` (#1725): its result ledger was full and nothing ran any more, so it retired between
#: turns; the next Send resumes the history, as after an idle exit.
SETTLED_REASONS = frozenset({"stop", "idle", "protocol", "rollover"})
MAX_INVENTORY_TASKS = 128
#: Processes an inventory lists; ``more`` counts the rest, and the digest covers all of them.
MAX_INVENTORY_PROCESSES = 32


def stop_digest(worker_id: str, engine_ids, identities, scan: str, *, overflow=False) -> str:
    """The identity of the background work a Stop ends (#1724), as confirmed and as rechecked:
    the worker generation, the engine's task ids and the process floor's (pid, start time)
    identities. An unreadable scan has NO process list: its digest says so (``scan: unknown``),
    which only a confirmation of that state matches. An uncontained worker (no unit of its own,
    a test harness) has nothing observable, the same as an empty readable scan. ``overflow``
    (#1725): the engine reports more tasks than are tracked, so the set is not enumerated."""
    if scan == "unknown":
        processes = None
    else:
        processes = sorted({(int(pid), int(start)) for pid, start in identities})
    body = json.dumps(
        {
            "w": worker_id,
            "e": sorted(set(engine_ids)),
            "p": processes,
            "s": "unknown" if scan == "unknown" else "ok",
            **({"o": True} if overflow else {}),
        },
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(body.encode()).hexdigest()


EFFECT_ACTIONS = frozenset({"submit", "decide", "interrupt", "send_now", "withdraw", "stop"})
_ENGINE = re.compile(r"[a-z][a-z0-9-]{1,23}\Z", re.ASCII)
_NATIVE = re.compile(r"[A-Za-z0-9_.:-]{1,258}\Z", re.ASCII)
_DIGEST = re.compile(r"[0-9a-f]{64}\Z", re.ASCII)
#: The same shape as `structured_types.ExecutionGuard.binding`: opaque, bounded, server-made.
_AUTHORITY_BINDING = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\Z", re.ASCII)
#: A guarded submit's per-attempt tokens (#1897): checked by the worker, never part of identity.
_AUTHORITY_TOKENS = frozenset({"authority_session", "authority_policy"})
#: Effects a caller's authority may guard (#1897; #1960 Phase 2 adds HQ's interrupt): the worker
#: claims them only while the tokens are current, under the authority lock.
GUARDED_ACTIONS = frozenset({"submit", "interrupt"})
_HEADER = frozenset(
    {"protocol", "type", "session_key", "worker_id", "connection_id", "adapter", "adapter_version"}
)


class IPCError(ValueError):
    """Safe refusal: messages never include untrusted frame or capability values."""


def _object(value, required, optional=()):
    if (
        type(value) is not dict
        or not set(required) <= value.keys()
        or value.keys() - (set(required) | set(optional))
    ):
        raise IPCError("invalid private IPC fields")
    return value


def _uuid(value):
    try:
        if type(value) is not str or str(uuid.UUID(value)) != value:
            raise ValueError
    except ValueError:
        raise IPCError("invalid private IPC UUID") from None
    return value


def _integer(value, *, minimum=0, maximum=MAX_INTEGER):
    if type(value) is not int or not minimum <= value <= maximum:
        raise IPCError("invalid private IPC integer")
    return value


def _text(value, limit=MAX_EVENT_TEXT):
    if type(value) is not str or len(value) > limit:
        raise IPCError("invalid private IPC text")
    try:
        value.encode("utf-8", "strict")
    except UnicodeError:
        raise IPCError("invalid private IPC text") from None
    return value


def _native(value, limit=256):
    if type(value) is not str or len(value) > limit or not _NATIVE.fullmatch(value):
        raise IPCError("invalid private IPC native identity")
    return value


def _digest(value):
    if type(value) is not str or not _DIGEST.fullmatch(value):
        raise IPCError("invalid private IPC digest")
    return value


def _choice(value, choices):
    if type(value) is not str or value not in choices:
        raise IPCError("unsupported private IPC value")
    return value


def _boolean(value):
    if type(value) is not bool:
        raise IPCError("invalid private IPC boolean")
    return value


def _session_key(value):
    if type(value) is not str:
        raise IPCError("invalid private IPC session key")
    engine, sep, native = value.partition(":")
    if not sep or not _ENGINE.fullmatch(engine):
        raise IPCError("invalid private IPC session key")
    _uuid(native)
    return value  # Shape only; the admitted registry/ownership record decides membership.


def validate_session_key(value) -> str:
    """Validate qualified API UUID shape without consulting or granting roster membership."""
    return _session_key(value)


@dataclass(frozen=True)
class Binding:
    session_key: str
    worker_id: str
    connection_id: str
    adapter: str
    adapter_version: int = ADAPTER_VERSION

    def __post_init__(self):
        _session_key(self.session_key)
        _uuid(self.worker_id)
        _uuid(self.connection_id)
        _choice(self.adapter, ADAPTERS)
        _integer(self.adapter_version, minimum=ADAPTER_VERSION, maximum=ADAPTER_VERSION)

    def envelope(self, kind):
        return {
            "protocol": PROTOCOL,
            "type": kind,
            "session_key": self.session_key,
            "worker_id": self.worker_id,
            "connection_id": self.connection_id,
            "adapter": self.adapter,
            "adapter_version": self.adapter_version,
        }


@dataclass(frozen=True, repr=False, eq=False)
class Capability:
    _value: str

    def __post_init__(self):
        _digest(self._value)

    @classmethod
    def create(cls):
        return cls(secrets.token_hex(32))

    def matches(self, value):
        return type(value) is str and hmac.compare_digest(self._value, _digest(value))

    def __repr__(self):
        return "<private worker capability>"


@dataclass(frozen=True, repr=False)
class PrivateFrame:
    data: bytes

    def __repr__(self):
        return "<private worker handshake>"


def _binding(value, kind, expected=None):
    _integer(value.get("protocol"), minimum=PROTOCOL, maximum=PROTOCOL)
    _choice(value.get("type"), {kind})
    actual = Binding(
        *(
            value.get(k)
            for k in ("session_key", "worker_id", "connection_id", "adapter", "adapter_version")
        )
    )
    if expected is not None and actual != expected:
        raise IPCError("private IPC generation or adapter mismatch")
    return actual


def _encode(value):
    try:
        line = (
            json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n"
        ).encode()
    except (TypeError, ValueError, UnicodeError, RecursionError):
        raise IPCError("invalid private IPC frame") from None
    if len(line) > MAX_FRAME_BYTES:
        raise IPCError("private IPC frame exceeds its bound")
    return line


def _decode(line):
    if type(line) is not bytes or len(line) > MAX_FRAME_BYTES or not line.endswith(b"\n"):
        raise IPCError("incomplete or oversized private IPC frame")
    if b"\n" in line[:-1] or b"\r" in line:
        raise IPCError("private IPC requires exactly one JSONL record")

    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise IPCError("duplicate private IPC field")
            result[key] = value
        return result

    def invalid_constant(_value):
        raise IPCError("invalid private IPC number")

    try:
        value = json.loads(
            line.decode("utf-8", "strict"), object_pairs_hook=pairs, parse_constant=invalid_constant
        )
    except (ValueError, UnicodeError, RecursionError):
        raise IPCError("invalid private IPC frame") from None
    if type(value) is not dict:
        raise IPCError("private IPC requires an object")
    return value


def encode_handshake(binding: Binding, capability: Capability) -> PrivateFrame:
    if not isinstance(capability, Capability):
        raise IPCError("private worker capability required")
    return PrivateFrame(_encode({**binding.envelope("hello"), "capability": capability._value}))


def decode_handshake(line: bytes, *, expected: Binding, capability: Capability) -> Binding:
    value = _decode(line)
    _object(value, _HEADER | {"capability"})
    actual = _binding(value, "hello", expected)
    if not isinstance(capability, Capability) or not capability.matches(value["capability"]):
        raise IPCError("private worker authentication refused")
    return actual  # Never return or retain the presented capability in an observation.


def encode_welcome(binding: Binding) -> bytes:
    """The worker's reply to an authenticated hello: its generation, never the capability."""
    return _encode(binding.envelope("welcome"))


def decode_welcome(line: bytes, *, expected: Binding) -> Binding:
    value = _decode(line)
    _object(value, _HEADER)
    return _binding(value, "welcome", expected)


def _params(action, value, *, immutable=False):
    keys = {
        "submit": {"operation_id", "expected_revision", "text", "context"},
        "decide": {
            "operation_id",
            "expected_revision",
            "turn_id",
            "request_id",
            "item_id",
            "payload_digest",
            "decision",
            "approval_worker_id",
            "approval_connection_id",
            "actor",
        },
        "interrupt": {"operation_id", "expected_revision", "turn_id"},
        "send_now": {"operation_id", "expected_revision", "turn_id", "queued_turn_id", "mode"},
        # Remove one still-queued message before it is sent (#1447).
        "withdraw": {"operation_id", "expected_revision", "queued_turn_id"},
        "stop": {"operation_id", "expected_revision", "target_worker_id"},
        "probe": {"target_worker_id"},
        "events": {"after", "limit"},
        "snapshot": set(),
    }
    # Stored records written before #1278's actor binding have no `actor`; they must stay
    # readable (an unreadable journal strands the session). New requests always require it.
    required = (
        keys[action] - {"operation_id", "expected_revision", "actor"} if immutable else keys[action]
    )
    # Pictures are optional on a submit, and a text-only turn's identity has no such key, so a
    # turn journaled before #1332 Phase 3 still reads (and replays) exactly as it was written.
    # `grant` (#1339) is present only on an `always` decision: the id of one proposed standing
    # grant the request itself proposed. Older records never carry it.
    # `reply_to` (#1463): the async question an answer is bound to, part of its identity, so the
    # journal admits it only while that question is still open. Older records never carry it.
    # `answers` (#1463) only on an `answer` decision: an agent question's chosen options or the
    # operator's own words. Older records never carry it.
    optional = (
        (keys[action] & {"actor"} if immutable else set())
        # `preamble` (#2518): a shared user's agent-only note, part of the turn's identity. Older
        # records never carry it.
        | ({"attachments", "reply_to", "preamble"} if action == "submit" else set())
        # A guarded turn (#1897), or a guarded interrupt (#1960 Phase 2: HQ's stop): its caller's
        # opaque binding is part of its identity; the tokens the worker re-checks at its claim are
        # per attempt, never stored with the identity.
        | ({"authority"} if action in GUARDED_ACTIONS else set())
        | (_AUTHORITY_TOKENS if action in GUARDED_ACTIONS and not immutable else set())
        | ({"grant", "answers"} if action == "decide" else set())
        # Stop all and send (#1644): what the operator confirmed, part of the request's identity.
        | ({"confirm_worker_id", "confirm_tasks"} if action == "send_now" else set())
        # An operator Stop (#1724): the background work it was confirmed for (`stop_digest`).
        # Or `confirm_everything` (#1724): Stop everything of this generation, disclosed as such.
        | ({"confirm_digest", "confirm_everything"} if action == "stop" else set())
        # The close of a finished automation session (#2479): stop only if nothing but processes
        # is left. Decided by the worker and never stored, so a stop's identity is unchanged.
        | ({"only_finished"} if action == "stop" and not immutable else set())
        # The idle stop of an account/model switch (#2588): `only_finished`, and also refused while
        # any process the agent started is left. Never stored, like `only_finished`.
        | ({"only_idle"} if action == "stop" and not immutable else set())
    )
    _object(value, required, optional)
    if action == "send_now" and (value.get("mode") == "stop_all") != (
        "confirm_worker_id" in value and "confirm_tasks" in value
    ):
        raise IPCError("a confirmation goes with Stop all and send, and only with it")
    if action in GUARDED_ACTIONS and not immutable:
        tokens = len(_AUTHORITY_TOKENS & set(value))
        if tokens not in (0, 2) or ("authority" in value) != (tokens == 2):
            raise IPCError("a guarded turn carries its binding with both authority tokens")
    if action == "stop" and "confirm_digest" in value and "confirm_everything" in value:
        raise IPCError("a Stop confirms an exact inventory or everything, not both")
    if action == "stop" and "only_finished" in value:
        if value["only_finished"] is not True or {"confirm_digest", "confirm_everything"} & set(
            value
        ):
            raise IPCError("a stop of a finished session confirms nothing else")
    if action == "stop" and "only_idle" in value and value.get("only_finished") is not True:
        raise IPCError("an idle stop is a stop of a finished session")
    if action == "stop" and value.get("confirm_everything", True) is not True:
        raise IPCError("Stop everything is confirmed only explicitly")
    if action == "decide" and (value.get("decision") == "always") != ("grant" in value):
        raise IPCError("a standing grant goes with an always decision, and only with one")
    if action == "decide" and (value.get("decision") == "answer") != ("answers" in value):
        raise IPCError("answers go with an answer decision, and only with one")
    out = {}
    for key, item in value.items():
        if key.endswith("worker_id") or key in {
            "operation_id",
            "turn_id",
            "queued_turn_id",
            "approval_connection_id",
            "authority_session",
            "authority_policy",
        }:
            out[key] = _uuid(item)
        elif key in {"expected_revision", "after"}:
            out[key] = _integer(item)
        elif key == "limit":
            out[key] = _integer(item, minimum=1, maximum=MAX_EVENTS)
        elif key == "text":
            # Checked below, once it is known whether pictures carry the turn.
            out[key] = _text(item, MAX_TEXT)
        elif key == "preamble":
            # A shared user's agent-only note (#2518): the registered note plus the share's
            # bounded guardrails. Never empty: a turn without one simply has no such key.
            out[key] = _text(item, MAX_PREAMBLE)
            if not out[key].strip():
                raise IPCError("invalid private IPC preamble")
        elif key == "attachments":
            try:
                out[key] = native_attachments.normalize(item)
            except native_attachments.AttachmentError:
                raise IPCError("invalid private IPC attachments") from None
            if not out[key]:
                raise IPCError("invalid private IPC attachments")
        elif key == "context":
            try:
                out[key] = normalize_context(item)
            except ValueError:
                raise IPCError("invalid private IPC correlation") from None
        elif key in {"confirm_everything", "only_finished", "only_idle"}:
            if item is not True:
                raise IPCError(f"{key} is confirmed only explicitly")
            out[key] = True
        elif key in {"payload_digest", "confirm_tasks", "confirm_digest"}:
            out[key] = _digest(item)
        elif key == "decision":
            out[key] = _choice(item, {"approve", "reject", "cancel", "always", "answer"})
        elif key == "mode":
            out[key] = _choice(item, {"steer", "interrupt", "stop_all"})
        elif key == "answers":
            try:
                out[key] = native_questions.answer_shape(item)
            except native_questions.QuestionError:
                raise IPCError("invalid private IPC answers") from None
        elif key == "grant":
            from .native_grants import valid_grant_id

            if not valid_grant_id(item):
                raise IPCError("invalid private IPC grant id")
            out[key] = item
        elif key == "authority":
            if not isinstance(item, str) or not _AUTHORITY_BINDING.fullmatch(item):
                raise IPCError("invalid private IPC authority binding")
            out[key] = item
        elif key == "actor":
            # The authenticated operator, bound into the decision's durable identity (#1278).
            out[key] = _text(item, 128)
            if not out[key]:
                raise IPCError("a decision needs its operator")
        else:
            out[key] = _native(item, 258 if key == "request_id" else 256)
    if "text" in out:
        try:
            out["text"] = validate_text(out["text"], allow_empty="attachments" in out)
        except ProtocolError:
            raise IPCError("invalid private IPC submit text") from None
    return out


def validate_request(value, *, expected: Binding | None = None):
    _object(value, _HEADER | {"request_id", "action", "params"})
    binding = _binding(value, "request", expected)
    action = _choice(value["action"], ACTIONS)
    out = {
        **binding.envelope("request"),
        "request_id": _uuid(value["request_id"]),
        "action": action,
        "params": _params(action, value["params"]),
    }
    _encode(out)
    return out


def encode_request(binding: Binding, request_id: str, action: str, params: dict) -> bytes:
    return _encode(
        validate_request(
            {
                **binding.envelope("request"),
                "request_id": request_id,
                "action": action,
                "params": params,
            }
        )
    )


def decode_request(line: bytes, *, expected: Binding) -> dict:
    return validate_request(_decode(line), expected=expected)


def immutable_request(request: dict) -> dict:
    """Journal binding; replay precedes revision checks and survives web/native reconnects.

    Transport request UUID and current connection do not change a submission's identity. Exact
    decisions preserve the ORIGINAL approval's worker/connection, request/item and payload hash.
    Stop preserves its exact contained-service target. This value contains no capability.
    """
    value = validate_request(request)
    if value["action"] not in EFFECT_ACTIONS:
        raise IPCError("read-only requests have no durable effect identity")
    return {
        "action": value["action"],
        "params": {
            key: item
            for key, item in value["params"].items()
            if key
            not in {
                "operation_id",
                "expected_revision",
                "only_finished",
                "only_idle",
                *_AUTHORITY_TOKENS,
            }
        },
    }


def normalize_immutable_request(value: dict) -> dict:
    """Validate stored operation identity without inventing transport or execution authority."""
    _object(value, {"action", "params"})
    action = _choice(value["action"], EFFECT_ACTIONS)
    out = {"action": action, "params": _params(action, value["params"], immutable=True)}
    _encode(out)
    return out


def request_digest(request: dict) -> str:
    body = json.dumps(
        immutable_request(request), ensure_ascii=False, sort_keys=True, separators=(",", ":")
    )
    return hashlib.sha256(body.encode()).hexdigest()


_COMMON = {"operation_id", "native_turn_id"}
_RPC = {"request_id", "action"}
_EVENT_FIELDS = {
    "initialized": ({"request_id"}, {"action"}),
    # `effort_configured` (#1511): the reasoning level the client reports it runs at. Optional, so
    # a journal written before it, and a worker of an older release, read unchanged.
    "session": (
        {"native_id", "model_configured", "model_effective"},
        _RPC | {"turns", "omitted_turns", "effort_configured"},
    ),
    "turn_started": (_COMMON, _RPC),
    "input_accepted": (_COMMON, _RPC),
    "delivery_failed": (_COMMON | {"message", "control_id"}, set()),
    # #1438: output of a turn the agent runs for itself names its `agent_turn` (the minted
    # `background_turn`) INSTEAD of an operation: the journal binds every `operation_id` to an
    # operator submit, and an own turn is none. Exactly one of the two is present.
    # `questions` (#1463): an async question's options, as display text. Optional, so a journal
    # written before it reads unchanged.
    "text": ({"text", "partial", "truncated"}, _COMMON | {"item_id", "agent_turn", "questions"}),
    # `call` / `mcp_server` / `skill` (#1726): the event that STARTS a call, the MCP server it
    # went to (`""`: an MCP call no server could be attributed to) and a skill it reported using.
    # Optional, so a journal written before them reads unchanged.
    "tool": (
        {"item_id"},
        _COMMON
        | {"agent_turn", "tool", "state", "summary", "output", "completed"}
        | {"call", "mcp_server", "skill", "tool_name"},
    ),
    "approval": (
        _COMMON
        | {
            "request_id",
            "item_id",
            "tool",
            "summary",
            "choices",
            "payload_digest",
            "worker_id",
            "connection_id",
        },
        # Whether `summary` presents EVERYTHING the request authorizes; approve needs it.
        # `background_task` (#1725): the request is a background task's, never an operator
        # turn's: `operation_id` and `native_turn_id` are then null. Bound into the digest.
        {"complete", "background_task"},
    ),
    "approval_cancelled": ({"request_id"}, set()),
    # #1643: the worker's memory pressure changed level. Byte counts, a closed level, scope and
    # throttle evidence only; the snapshot reads the same state from the lifecycle sidecar.
    "memory_pressure": ({"level"}, {"working_set", "max", "scope", "throttled"}),
    # #1732: the kernel OOM-killed a process in the worker's unit. The CUMULATIVE count since the
    # worker started, pinned to its invocation; never a process name, argv or env. A turn's id
    # only when that same turn was in flight at both counter reads (else a session-level notice).
    "memory_oom_kill": ({"count", "invocation_id"}, {"operation_id", "agent_turn"}),
    "model": (_COMMON | {"model_effective"}, set()),
    # `remedy` (`native_protocol.TURN_REMEDIES`): what the operator can do about a failed turn,
    # when its client said so in a structured field. Optional: absent, no remedy is known, and a
    # journal written before it reads unchanged.
    "turn_completed": (
        _COMMON | {"state", "error"},
        _RPC | {"text", "background_active", "native_state", "remedy"},
    ),
    # `background_turn` (#1427): the Send now target of a turn the agent runs for itself; null
    # once it has ended.
    "background": (
        {"state"},
        {"native_turn_id", "task_id", "active", "native_state", "background_turn", "task_state"}
        | TASK_METADATA_LIMITS.keys(),
    ),
    # #1726: the agent's plan (a checklist and/or a proposed document) and the tools its client
    # reports (MCP servers with a status, skills, commands). Names and display text only, bounded
    # per `native_protocol.PLAN_*` / `ENV_*`; never part of a turn.
    # `stale` (review on #1811): the client's list can no longer be reconciled — a marker alone.
    "plan": (set(), {"entries", "explanation", "document", "stale"}),
    "environment": (set(), {"mcp", "skills", "commands", "skill_use"}),
    # #1927: the Claude CLI's pending ScheduleWakeup — when it is due (epoch seconds) and the
    # agent's own reason, bounded; `cleared` when it fired or was cancelled. Display only.
    "wakeup": ({"state"}, {"at", "reason"}),
    "response": (_RPC, set()),
    # #1724: the generation's active background work whenever it changes — engine task ids and
    # the process floor's agent processes (pid, start ticks, `comm`; never argv or environment).
    # `engine_more` (#1724): engine tasks past the listed 128 (absent: none).
    # `overflow` (#1725): the engine reports more tasks than are tracked (absent: no such thing).
    "background_inventory": (
        {"engine", "processes", "more", "scan", "digest"},
        {"engine_more", "overflow"},
    ),
    # #1724: an orderly end (Stop, idle, protocol end) settles what was still active with it.
    "background_settled": (
        {"reason", "engine", "processes", "more", "scan"},
        {"idle_for", "engine_more", "overflow"},
    ),
    # #1724: an exact Stop whose frozen set was not what the operator confirmed (or never
    # stabilised) was not applied: everything resumed, its claim settled `not_sent`.
    "stop_aborted": ({"stop_operation", "reason"}, {"unresumed"}),
    # #1724: the paused ledger of an exact Stop's freeze (journaled with its claim), and an idle
    # tick's later resume of what an abort could not confirm resumed.
    "stop_paused": ({"stop_operation", "processes", "more"}, set()),
    "stop_resumed": ({"stop_operation", "unresumed"}, set()),
    "error": ({"message"}, _COMMON | _RPC | {"native_will_retry"}),
    "disconnected": ({"state", "native_id", "native_turn_id", "operation_id"}, set()),
}


def _memory_pressure(data: dict) -> dict:
    out = {"level": _choice(data["level"], {"normal", "high", "critical", "unavailable"})}
    for key in ("working_set", "max"):
        if key in data:
            out[key] = None if data[key] is None else _integer(data[key])
    for key, allowed in (("scope", {"session", "shared"}), ("throttled", {"session", "shared"})):
        if key in data:
            out[key] = None if data[key] is None else _choice(data[key], allowed)
    return out


def _inventory(kind: str, data: dict) -> dict:
    engine = data["engine"]
    if type(engine) is not list or len(engine) > MAX_INVENTORY_TASKS:
        raise IPCError("invalid private IPC background inventory")
    processes = data["processes"]
    if type(processes) is not list or len(processes) > MAX_INVENTORY_PROCESSES:
        raise IPCError("invalid private IPC background inventory")
    out = {
        "engine": [_native(task) for task in engine],
        "processes": [],
        "more": _integer(data["more"]),
        "scan": _choice(data["scan"], SCAN_STATES),
    }
    if "engine_more" in data:
        out["engine_more"] = _integer(data["engine_more"])
    if "overflow" in data:
        if data["overflow"] is not True:
            raise IPCError("overflow is only ever true")
        out["overflow"] = True
    if len(set(out["engine"])) != len(out["engine"]):
        raise IPCError("duplicate private IPC background task")
    for process in processes:
        # `started_during_stop` (#1724): a settlement's process that was not in the confirmed
        # inventory, found by the final scan just before the stop. Settlements only.
        flagged = kind == "background_settled" and "started_during_stop" in process
        _object(
            process,
            {"pid", "start", "comm", "started_at"},
            {"started_during_stop"} if kind == "background_settled" else (),
        )
        entry = {
            "pid": _integer(process["pid"], minimum=1),
            "start": _integer(process["start"]),
            "comm": _text(process["comm"], 16),
            "started_at": None
            if process["started_at"] is None
            else _integer(process["started_at"]),
        }
        if flagged:
            if process["started_during_stop"] is not True:
                raise IPCError("started_during_stop is only ever true")
            entry["started_during_stop"] = True
        out["processes"].append(entry)
    if out["scan"] == "unknown" and (out["processes"] or out["more"]):
        raise IPCError("an unreadable scan lists no processes")
    if kind == "background_inventory":
        out["digest"] = _digest(data["digest"])
    else:
        out["reason"] = _choice(data["reason"], SETTLED_REASONS)
        if "idle_for" in data:
            if out["reason"] != "idle":
                raise IPCError("only an idle exit says how long it was idle")
            out["idle_for"] = _integer(data["idle_for"])
    return out


MAX_OOM_KILLS = 1_000_000
_INVOCATION = re.compile(r"[0-9a-f]{32}")


def _memory_oom_kill(data: dict) -> dict:
    if "operation_id" in data and "agent_turn" in data:
        raise IPCError("an OOM notice names at most one turn")
    if (
        not isinstance(data["invocation_id"], str)
        or _INVOCATION.fullmatch(data["invocation_id"]) is None
    ):
        raise IPCError("invalid private IPC invocation id")
    out = {
        "count": _integer(data["count"], minimum=1, maximum=MAX_OOM_KILLS),
        "invocation_id": data["invocation_id"],
    }
    for key in ("operation_id", "agent_turn"):
        if key in data:
            out[key] = _uuid(data[key])
    return out


_BACKGROUND_ORIGINS = frozenset({"task", "agent_turn"})


def _background_origin(value) -> dict:
    """What a background-origin request was presented for (#1725): its own turn id (never an
    operator's), the generation, the task and the agent that asked, the task's epoch."""
    _object(value, {"kind", "id", "task_id", "agent_id", "generation", "epoch"}, {"description"})
    out = {
        "kind": _choice(value["kind"], _BACKGROUND_ORIGINS),
        "id": _uuid(value["id"]),
        "task_id": _native(value["task_id"]),
        "agent_id": _native(value["agent_id"]),
        "generation": _uuid(value["generation"]),
        "epoch": _integer(value["epoch"]),
    }
    if "description" in value:
        out["description"] = _text(value["description"], TASK_METADATA_LIMITS["description"])
    return out


def _name(value, limit=_np.ENV_NAME):
    if not _text(value, limit).strip():
        raise IPCError("invalid private IPC name")
    return value


def _rows(value, limit, fields):
    if type(value) is not list or len(value) > limit:
        raise IPCError("private IPC list exceeds its bound")
    out, names = [], set()
    for row in value:
        _object(row, fields)
        if "name" in fields:
            if row["name"] in names:
                raise IPCError("duplicate private IPC name")
            names.add(row["name"])
        out.append(row)
    return out


def _plan(data: dict) -> dict:
    if "stale" in data:
        if data != {"stale": True}:
            raise IPCError("a stale plan marker carries nothing else")
        return {"stale": True}
    if "entries" not in data and "document" not in data:
        raise IPCError("a plan carries entries or a document")
    if "explanation" in data and "entries" not in data:
        raise IPCError("a plan explanation belongs to its entries")
    out = {}
    if "entries" in data:
        rows = _rows(data["entries"], _np.PLAN_ENTRIES, {"text", "status"})
        out["entries"] = [
            {
                "text": _name(r["text"], _np.PLAN_TEXT),
                "status": _choice(r["status"], _np.PLAN_STATES),
            }
            for r in rows
        ]
    if "explanation" in data:
        out["explanation"] = _text(data["explanation"], _np.PLAN_EXPLANATION)
    if "document" in data:
        out["document"] = _text(data["document"], _np.PLAN_DOCUMENT)
    return out


def _environment(data: dict) -> dict:
    if not {"mcp", "skills", "commands"} & data.keys():
        raise IPCError("an environment report names something")
    out = {}
    if "mcp" in data:
        out["mcp"] = [
            {"name": _name(r["name"]), "status": _choice(r["status"], _np.MCP_STATES)}
            for r in _rows(data["mcp"], _np.ENV_MCP, {"name", "status"})
        ]
    for key, limit in (("skills", _np.ENV_SKILLS), ("commands", _np.ENV_COMMANDS)):
        if key in data:
            out[key] = [{"name": _name(r["name"])} for r in _rows(data[key], limit, {"name"})]
    if "skill_use" in data:
        out["skill_use"] = _boolean(data["skill_use"])
    return out


def _event(value):
    _object(value, {"cursor", "kind", "data"})
    kind = _choice(value["kind"], _EVENT_FIELDS)
    required, optional = _EVENT_FIELDS[kind]
    data = _object(value["data"], required, optional)
    if kind in {"memory_pressure", "memory_oom_kill", "plan", "environment"}:
        out = {
            "memory_pressure": _memory_pressure,
            "memory_oom_kill": _memory_oom_kill,
            "plan": _plan,
            "environment": _environment,
        }[kind](data)
        return {"cursor": _integer(value["cursor"], minimum=1), "kind": kind, "data": out}
    if kind == "wakeup":
        out = {"state": _choice(data["state"], {"scheduled", "cleared"})}
        if (out["state"] == "scheduled") != ("at" in data):
            raise IPCError("a scheduled wakeup, and only one, says when it is due")
        if "reason" in data and out["state"] != "scheduled":
            raise IPCError("only a scheduled wakeup has a reason")
        if "at" in data:
            out["at"] = _integer(data["at"], minimum=1)
        if "reason" in data:
            out["reason"] = _text(data["reason"], _np.WAKE_REASON)
        return {"cursor": _integer(value["cursor"], minimum=1), "kind": kind, "data": out}
    if kind in {"background_inventory", "background_settled"}:
        out = _inventory(kind, data)
        return {"cursor": _integer(value["cursor"], minimum=1), "kind": kind, "data": out}
    if kind in {"stop_aborted", "stop_paused", "stop_resumed"}:
        out = {"stop_operation": _uuid(data["stop_operation"])}
        if kind == "stop_aborted":
            out["reason"] = _choice(data["reason"], {"changed", "unstable", "journal"})
        if "unresumed" in data:
            out["unresumed"] = _integer(data["unresumed"])
        if kind == "stop_paused":
            paused = _inventory(
                "background_inventory",
                {
                    "engine": [],
                    "processes": data["processes"],
                    "more": data["more"],
                    "scan": "ok",
                    "digest": "0" * 64,
                },
            )
            out["processes"], out["more"] = paused["processes"], paused["more"]
        return {"cursor": _integer(value["cursor"], minimum=1), "kind": kind, "data": out}
    out = {}
    for key, item in data.items():
        if item is None and key in {
            "operation_id",
            "native_id",
            "native_turn_id",
            "model_configured",
            "model_effective",
            "effort_configured",
            "native_state",
            "background_turn",
        }:
            out[key] = None
        elif key in {
            "operation_id",
            "worker_id",
            "connection_id",
            "control_id",
            "background_turn",
            "agent_turn",
        }:
            out[key] = _uuid(item)
        elif key in {"native_id", "native_turn_id", "item_id", "request_id", "task_id", "tool"}:
            out[key] = _native(item, 258 if key == "request_id" else 256)
        elif key in {
            "partial",
            "truncated",
            "completed",
            "background_active",
            "active",
            "native_will_retry",
            "complete",
            "call",
        }:
            out[key] = _boolean(item)
        elif kind == "tool" and key == "mcp_server":
            out[key] = _text(item, _np.ENV_NAME)  # "" = an MCP call with no attributable server
        elif kind == "tool" and key in {"skill", "tool_name"}:
            out[key] = _name(item)
        elif key in {"payload_digest", "confirm_tasks"}:
            out[key] = _digest(item)
        elif kind == "background" and key in TASK_METADATA_LIMITS:
            out[key] = _text(item, TASK_METADATA_LIMITS[key])
        elif key == "omitted_turns":
            out[key] = _integer(item)
        elif key == "choices":
            if type(item) is not list or not 1 <= len(item) <= 3:
                raise IPCError("invalid private IPC approval choices")
            # `answer` (#1463): an agent question, which is never approved.
            out[key] = [
                _choice(choice, {"approve", "reject", "cancel", "answer"}) for choice in item
            ]
            if "answer" in out[key] and "approve" in out[key]:
                raise IPCError("a question is answered, never approved")
            if len(set(out[key])) != len(out[key]):
                raise IPCError("duplicate private IPC approval choices")
        elif key == "background_task":
            out[key] = _background_origin(item)
        elif kind == "turn_completed" and key == "remedy":
            out[key] = _choice(item, _np.TURN_REMEDIES)
        elif key == "questions":
            try:
                out[key] = native_questions.validate_async(item)
            except native_questions.QuestionError:
                raise IPCError("invalid private IPC questions") from None
        elif key == "turns":
            if type(item) is not list or len(item) > 50:
                raise IPCError("private IPC observed turns exceed their bound")
            out[key] = []
            for turn in item:
                _object(turn, {"native_turn_id", "state"})
                out[key].append(
                    {
                        "native_turn_id": _native(turn["native_turn_id"]),
                        "state": _text(turn["state"], 64),
                    }
                )
        else:
            out[key] = _text(
                item,
                256
                if key.startswith("model_")
                else 128
                if key == "action"
                else 64
                if key in {"state", "native_state", "task_state", "effort_configured"}
                else MAX_EVENT_TEXT,
            )
    if kind in {"text", "tool"} and (
        ("agent_turn" in out) == ("operation_id" in out)
        or ("operation_id" in out) != ("native_turn_id" in out)
    ):
        raise IPCError("native output names exactly one operator or agent turn")
    origin = kind == "approval" and "background_task" in out
    if origin and (out["operation_id"] is not None or out["native_turn_id"] is not None):
        raise IPCError("a background task's request belongs to no operator turn")
    if kind not in {"error", "disconnected"} and "operation_id" in out and not origin:
        _uuid(out["operation_id"])
        _native(out["native_turn_id"])
    if kind == "turn_completed":
        _choice(out["state"], {"completed", "failed", "interrupted"})
        if "remedy" in out and out["state"] != "failed":
            raise IPCError("only a failed turn carries a remedy")
    if kind == "disconnected":
        _choice(out["state"], {"uncertain"})
    if kind == "model" and out["model_effective"] is None:
        raise IPCError("effective model observation requires a model")
    return {"cursor": _integer(value["cursor"], minimum=1), "kind": kind, "data": out}


def normalize_event(value: dict) -> dict:
    """Validate a normalized journal observation, excluding private native response frames.

    The worker stamps approval events with worker_id/connection_id before this boundary. The
    journal supplies a durable cursor separately; native clocks and native IDs are not cursors.
    """
    _object(value, {"kind", "data"})
    event = _event({"cursor": 1, **value})
    return {"kind": event["kind"], "data": event["data"]}


def _result(action, value):
    if action in EFFECT_ACTIONS:
        _object(
            value,
            {"operation_id", "recorded_revision", "handoff"},
            {"containment", "reason_code"} if action == "stop" else {"reason_code"},
        )
        out = {
            "operation_id": _uuid(value["operation_id"]),
            "recorded_revision": _integer(value["recorded_revision"], minimum=1),
            "handoff": _choice(value["handoff"], {"queued", "not_sent", "sent", "uncertain"}),
        }
        if "reason_code" in value:
            # Why a `not_sent` was settled (#1538): a closed code, never free text. Absent from
            # workers before it.
            if out["handoff"] != "not_sent":
                raise IPCError("a reason belongs only to a message that was not sent")
            out["reason_code"] = _choice(value["reason_code"], REASON_CODES)
        if "containment" in value:
            out["containment"] = _choice(value["containment"], {"live", "gone", "unknown"})
        return out
    if action == "probe":
        _object(value, {"containment"})
        return {"containment": _choice(value["containment"], {"live", "gone", "unknown"})}
    common = {"revision", "next_cursor", "events"}
    extra = (
        {"state", "native_id", "model_requested", "model_effective"}
        if action == "snapshot"
        else set()
    )
    _object(value, common | extra)
    out = {key: _integer(value[key]) for key in ("revision", "next_cursor")}
    if out["next_cursor"] > out["revision"]:
        raise IPCError("invalid private IPC cursor range")
    if type(value["events"]) is not list or len(value["events"]) > MAX_EVENTS:
        raise IPCError("private IPC events exceed their bound")
    out["events"] = [_event(event) for event in value["events"]]
    cursor = 0
    for event in out["events"]:
        if not cursor < event["cursor"] <= out["next_cursor"]:
            raise IPCError("private IPC event cursors must increase")
        cursor = event["cursor"]
    if extra:
        out["state"] = _choice(
            value["state"],
            {
                "idle",
                "running",
                "awaiting_approval",
                "completed",
                "failed",
                "interrupted",
                "uncertain",
                "unavailable",
            },
        )
        out["native_id"] = None if value["native_id"] is None else _native(value["native_id"])
        for key in ("model_requested", "model_effective"):
            out[key] = None if value[key] is None else _text(value[key], 256)
    return out


def validate_response(value, *, expected: Binding | None = None):
    _object(value, _HEADER | {"request_id", "action"}, {"result", "error"})
    binding = _binding(value, "response", expected)
    action = _choice(value["action"], ACTIONS)
    out = {
        **binding.envelope("response"),
        "request_id": _uuid(value["request_id"]),
        "action": action,
    }
    if ("result" in value) == ("error" in value):
        raise IPCError("private IPC response requires exactly one outcome")
    if "error" in value:
        error = _object(value["error"], {"code", "message"}, {"reason"})
        if "reason" in error:
            # A closed refusal reason (#1644) the pane acts on; never free text.
            out["error_reason"] = _choice(
                error["reason"],
                SEND_NOW_REFUSALS | {JOURNAL_UNWRITABLE, CONVERSATION_FULL, AUTHORITY_WITHDRAWN},
            )
        out["error"] = {
            "code": _choice(
                error["code"],
                {
                    "invalid",
                    "unsupported",
                    "conflict",
                    "stale",
                    "busy",
                    "unavailable",
                    "unauthorized",
                },
            ),
            "message": _text(error["message"], 2000),
            **({"reason": out.pop("error_reason")} if "error_reason" in out else {}),
        }
    else:
        out["result"] = _result(action, value["result"])
    return out


def encode_response(value: dict) -> bytes:
    return _encode(validate_response(value))


def decode_response(line: bytes, *, request: dict) -> dict:
    requested = validate_request(request)
    value = validate_response(_decode(line), expected=_binding(requested, "request"))
    if (value["request_id"], value["action"]) != (requested["request_id"], requested["action"]):
        raise IPCError("private IPC response does not match its request")
    if "result" in value:
        result = value["result"]
        if (
            value["action"] in EFFECT_ACTIONS
            and result["operation_id"] != requested["params"]["operation_id"]
        ):
            raise IPCError("private IPC receipt does not match its operation")
        if value["action"] == "events" and (
            result["next_cursor"] < requested["params"]["after"]
            or any(event["cursor"] <= requested["params"]["after"] for event in result["events"])
            or len(result["events"]) > requested["params"]["limit"]
        ):
            raise IPCError("private IPC events do not match their requested range")
    return value
