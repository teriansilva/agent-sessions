"""Server-side template send (#1090, Phase 2) — the only way a template with a secret field is sent.

A template with any ``kind: "secret"`` field cannot go through the composer: the composer is in
the browser, and the browser never holds a stored secret. So such a template is rendered HERE —
the same literal ``{{name}}`` substitution as ``web/src/lib/templateMessage.ts``, pinned against it
by a shared fixture (``tests/fixtures/template_render_cases.json``) — and delivered through
``session_input.send_input``, the single server-owned write seam. The browser gets back only the
MASKED text (``[secret: name]``), which is what its sent history keeps.

**Delivery is three fenced writes, spaced like the composer's.** Clear the prompt line (Ctrl-A
Ctrl-K), wait ``CLEAR_DELAY_S``, one bracketed paste, wait ``ENTER_DELAY_S`` (longer with images),
then Enter — each its own ``send_input`` call, because a clear or an Enter landing in the same PTY
read as the paste is the "press Enter twice" bug (#180, #226, #1062). Only the first write waits
for the screen to go quiet; the paste's own echo would otherwise hold the Enter back.

**Every write is fenced by the same re-check**, as ``precondition`` (after the quiet wait) and as
``final_guard`` (under the write lock, right before byte one): the session's cwd is still inside the
operator's roots/exclusions, and the template is still the revision the picker showed. Its
``policy_fingerprint`` digests the roots, the exclusions and the secret key's id, so a change
between the guard and the write refuses too. Scope is also checked at ENTRY, so an out-of-scope
session is a plain 403 and ``send_input`` is never called.

**What each outcome means** is the seam's, not ours: ``refused`` is a busy or unready session,
``failed`` wrote zero bytes, and only ``aborted`` is a partial write — the one case that may have
put part of a message in front of the agent. A paste that landed but whose Enter did not is said
plainly: typed, not submitted.
"""

from __future__ import annotations

import contextlib
import hashlib
import re
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass

from . import (
    engines,
    error_text,
    prefs,
    project_dirs,
    session_input,
    template_secrets,
    template_vars,
    variable_names,
)
from . import templates as tstore
from .error_text import said
from .federation import library_gate, library_ids

FIELD_TOKEN_RE = variable_names.FIELD_TOKEN_RE
CLEAR_DELAY_S = 0.08
ENTER_DELAY_S = 0.06
ENTER_DELAY_AFTER_IMAGES_S = 0.12
LINE_CLEAR = b"\x01\x0b"

#: Reason prefixes our own guard uses, so a ``stale`` outcome can say WHICH of our facts moved.
_SCOPE = "scope:"
_TEMPLATE = "template:"


class SendRefused(Exception):
    """A send that must not happen (or did not complete). ``status`` is the HTTP status."""

    def __init__(
        self,
        status: int,
        detail: str,
        *,
        partial: bool = False,
        busy: bool = False,
        lock_unavailable: bool = False,
    ) -> None:
        super().__init__(detail)
        self.status = status
        self.detail = detail
        #: Another send into the same session holds it (this process or another): nothing was sent.
        self.busy = busy
        #: The send lock itself could not be taken (its directory is unwritable): nothing was sent.
        self.lock_unavailable = lock_unavailable
        #: Part of the message may be in front of the agent (a paste landed, its Enter did not, or
        #: a write was cut off). A caller must never retry such a send on its own.
        self.partial = partial


@dataclass(frozen=True)
class Rendered:
    text: str  # what the agent receives — holds plaintext secrets; never leaves the server
    masked: str  # what the browser gets back and its sent history keeps
    typed_secrets: tuple[str, ...]  # typed-once values
    secrets_used: tuple[str, ...] = ()  # EVERY secret value this message carries, stored or typed


def mask(name: str) -> str:
    return f"[secret: {name}]"


def substitute(body: str, fields: list[dict], values: dict[str, str]) -> str:
    """Literal ``{{name}}`` replace for DECLARED fields that have a value — the TS twin's rule."""
    declared = {f["name"] for f in fields}

    def one(m: re.Match) -> str:
        name = m.group(1)
        if name not in declared or name not in values:
            return m.group(0)
        return values[name]

    return FIELD_TOKEN_RE.sub(one, body)


def assemble(text: str, paths: list[str]) -> str:
    """``Compose.send()``'s assembly: trimmed text (if any), then each path, space-joined."""
    parts = [text.strip()] if text.strip() else []
    parts.extend(paths)
    return " ".join(parts)


def _value(raw: object, name: str) -> str:
    """A value the picker sent, under the template body's own rules (string, no control
    characters — ESC could end the bracketed paste early, #618 — and the body's length cap)."""
    return tstore._text({name: raw}, name, max_len=tstore.BODY_MAX, multiline=True)


def render(
    template: dict,
    values: object,
    *,
    library: dict[str, str],
    secrets: dict[str, str],
    secret_state: dict[str, str],
) -> Rendered:
    """Resolve every field and render. ``TemplateError`` = bad input (422); ``SendRefused`` = a
    library value the send needs is missing, the wrong kind, or needs re-entry (409)."""
    if values is None:
        values = {}
    if not isinstance(values, dict):
        raise tstore.TemplateError(
            said("values must be an object", "errorsLibrary.send.valuesObject")
        )
    fields = template["fields"]
    declared = {f["name"]: f for f in fields}
    unknown = sorted(set(values) - set(declared))
    if unknown:
        raise tstore.TemplateError(
            said(
                f"values for fields this template does not declare: {unknown}",
                "errorsLibrary.send.valuesFieldsTemplateDoes",
                unknown=str(unknown),
            )
        )

    real: dict[str, str] = {}
    shown: dict[str, str] = {}
    typed: list[str] = []
    for f in fields:
        name, kind, source = f["name"], f["kind"], f["source"]
        given = values.get(name)
        if kind == "secret" and source == "library":
            if given is not None:
                raise tstore.TemplateError(
                    said(
                        f"{name} is a stored secret and cannot be overridden",
                        "errorsLibrary.send.storedSecretCannotOverridden",
                        name=str(name),
                    )
                )
            state = secret_state.get(name)
            if state is None:
                raise SendRefused(
                    409,
                    said(
                        f"the library has no secret named {name}",
                        "errorsLibrary.send.librarySecretNamed",
                        name=str(name),
                    ),
                )
            if state != "ok" or name not in secrets:
                raise SendRefused(
                    409,
                    said(
                        f"{name} needs re-entry — nothing was sent",
                        "errorsLibrary.send.needsReEntryNothing",
                        name=str(name),
                    ),
                )
            real[name], shown[name] = secrets[name], mask(name)
        elif kind == "secret":
            v = "" if given is None else _value(given, name)
            if len(v) < template_secrets.SECRET_MIN:
                raise tstore.TemplateError(
                    said(
                        f"{name} must be at least {template_secrets.SECRET_MIN} characters",
                        "errorsLibrary.send.leastCharacters",
                        name=str(name),
                        secretMin=str(template_secrets.SECRET_MIN),
                    )
                )
            if v != v.strip():
                # Assembly trims the message: an edge secret would be sent in a form the
                # redaction set does not hold (Hermes on #1105).
                raise tstore.TemplateError(
                    said(
                        f"{name} cannot start or end with whitespace",
                        "errorsLibrary.send.cannotStartEndWhitespace",
                        name=str(name),
                    )
                )
            real[name], shown[name] = v, mask(name)
            typed.append(v)
        elif source == "library":
            if name not in library:
                # A secret of the same name is NOT a text value — a kind mismatch is "missing".
                raise SendRefused(
                    409,
                    said(
                        f"the library has no text variable named {name}",
                        "errorsLibrary.send.libraryTextVariableNamed",
                        name=str(name),
                    ),
                )
            v = library[name] if given is None else _value(given, name)
            real[name] = shown[name] = v
        else:
            v = f["default"] if given is None else _value(given, name)
            real[name] = shown[name] = v
        if f["required"] and not real[name].strip():
            raise tstore.TemplateError(
                said(
                    f"{f['label'] or name} is required",
                    "errorsLibrary.send.required",
                    value=str(f["label"] or name),
                )
            )

    paths = [i["path"] for i in template["images"]]
    text = assemble(substitute(template["body"], fields, real), paths)
    masked = assemble(substitute(template["body"], fields, shown), paths)
    used = tuple(real[f["name"]] for f in fields if f["kind"] == "secret" and f["name"] in real)
    return Rendered(text=text, masked=masked, typed_secrets=tuple(typed), secrets_used=used)


# ---- delivery ----------------------------------------------------------------------------------


def _boundary() -> tuple[list[str], list[str]]:
    return project_dirs.effective_roots(), prefs.get_folder_exclusions()


def _scope_ok(cwd: str | None) -> bool:
    roots, exclusions = _boundary()
    if cwd is None:
        # No row to authorize against: fail CLOSED exactly where a boundary is configured — the
        # terminal ATTACH rule (routes/terminal.py, #867 round 7).
        return not (roots or exclusions)
    return project_dirs.in_scope(cwd, roots=roots, exclusions=exclusions)


def resolve_target(session: object) -> tuple[str, str | None]:
    """``(physical key, cwd)`` for the session the picker is in, or ``SendRefused``.

    ``parse_key`` refuses an unreconciled ``new-<uuid>`` placeholder, which has no id a send could
    be bound to. Blocking (``resolve_session`` may walk a store) — call it off the event loop."""
    if not isinstance(session, str) or not session:
        raise SendRefused(422, said("session is required", "errorsLibrary.send.sessionRequired"))
    try:
        prov, native = engines.parse_key(session)
    except Exception:
        raise SendRefused(
            422,
            said("not a session id this app can address", "errorsLibrary.send.sessionIdAppAddress"),
        ) from None
    key = f"{prov.engine_id}:{native}"
    row = engines.resolve_session(prov.engine_id, native)
    cwd = row.cwd if row is not None else None
    if not _scope_ok(cwd):
        raise SendRefused(
            403,
            said(
                "Outside your project folders — nothing was sent",
                "errorsLibrary.send.outsideYourProjectFolders",
            ),
        )
    return engines.physical_key(key), cwd


#: ``(project id, names)``: the library secret fields a send resolves from secrets a paired
#: instance delivered and this instance's operator bound into the session's project (#2500).
Delivered = tuple[str | None, tuple[str, ...]]
NO_DELIVERED: Delivered = (None, ())


def snapshot(
    template_id: str, library_names: tuple[str, ...], delivered: Delivered = NO_DELIVERED
) -> str:
    """Everything a rendered message was resolved AGAINST, as one comparable digest: the scope
    boundary, the secret key's id, the template's revision and the revision of every library
    variable it used (Hermes on #1105), and for every delivered secret it used (#2500) the copy,
    grant and committed revision it was resolved from while the copy was live and its binding's
    agent access on (a revoke, lapse, rotation or binding change since is a different digest).

    Taken ONCE, before the secrets are read, and BOUND to the send. Every stage compares against
    the bound value — the guard (``precondition`` and ``final_guard``) with ``==``, and the seam's
    ``policy_fingerprint`` re-reading it inside the cross-process fence right before byte one. The
    template and variable stores commit under that same fence (``session_input.mutation_fence``),
    so an edit either lands before the re-read (and refuses) or after the byte (and is irrelevant).
    """
    roots, exclusions = _boundary()
    try:
        rev = str(tstore.get_template(template_id)["updated_at"])
    except tstore.TemplateNotFound:
        rev = "deleted"
    try:
        revs = template_vars.revisions()
    except template_vars.ResolutionUnavailable as exc:
        raise SendRefused(503, error_text.of(exc)) from None
    lib = [f"{n}={revs.get(n, 'missing')}" for n in library_names]
    pid, names = delivered
    if names:
        from .federation import secret_delivery

        held = secret_delivery.bound_or_none(pid, need_access=True)
        lib += ["|delivered", str(pid)]
        lib += [f"{n}={secret_delivery.marker(held.get(n))}" for n in names]
    raw = "\0".join(
        [*roots, "|", *exclusions, "|", template_secrets.current_kid(), "|", rev, "|", *lib]
    )
    return hashlib.sha256(raw.encode()).hexdigest()


#: One template send per session at a time. Its three writes are separate seam calls, so two
#: overlapping sends would interleave as clear, clear, paste A, paste B, Enter, Enter — one merged
#: prompt (Hermes on #1105). A second send while one is in flight is refused, never queued.
_in_flight: set[str] = set()
_in_flight_lock = threading.Lock()


#: How long a send waits for ANOTHER process's send into the same session to finish (#1201).
SEND_LOCK_WAIT_S = 2.0
SEND_LOCK_POLL_S = 0.02
_BUSY = "Another template is being sent into this session — wait for it"
#: The lock file could not be created or opened (an unwritable lock directory): a clean refusal,
#: never a 500 — and never a send without the lock.
SEND_LOCK_UNAVAILABLE = "can't take the send lock right now — nothing was sent"


def send_lock_path(phys: str):
    """``<lock dir>/send-<sha256(physical key)[:32]>.lock`` — the key never becomes a path."""
    from . import sessionlock

    digest = hashlib.sha256(phys.encode("utf-8", "surrogatepass")).hexdigest()[:32]
    return sessionlock.lock_dir() / f"send-{digest}.lock"


@contextlib.contextmanager
def session_send_lock(phys: str, timeout: float | None = None):
    """The CROSS-PROCESS single-sender lock for one session, held across a whole multi-write
    delivery so two app processes (or a manual send and an automation) never interleave their
    clear / paste / Enter. ``flock`` on an ``O_CLOEXEC`` fd in the shared lock dir, bounded wait,
    then ``SendRefused(409, busy=True)``. BLOCKING: taken on the worker thread doing the writes,
    whose ``finally`` releases it however the send ends."""
    import fcntl
    import os

    p = send_lock_path(phys)
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(p, os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o600)
    except OSError:
        raise SendRefused(
            503,
            said(SEND_LOCK_UNAVAILABLE, "errorsLibrary.send.lockUnavailable"),
            lock_unavailable=True,
        ) from None
    deadline = time.monotonic() + (SEND_LOCK_WAIT_S if timeout is None else timeout)
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise SendRefused(
                        409, said(_BUSY, "errorsLibrary.send.busy"), busy=True
                    ) from None
                time.sleep(SEND_LOCK_POLL_S)
        yield
    finally:
        with contextlib.suppress(OSError):
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


@contextlib.contextmanager
def _reserve(phys: str):
    # The in-process set is the fast path (no wait, no file); the flock covers other processes.
    with _in_flight_lock:
        if phys in _in_flight:
            raise SendRefused(409, said(_BUSY, "errorsLibrary.send.busy"), busy=True)
        _in_flight.add(phys)
    try:
        with session_send_lock(phys):
            yield
    finally:
        with _in_flight_lock:
            _in_flight.discard(phys)


def _map(outcome: session_input.Outcome, *, stage: str) -> SendRefused:
    state, detail = outcome.state, outcome.detail or ""
    if state == "not_live":
        return SendRefused(409, "This session isn't running — open it and try again")
    if state == "stale":
        if detail.startswith(_SCOPE):
            return SendRefused(409, "Your project folders changed — review and send again")
        if detail.startswith(_TEMPLATE):
            return SendRefused(
                409,
                said(
                    "This template was edited — review and send again",
                    "errorsLibrary.send.templateEditedReviewSend",
                ),
            )
        return SendRefused(
            409, "Something changed in the session before sending — review and send again"
        )
    if state == "refused":
        return SendRefused(409, "The session is busy — try again in a moment")
    if state == "aborted":
        return SendRefused(
            502,
            "Sending was interrupted; part of the message may have reached the agent — "
            "check the terminal",
            partial=True,
        )
    # failed / timeout: zero bytes of THIS write reached the session.
    if stage == "clear":
        return SendRefused(502, "Couldn't send — nothing reached the agent")
    return SendRefused(502, "Couldn't send the message — check the terminal before retrying")


def deliver(
    phys: str,
    rendered: Rendered,
    *,
    cwd: str | None,
    template_id: str,
    expected_updated_at: float,
    has_images: bool,
    bound: str | None = None,
    library_names: tuple[str, ...] = (),
    extra_guard: Callable[[], tuple[bool, str]] | None = None,
    delivered: Delivered = NO_DELIVERED,
) -> None:
    """Clear, paste, Enter — three fenced writes. BLOCKING; run under ``asyncio.to_thread``.

    ``bound`` is the ``snapshot`` the message was resolved against; every stage refuses if the
    current snapshot differs. Omitted (tests of the write sequence alone) it is taken here."""
    if bound is None:
        bound = snapshot(template_id, library_names, delivered)

    def current() -> str:
        return snapshot(template_id, library_names, delivered)

    def guard() -> tuple[bool, str]:
        if not _scope_ok(cwd):
            return False, f"{_SCOPE} the session is outside the project folders"
        try:
            now = tstore.get_template(template_id)
        except tstore.TemplateNotFound:
            return False, f"{_TEMPLATE} the template was deleted"
        if now["updated_at"] != expected_updated_at:
            return False, f"{_TEMPLATE} the template was edited"
        try:
            unchanged = current() == bound
        except SendRefused as exc:
            return False, exc.detail
        if not unchanged:
            return False, f"{_TEMPLATE} the template, its variables or the secret key changed"
        if extra_guard is not None:
            # The caller's own authority (an automation's consent, #1201), re-checked at EVERY
            # stage exactly like the facts above. Absent for the operator's own send.
            return extra_guard()
        return True, ""

    def write(payload: bytes, *, quiet: bool) -> session_input.Outcome:
        return session_input.send_input(
            phys,
            payload,
            precondition=guard,
            final_guard=guard,
            policy_fingerprint=current,
            require_quiet=quiet,
        )

    # Encoded BEFORE the first write: nothing that can fail may happen after the prompt line
    # was cleared except the writes themselves.
    paste = b"\x1b[200~" + rendered.text.encode("utf-8") + b"\x1b[201~"
    o = write(LINE_CLEAR, quiet=True)
    if not o.ok:
        raise _map(o, stage="clear")
    time.sleep(CLEAR_DELAY_S)
    o = write(paste, quiet=False)
    if not o.ok:
        raise _map(o, stage="paste")
    time.sleep(ENTER_DELAY_AFTER_IMAGES_S if has_images else ENTER_DELAY_S)
    o = write(b"\r", quiet=False)
    if not o.ok:
        raise SendRefused(
            502,
            said(
                "The message was typed but not submitted — press Enter in the terminal",
                "errorsLibrary.send.messageTypedButSubmitted",
            ),
            partial=True,
        )


def _library_secret(field: dict) -> bool:
    return field["source"] == "library" and field["kind"] == "secret"


def _delivered(template: dict, session: object, cwd: str | None) -> Delivered:
    """Which library secret fields of ``template`` a send into ``session`` resolves from a
    delivered secret (#2500): a name no GLOBAL record holds (a global of that name, usable or
    not, always decides) and the session's project holds no record of, in a session that
    resolves to a project. Names only; nothing is decrypted here."""
    fields = template["fields"]
    names = sorted({f["name"] for f in fields if _library_secret(f)})
    if not names or not isinstance(session, str) or cwd is None:
        return NO_DELIVERED
    try:
        records = template_vars._read_strictly()
    except template_vars.ResolutionUnavailable as exc:
        raise SendRefused(503, error_text.of(exc)) from None
    taken_global = {r["name"] for r in records if r["scope"] == template_vars.SCOPE_GLOBAL}
    names = [n for n in names if n not in taken_global]
    if not names:
        return NO_DELIVERED
    from . import secrets_broker

    pid = secrets_broker.project_for(session, cwd)
    if pid is None:
        return NO_DELIVERED
    own = {
        r["name"]
        for r in records
        if r["scope"] == template_vars.SCOPE_PROJECT and r["project_id"] == pid
    }
    names = [n for n in names if n not in own]
    return (pid, tuple(names)) if names else NO_DELIVERED


def _add_delivered(
    delivered: Delivered, secrets: dict[str, str], secret_state: dict[str, str]
) -> None:
    """Put the value of every delivered secret ``delivered`` names into ``secrets`` (SERVER-ONLY),
    each re-checked against the copy it was bound from: live, unexpired, untombstoned, its
    committed revision, its binding's agent access on. One that is not usable now is left out, so
    the render refuses it like a missing library secret; never a value of another revision."""
    pid, names = delivered
    if not names:
        return
    from .federation import secret_delivery

    held = secret_delivery.bound_or_none(pid, need_access=True)
    st = secret_delivery.default_store()
    for name in names:
        holder = held.get(name)
        value = None if holder is None else secret_delivery.text_for(st, holder, need_access=True)
        if value is None:
            continue
        if not secret_delivery.holds_local_rules(value):
            # Refused before the clear: a value a local secret could not hold (a control
            # character, a CR, too long) is never typed into a terminal.
            raise SendRefused(
                409,
                said(
                    f"The shared secret {name} holds characters a template can't type",
                    "errorsLibrary.send.sharedSecretHoldsCharacters",
                    name=str(name),
                ),
            )
        secrets[name] = value
        secret_state[name] = "ok"


def send(
    template_id: str,
    payload: object,
    *,
    extra_guard: Callable[[], tuple[bool, str]] | None = None,
) -> dict:
    """The whole route body, blocking. Returns ``{masked, template}``; raises ``SendRefused`` /
    ``TemplateError`` / ``TemplateNotFound``."""
    if not isinstance(payload, dict):
        raise tstore.TemplateError(
            said("expected a JSON object", "errorsLibrary.send.expectedJsonObject")
        )
    unknown = sorted(set(payload) - {"session", "values", "expected_updated_at"})
    if unknown:
        raise tstore.TemplateError(
            said(
                f"unknown fields: {unknown}",
                "errorsLibrary.send.unknownFields",
                unknown=str(unknown),
            )
        )
    expected = tstore.parse_fence(payload.get("expected_updated_at"))
    template = tstore.get_template(template_id)
    if not names_mirrors(template_id, template):
        return _send(template_id, template, payload, expected, extra_guard)
    # A peer's shared template, or one naming a peer's shared variable (#2128 P4b): read, render
    # AND deliver under the mirror gate (shared), so no apply is between its writes while this
    # message is assembled and typed, and an interrupted one refuses until it is recovered.
    with mirrors_settled(True, SendRefused):
        return _send(template_id, tstore.get_template(template_id), payload, expected, extra_guard)


@contextlib.contextmanager
def mirrors_settled(needed: bool, refused: Callable[[int, str], Exception]):
    """:func:`library_gate.settled`, with a gate that can't be had (an apply in progress past
    the wait, or one interrupted and not yet recovered) raised as ``refused(503, why)``. Only
    TAKING the gate is translated: an error inside the block is never mistaken for one."""
    with contextlib.ExitStack() as stack:
        try:
            stack.enter_context(library_gate.settled(needed))
        except library_gate.Updating as exc:
            raise refused(503, str(exc)) from None
        except OSError:
            raise refused(503, library_gate.UPDATING) from None
        yield


def names_mirrors(template_id: str, template: dict) -> bool:
    """Whether sending ``template`` reads anything a shared Library update writes: it is a
    peer's mirrored template, or a library field names a mirrored variable."""
    return library_ids.is_mirror_shape(template_id, "template") or any(
        f["source"] == "library" and library_ids.is_mirror_shape(f["name"], "variable")
        for f in template["fields"]
    )


def _send(
    template_id: str,
    template: dict,
    payload: dict,
    expected: object,
    extra_guard: Callable[[], tuple[bool, str]] | None,
) -> dict:
    if template["updated_at"] != expected:
        raise SendRefused(
            409,
            said(
                "This template was edited — review and send again",
                "errorsLibrary.send.templateEditedReviewSend",
            ),
        )
    phys, cwd = resolve_target(payload.get("session"))
    library_names = tuple(sorted(f["name"] for f in template["fields"] if f["source"] == "library"))
    delivered = _delivered(template, payload.get("session"), cwd)
    # Bound BEFORE any secret is read, and verified after: the values below were resolved against
    # exactly this key, template revision and variable revisions (Hermes on #1105).
    bound = snapshot(template_id, library_names, delivered)
    try:
        secrets = template_vars.secret_values()
        secret_state = template_vars.secret_state()
        _add_delivered(delivered, secrets, secret_state)
        rendered = render(
            template,
            payload.get("values"),
            library=template_vars.values(),
            secrets=secrets,
            secret_state=secret_state,
        )
    except template_vars.ResolutionUnavailable as exc:
        raise SendRefused(503, error_text.of(exc)) from None
    if snapshot(template_id, library_names, delivered) != bound:
        raise SendRefused(
            409,
            said(
                "The template, its variables or the secret key changed — try again",
                "errorsLibrary.send.templateVariablesSecretKey",
            ),
        )
    with _reserve(phys):
        # EVERY secret this message carries — stored and typed — into the redaction set BEFORE
        # the first byte, held for the TTL whatever later happens to the store or the key.
        template_secrets.remember(list(rendered.secrets_used))
        deliver(
            phys,
            rendered,
            cwd=cwd,
            template_id=template_id,
            expected_updated_at=expected,
            has_images=bool(template["images"]),
            bound=bound,
            library_names=library_names,
            extra_guard=extra_guard,
            delivered=delivered,
        )
    # The message IS delivered. Nothing after this line may turn that into a failure: a 503 "try
    # again" here would invite a retry that submits the instruction twice (Hermes on #1105,
    # round 3). The usage counter is bookkeeping — any failure (a busy fence, I/O, a newer
    # store) keeps the delivered result and says so separately.
    try:
        used = tstore.mark_used(template_id)
        counted = True
    except Exception:  # noqa: BLE001 — best-effort after a completed delivery
        used = template
        counted = False
    return {"masked": rendered.masked, "template": used, "counted": counted}
