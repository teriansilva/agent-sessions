"""Which webhook events an automation acts on, and the typed values it takes from them (#2221 P2).

A webhook is provider-free (`webhooks.py`), so what a delivery *means* is the automation's
business. This module has two closed vocabularies, both checked at save and again on every
delivery:

**Conditions** (``trigger.when``): a list of ``{path, op, value?}``, all of which must hold. The
path is a field of the delivery's signed JSON (``pull_request.draft``, ``labels[].name``), never a
header: the signature covers the body only, so an event-name header could be swapped on a replayed
body (``forge_hook`` reads the event type from the body's shape for the same reason). The
operators are a closed set (:data:`OPS`). There are no expressions. A path through a list
(``[]``) holds when ANY element holds, and for ``is_not`` when none equals.

**Mapping** (``message.from_delivery``): ``{field: {path, type, choices?}}`` fills a template
field from the delivery, typed (:data:`TYPES`). A value that fails its type refuses the run:
nothing is partly filled. Only a template's own typed fields are filled this way; the payload
never chooses the folder, the session, the agent, the template or the permissions, and free text
never reaches a message (``text`` is short and from a closed alphabet).

**Presets** (:func:`presets`) are a convenience for the wizard: recognisers of common senders'
body shapes (Forgejo/Gitea first) that produce conditions. Choosing one WRITES its conditions
into the automation, and the consent covers those conditions, so a later change to this
catalogue can never widen an enabled automation.

Read ``docs/invariants/webhooks.md``.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from datetime import datetime

#: A condition or mapping path: dotted keys of the body, each optionally walked as a list (``[]``).
PATH_RE = re.compile(r"\A[A-Za-z0-9_-]{1,64}(\[\])?(\.[A-Za-z0-9_-]{1,64}(\[\])?){0,5}\Z")
PATH_MAX = 160
CONDITIONS_MAX = 8
CHOICES_MAX = 20
VALUE_MAX = 200
#: The closed set of condition operators, and whether each takes a value.
OPS = {
    "is": "one",
    "is_not": "one",
    "one_of": "list",
    "contains": "text",
    "is_true": None,
    "is_false": None,
    "exists": None,
    "missing": None,
}
#: The types a mapped value may have. ``text`` is short and from a closed alphabet: an id, a
#: branch, a title-like line — never a body.
TYPES = ("number", "choice", "text", "yes_no")
TEXT_MAX = 200
#: A mapped number's bound: an integer beyond the exactly-representable range is refused (JSON
#: integers are unbounded; a float conversion of a huge one overflows).
NUMBER_MAX = 2**53
TEXT_RE = re.compile(r"\A[A-Za-z0-9 _.,:;/#@()+\-]*\Z")
#: Template field names (the same rule as `automations._FIELD_RE`).
FIELD_RE = re.compile(r"\A[a-z][a-z0-9_]{0,31}\Z")
MAPPED_MAX = 16


class EventError(ValueError):
    """A condition or mapping that does not validate. The message is the operator's."""


class ValueRejected(ValueError):
    """A delivery whose value for ``field`` failed its type. The reason never quotes the value."""

    def __init__(self, field: str, why: str) -> None:
        super().__init__(f"{field}: {why}")
        self.field = field
        self.why = why


# ---- validation (at save) -----------------------------------------------------------------------


def _path(raw: object, what: str) -> str:
    if not isinstance(raw, str) or len(raw) > PATH_MAX or not PATH_RE.match(raw):
        raise EventError(f"{what}: path must be a field of the delivery (like pull_request.draft)")
    return raw


def _scalar(raw: object, what: str) -> str | int | float | bool:
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, int | float):
        if isinstance(raw, float) and not math.isfinite(raw):
            raise EventError(f"{what}: a number must be finite")
        if abs(raw) > NUMBER_MAX:
            raise EventError(f"{what}: a number must be within ±{NUMBER_MAX}")
        return raw
    if isinstance(raw, str) and len(raw) <= VALUE_MAX and "\n" not in raw:
        return raw
    raise EventError(f"{what}: a value is a short text, a number, or yes/no")


def validate_conditions(raw: object) -> list[dict]:
    """``trigger.when`` (STRICT). An empty list means every signed delivery."""
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > CONDITIONS_MAX:
        raise EventError(f"conditions must be a list of at most {CONDITIONS_MAX}")
    out: list[dict] = []
    for i, c in enumerate(raw, 1):
        what = f"condition {i}"
        if not isinstance(c, dict) or not {"path", "op"} <= set(c) <= {"path", "op", "value"}:
            raise EventError(f"{what} is {{path, op, value?}}")
        path = _path(c["path"], what)
        op = c["op"]
        if not isinstance(op, str) or op not in OPS:
            raise EventError(f"{what}: op must be one of {sorted(OPS)}")
        takes = OPS[op]
        if takes is None:
            if "value" in c:
                raise EventError(f"{what}: {op} takes no value")
            out.append({"path": path, "op": op})
            continue
        if "value" not in c:
            raise EventError(f"{what}: {op} needs a value")
        if takes == "list":
            vals = c["value"]
            if not isinstance(vals, list) or not 1 <= len(vals) <= CHOICES_MAX:
                raise EventError(f"{what}: one_of takes a list of 1 to {CHOICES_MAX} values")
            value: object = [_scalar(v, what) for v in vals]
        elif takes == "text":
            value = _scalar(c["value"], what)
            if not isinstance(value, str) or not value:
                raise EventError(f"{what}: contains takes a text")
        else:
            value = _scalar(c["value"], what)
        out.append({"path": path, "op": op, "value": value})
    return out


def validate_mapping(raw: object) -> dict[str, dict]:
    """``message.from_delivery`` (STRICT): ``{field: {path, type, choices?}}``, sorted."""
    if raw is None:
        return {}
    if not isinstance(raw, dict) or len(raw) > MAPPED_MAX:
        raise EventError(f"from_delivery is an object of at most {MAPPED_MAX} fields")
    out: dict[str, dict] = {}
    for field, m in raw.items():
        if not isinstance(field, str) or not FIELD_RE.match(field):
            raise EventError(f"from_delivery: {field!r} is not a field name")
        what = f"from_delivery {field}"
        if not isinstance(m, dict) or not {"path", "type"} <= set(m) <= {"path", "type", "choices"}:
            raise EventError(f"{what} is {{path, type, choices?}}")
        path = _path(m["path"], what)
        if "[]" in path:
            raise EventError(f"{what}: a value comes from one field, not a list")
        typ = m["type"]
        if not isinstance(typ, str) or typ not in TYPES:
            raise EventError(f"{what}: type must be one of {list(TYPES)}")
        entry: dict = {"path": path, "type": typ}
        if typ == "choice":
            ch = m.get("choices")
            if not isinstance(ch, list) or not 1 <= len(ch) <= CHOICES_MAX:
                raise EventError(f"{what}: a choice lists 1 to {CHOICES_MAX} allowed values")
            clean = []
            for v in ch:
                if not isinstance(v, str) or not v or len(v) > TEXT_MAX or not TEXT_RE.match(v):
                    raise EventError(f"{what}: each choice is a short plain text")
                clean.append(v)
            entry["choices"] = sorted(set(clean))
        elif "choices" in m:
            raise EventError(f"{what}: only a choice has choices")
        out[field] = entry
    return dict(sorted(out.items()))


#: At most this many fields make up a "once per" key.
ONCE_PER_MAX = 8


def validate_once_per(raw: object) -> list[str]:
    """``trigger.once_per`` (STRICT): the delivery fields whose values, together, make a run's
    claim (#2222). One run per distinct combination, instead of one per identical body: a CI step
    re-sending the same pull request head with a fresh ``updated_at`` starts nothing new. Empty
    (or absent) keeps the body's fingerprint as the claim."""
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > ONCE_PER_MAX:
        raise EventError(f"once_per is a list of at most {ONCE_PER_MAX} fields")
    out: list[str] = []
    for i, p in enumerate(raw, 1):
        path = _path(p, f"once_per field {i}")
        if "[]" in path:
            raise EventError(f"once_per field {i}: a value comes from one field, not a list")
        if path in out:
            raise EventError(f"once_per names {path} twice")
        out.append(path)
    return out


def validate_done_when(raw: object, once_per: list[str]) -> dict | None:
    """``trigger.done_when`` (STRICT, #2481): which deliveries say a run's work is done —
    ``{when: [conditions], same: ["once per" fields whose values must equal the run's]}``."""
    if raw is None:
        return None
    if not isinstance(raw, dict) or set(raw) != {"when", "same"}:
        raise EventError("done_when is {when, same}")
    when = validate_conditions(raw["when"])
    if not when:
        raise EventError("done_when needs at least one condition")
    same = raw["same"]
    if not isinstance(same, list) or not same or not all(isinstance(p, str) for p in same):
        raise EventError("done_when: same lists at least one of the once_per fields")
    if len(set(same)) != len(same) or not set(same) <= set(once_per):
        raise EventError("done_when: same lists once_per fields, each once")
    return {"when": when, "same": [p for p in once_per if p in same]}


def done_key(done_when: dict | None, payload: object) -> str:
    """What ties a run to the delivery that finishes it: the values of ``same`` (and the rule they
    were read under, so a changed rule never matches an older run), or ``""`` when one is
    missing."""
    if not done_when:
        return ""
    rule = json.dumps(done_when, sort_keys=True, separators=(",", ":"))
    try:
        key = once_key(done_when["same"], payload)
    except ValueRejected:
        return ""
    return hashlib.sha256(f"{rule}\n{key}".encode()).hexdigest()


#: The line a session is asked to put in what it publishes (`automation_runner.RUN_MARK`), and where
#: a delivery carries what was published. Read from the text, never stored. It says WHICH run a
#: delivery is about; that it is the reviewer's own is the conditions' to say.
RUN_MARK_RE = re.compile(r"battlelab-run: ([0-9a-f]{32})\b")
_TEXT_PATHS = ("review.content", "comment.body")


def run_marks(payload: object) -> list[str] | None:
    """The run ids a delivery's published text names (in order, once each), or None when it names
    none."""
    out: list[str] = []
    for path in _TEXT_PATHS:
        for v in resolve(payload, path):
            if isinstance(v, str):
                out += [m for m in RUN_MARK_RE.findall(v) if m not in out]
    return out or None


def _canonical(path: str, v: object) -> str:
    """One text per value, whatever JSON type the sender used for it (#2222 review): ``41``,
    ``41.0`` and ``"41"`` are one key, as are ``true`` and ``"true"``. Merging two spellings can
    only suppress a duplicate run, never add one: the safe direction for an at-most-once claim."""
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        if not math.isfinite(v):
            raise ValueRejected(path, "expected a finite number")
        return str(int(v)) if v.is_integer() and abs(v) <= NUMBER_MAX else repr(v)
    if isinstance(v, str):
        # A longer text (an issue's body, #2481) stands for itself by its digest.
        if len(v) <= VALUE_MAX:
            return v
        return "sha256:" + hashlib.sha256(v.encode("utf-8", "surrogatepass")).hexdigest()
    raise ValueRejected(path, "a once-per field must be a short text, a number or yes/no")


def once_key(paths: list[str], payload: object) -> str:
    """The claim for ``paths`` in ``payload``: a digest of each field's ONE value (a short text, a
    number or yes/no), each in its canonical text (`_canonical`). Raises :class:`ValueRejected`
    when a field is missing, repeated or not a plain value: a delivery whose identity can't be
    read is refused, never run unclaimed."""
    values = []
    for path in paths:
        got = resolve(payload, path)
        if len(got) != 1 or got[0] is None:
            raise ValueRejected(path, f"the delivery has no value at {path}")
        values.append([path, _canonical(path, got[0])])
    blob = json.dumps(values, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(blob.encode()).hexdigest()


#: What in a delivery names the REVISION of the thing it is about, and what says when the event
#: happened and that the thing is closed: ``(revision paths, time path, state path)`` (#2481).
#: Recognisers of common senders' bodies, like `_CATALOGUE`; an unknown body simply has no item.
#: They only ever suppress a run that a newer event replaced, never add one.
_REVISIONS = (
    (
        frozenset(
            {
                "pull_request.head.sha",
                "pull_request.title",
                "pull_request.body",
                "pull_request.base.ref",
            }
        ),
        "pull_request.updated_at",
        "pull_request.state",
    ),
    (
        frozenset({"issue.updated_at", "issue.title", "issue.body"}),
        "issue.updated_at",
        "issue.state",
    ),
)


def identity_paths(paths: list[str]) -> list[str]:
    """The "once per" fields that name WHICH thing a delivery is about (#2489): all of them but a
    known revision (`_REVISIONS`). Without a known revision every field is."""
    for revision, _when, _state in _REVISIONS:
        rest = [p for p in paths if p not in revision]
        if rest and len(rest) < len(paths):
            return rest
    return list(paths)


def _moment(v: object) -> float:
    """An ISO 8601 time with a zone as epoch seconds, or 0 when it is not one."""
    if not isinstance(v, str) or len(v) > 40:
        return 0.0
    try:
        at = datetime.fromisoformat(v.replace("Z", "+00:00"))
    except ValueError:
        return 0.0
    return at.timestamp() if at.tzinfo is not None else 0.0


def item_of(paths: list[str], payload: object) -> dict | None:
    """The thing a delivery is about, when its "once per" fields name one and a known revision of
    it (#2481): ``{subject, at, closed}``. ``subject`` is a digest of the fields that are not the
    revision (a repository and a number): two deliveries with one subject are about the same thing,
    and the newer replaces the older. None when there is no known revision, or a field is
    missing: then nothing is ever replaced."""
    for revision, when, state in _REVISIONS:
        rest = [p for p in paths if p not in revision]
        if len(rest) == len(paths) or not rest:
            continue
        try:
            subject = once_key(rest, payload)
        except ValueRejected:
            return None
        at = resolve(payload, when)
        st = resolve(payload, state)
        return {
            "subject": subject,
            "at": _moment(at[0]) if len(at) == 1 else 0.0,
            "closed": st == ["closed"],
        }
    return None


def item_label(paths: list[str], payload: object) -> str:
    """Which thing a delivery is about, for the operator (#2481): the values of its "once per"
    fields, each a short plain text (anything outside `TEXT_RE`'s alphabet is ``?``)."""
    out = []
    for path in paths:
        got = resolve(payload, path)
        try:
            text = _canonical(path, got[0]) if len(got) == 1 else ""
        except ValueRejected:
            text = ""
        if text.startswith("sha256:"):
            continue  # a digest names nothing to the operator
        text = re.sub(r"[^A-Za-z0-9 _.,:;/#@()+\-]", "?", text)[:80]
        if text:
            out.append(text)
    return " · ".join(out)[:240]


def mapping_lines(mapping: dict[str, dict]) -> list[str]:
    """The mapping as comparable strings (the consent scope's ``mapped`` ladder): a new or changed
    entry widens, a removed one narrows."""
    out = []
    for field, m in sorted(mapping.items()):
        choices = ",".join(m.get("choices") or [])
        out.append(f"{field}<-{m['path']}:{m['type']}" + (f"[{choices}]" if choices else ""))
    return out


# ---- a delivery ---------------------------------------------------------------------------------


def resolve(payload: object, path: str) -> list:
    """Every value ``path`` reaches in ``payload`` (a list walks all its elements). Missing → []."""
    current = [payload]
    for seg in path.split("."):
        many = seg.endswith("[]")
        key = seg[:-2] if many else seg
        nxt = []
        for v in current:
            if not isinstance(v, dict) or key not in v:
                continue
            got = v[key]
            if many:
                if isinstance(got, list):
                    nxt.extend(got)
            else:
                nxt.append(got)
        current = nxt
    return current


def _equal(a: object, b: object) -> bool:
    # A number never equals a yes/no (Python's True == 1): types must agree.
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    return a == b


def _holds(c: dict, values: list) -> bool:
    op = c["op"]
    if op == "exists":
        return any(v is not None for v in values)
    if op == "missing":
        return not any(v is not None for v in values)
    if op == "is_true":
        return any(v is True for v in values)
    if op == "is_false":
        return any(v is False for v in values)
    if op == "is":
        return any(_equal(v, c["value"]) for v in values)
    if op == "is_not":
        return not any(_equal(v, c["value"]) for v in values)
    if op == "one_of":
        return any(_equal(v, w) for v in values for w in c["value"])
    if op == "contains":
        return any(isinstance(v, str) and c["value"] in v for v in values)
    return False


def matches(conditions: list[dict], payload: object) -> bool:
    """Whether every condition holds for this delivery."""
    return all(_holds(c, resolve(payload, c["path"])) for c in conditions)


#: What says which KIND of event a delivery is: these must hold before a refused condition is worth
#: showing (`unmet`). Everything else in ``when`` restricts events of that kind.
_KIND_PATHS = frozenset({"action"})
_KIND_OPS = frozenset({"exists", "missing"})


def unmet(conditions: list[dict], payload: object) -> list[dict]:
    """The conditions that refused a delivery which otherwise IS the kind of event they are for
    (#2481), or ``[]`` when it is another kind of event (a comment, a label)."""
    failed = [c for c in conditions if not _holds(c, resolve(payload, c["path"]))]
    if any(c["path"] in _KIND_PATHS or c["op"] in _KIND_OPS for c in failed):
        return []
    return failed


def extract(mapping: dict[str, dict], payload: object) -> dict[str, str]:
    """The mapped template values, typed and rendered as text. Raises :class:`ValueRejected` on
    the first field whose value is missing or fails its type: nothing is partly filled."""
    out: dict[str, str] = {}
    for field, m in mapping.items():
        got = resolve(payload, m["path"])
        if len(got) != 1 or got[0] is None:
            raise ValueRejected(field, f"the delivery has no value at {m['path']}")
        v = got[0]
        typ = m["type"]
        if typ == "number":
            if isinstance(v, bool) or not isinstance(v, int | float):
                raise ValueRejected(field, "expected a number")
            if isinstance(v, float) and not math.isfinite(v):
                raise ValueRejected(field, "expected a finite number")
            if abs(v) > NUMBER_MAX:
                raise ValueRejected(field, f"a number beyond ±{NUMBER_MAX}")
            out[field] = str(v)
        elif typ == "yes_no":
            if not isinstance(v, bool):
                raise ValueRejected(field, "expected yes or no")
            out[field] = "yes" if v else "no"
        elif typ == "choice":
            if not isinstance(v, str) or v not in m["choices"]:
                raise ValueRejected(field, "not one of the allowed choices")
            out[field] = v
        else:
            if not isinstance(v, str) or len(v) > TEXT_MAX or not TEXT_RE.match(v):
                raise ValueRejected(
                    field, f"expected a short plain text (up to {TEXT_MAX} characters)"
                )
            out[field] = v
    return out


#: The sentence of each operator that takes no value, by its code.
_NO_VALUE_LINES = {
    "exists": "consent.condition.present",
    "missing": "consent.condition.absent",
    "is_true": "consent.condition.isYes",
    "is_false": "consent.condition.isNo",
}


def describe_condition(c: dict) -> str:
    """One condition in the operator's words (consent lines)."""
    from . import view_text

    path = str(c["path"])
    op = c["op"]
    if op in _NO_VALUE_LINES:
        return view_text.msg(_NO_VALUE_LINES[op], path=path)
    if op == "one_of":
        values = view_text.joined(_word(v) for v in c["value"])
        return view_text.msg("consent.condition.oneOf", path=path, values=values)
    if op == "contains":
        return view_text.msg("consent.condition.contains", path=path, value=_word(c["value"]))
    key = "consent.condition.isNot" if op == "is_not" else "consent.condition.is"
    return view_text.msg(key, path=path, value=_word(c["value"]))


def _word(v: object) -> str:
    """A condition's value: yes/no and a quoted text are our words (a message), a number is data."""
    from . import view_text

    if isinstance(v, bool):
        return view_text.msg("consent.condition.yes" if v else "consent.condition.no")
    if isinstance(v, str):
        return view_text.msg("consent.condition.text", text=v)
    return str(v)


# ---- presets (the wizard's step 2) --------------------------------------------------------------

#: ``(id, label, the fields a delivery must have for it to fit, conditions)``. Forgejo/Gitea body
#: shapes: a pull request event carries ``pull_request`` and ``action``; a formal review also
#: carries ``review.type``; an issue event carries ``issue`` and, for a comment, ``comment``.
_CATALOGUE = (
    (
        "pr_opened_or_pushed",
        "PR opened or pushed (drafts skipped)",
        {"action", "pull_request.draft"},
        [
            # A push is ``synchronized`` from Forgejo itself, ``synchronize`` when CI re-sends it.
            {
                "path": "action",
                "op": "one_of",
                # ``edited``: a draft becomes ready without a push (a title change on Forgejo). Once
                # per revision keeps a title change of a reviewed one from starting anything.
                "value": [
                    "opened",
                    "reopened",
                    "synchronized",
                    "synchronize",
                    "edited",
                    "ready_for_review",
                ],
            },
            {"path": "pull_request.draft", "op": "is_false"},
            {"path": "review", "op": "missing"},
        ],
    ),
    (
        "issue_opened_or_edited",
        "Issue opened or edited",
        {"action", "issue.number"},
        [
            {"path": "action", "op": "one_of", "value": ["opened", "reopened", "edited"]},
            {"path": "issue.number", "op": "exists"},
            {"path": "comment", "op": "missing"},
            {"path": "pull_request", "op": "missing"},
        ],
    ),
    (
        "review_submitted",
        "Review submitted",
        {"review.type", "pull_request.number"},
        [
            {
                "path": "review.type",
                "op": "one_of",
                "value": [
                    "pull_request_review_approved",
                    "pull_request_review_rejected",
                    "pull_request_review_comment",
                ],
            },
        ],
    ),
)


def presets(shape: list[dict]) -> list[dict]:
    """The presets that fit what this webhook last received: ``[{id, label, when}]``. An unknown
    sender (no delivery yet, or another shape) gets none: the wizard offers Advanced only."""
    paths = {f.get("path") for f in shape or [] if isinstance(f, dict)}
    return [
        {"id": pid, "label": label, "when": [dict(c) for c in when]}
        for pid, label, needs, when in _CATALOGUE
        if needs <= paths
    ]
