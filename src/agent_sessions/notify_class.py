"""A bell row's TYPE and PRIORITY (#2745): two closed sets, decided from server facts only.

Every row says what kind of thing it is (``category``) and how much it asks of the operator
(``priority``). Both are fixed words a producer picks from the tables below when it writes the row
(`notifications.add(category=, priority=)`; the needs-you reconciliation sets them itself). They
are decided like the row's source (#2627, ``notify_source``): from which producer wrote the row and
from ids it already carries, **never** from a title, a reason or anything a model wrote.

A row written before these fields existed is classified when it is listed, by :func:`derive`: a
pure function over the row's own server-written fields (its flags, its action-id family, its
dispatch tag, its source kind). It reads no store, so classifying the whole ring is linear and adds
no read to the polled listing. What it cannot place is ``system`` / ``info``: a filter only ever
narrows, so an unplaced row is still on the default (All) list.

Neither field identifies anything: they are in no dedupe key, episode key, tag or push text.
"""

from __future__ import annotations

#: What kind of thing a row is. The bell draws an icon and a word for each.
CATEGORIES = (
    "needs_you",  # an agent waits for the operator (a choice, an approval, an answer, a look)
    "limit",  # an agent's plan or token quota is used up or nearly
    "shared",  # a paired instance: a share, a suggestion, an access request, a decision, a note
    "mission",  # a mission asks, holds a rework round, or could not start a step
    "automation",  # an automation, workflow or webhook run
    "hq",  # an HQ task finished; a session asks to call back
    "system",  # an agent update failed; a catalog or feed alert
    "auto_sent",  # mission control sent a message itself, without review
)
#: How much it asks of the operator. ``act``: something waits on them. ``problem``: something
#: failed, stopped or ran out. ``info``: for their information.
PRIORITIES = ("act", "problem", "info")

#: What an unplaced row is.
UNKNOWN = ("system", "info")


def checked(category: object, priority: object) -> tuple[str, str] | None:
    """A producer's pair as it is stored, or ``None`` when either word is outside its set."""
    if category in CATEGORIES and priority in PRIORITIES:
        return str(category), str(priority)
    return None


# ---- the producers' table ---------------------------------------------------------------------
#
# One entry per producer decision, named where the producer calls `add`, so a reader of either
# side finds the other. The legacy derivation below reproduces the same answers from the ids.

NEEDS_YOU = ("needs_you", "act")
ESCALATION = ("needs_you", "act")
MISSION_ACT = ("mission", "act")
MISSION_PROBLEM = ("mission", "problem")
MISSION_INFO = ("mission", "info")
LIMIT_USED_UP = ("limit", "problem")
LIMIT_NEAR = ("limit", "info")
SHARED_ACT = ("shared", "act")
SHARED_INFO = ("shared", "info")
AUTOMATION_PROBLEM = ("automation", "problem")
AUTOMATION_INFO = ("automation", "info")
HQ_ACT = ("hq", "act")
HQ_INFO = ("hq", "info")
HQ_PROBLEM = ("hq", "problem")
SYSTEM_PROBLEM = ("system", "problem")
AUTO_SENT = ("auto_sent", "info")

#: A paired instance's notices: these wait on the operator; every other one informs.
_SHARED_ACT_PREFIXES = ("peer-suggestion:", "peer-access:", "peer-remote-decision:")
#: The federation's notice families (`federation/notices.py`).
_SHARED_PREFIXES = ("peer-suggestion:", "peer-access:", "peer-note:", "peer-left:", "peer-remote-")


def derive(row: dict) -> tuple[str, str]:
    """A row's pair from its own server-written fields. Pure: no store is read.

    Used for rows written before the fields existed and for HQ dispatch snapshots that carry none.
    The order matters: the flags a producer sets win over the id family, and the id family over
    the dispatch tag and the source kind."""
    if row.get("needs_you") is True:
        return NEEDS_YOU
    if row.get("auto_direction") is True:
        return AUTO_SENT
    aid = str(row.get("action_id") or "")
    if aid.startswith(_SHARED_PREFIXES):
        return SHARED_ACT if aid.startswith(_SHARED_ACT_PREFIXES) else SHARED_INFO
    if aid.startswith("voicecb:"):
        return HQ_ACT
    if aid.startswith("hq-pause:"):
        return HQ_PROBLEM  # HQ paused itself (`hq_safeguards`): it acts again only once resumed
    if aid.startswith(("hq-turn:", "hq-initiative-cap:", "hq-digest:")):
        return HQ_INFO
    if aid.startswith(("feed-alert:", "agent-update-failed:")):
        return SYSTEM_PROBLEM
    if aid.startswith("webhook:"):
        return AUTOMATION_PROBLEM if aid.endswith(":lost") else AUTOMATION_INFO
    if aid.startswith("workflow:"):
        return AUTOMATION_INFO if aid.split(":")[2:3] == ["finished"] else AUTOMATION_PROBLEM
    if aid.startswith(("automation:", "automsg:")):
        return AUTOMATION_INFO if aid.startswith("automsg:") else AUTOMATION_PROBLEM
    if aid.startswith("mission-refusal:"):
        return MISSION_PROBLEM
    if aid.startswith(("mission-rework:", "mission-rework-blocked:")):
        return MISSION_ACT
    if row.get("escalation") is True:
        # The mission supervisor's escalation says so in its fixed reason; every other escalation
        # is the orchestrator's, about a session that waits on the operator.
        return MISSION_ACT if row.get("reason") == "mission supervisor" else ESCALATION
    dispatch = str(row.get("dispatch") or "")
    if dispatch:
        return derive_dispatch(dispatch)
    src = row.get("source")
    kind = src.get("kind") if isinstance(src, dict) else None
    if kind == "mission":
        return MISSION_INFO
    if kind in ("workflow", "automation"):
        return AUTOMATION_INFO
    if kind == "instance":
        return SHARED_INFO
    if kind == "hq":
        return HQ_INFO
    return UNKNOWN


def derive_dispatch(tag: str) -> tuple[str, str]:
    """A pair from a dispatch tag alone (an HQ snapshot member whose snapshot carries none)."""
    if tag.startswith("needs-you:"):
        return NEEDS_YOU
    if tag.startswith("escalation:"):
        return MISSION_ACT
    if tag.startswith("automsg:"):
        return AUTOMATION_INFO
    if tag.startswith("automation:"):
        return AUTOMATION_PROBLEM
    if tag.startswith(("hq-own:", "hq-digest:")):
        return HQ_INFO  # a turn HQ started itself, or its daily digest (#2726)
    if tag.startswith("wf:"):
        # A workflow notice (#2801): `wf:<workflow>:<what>:<run>`; a finished run informs.
        return AUTOMATION_INFO if tag.split(":")[2:3] == ["finished"] else AUTOMATION_PROBLEM
    return UNKNOWN


def of(row: dict) -> tuple[str, str]:
    """The pair a listing shows: the stored one when it is valid, else :func:`derive`."""
    return checked(row.get("category"), row.get("priority")) or derive(row)
