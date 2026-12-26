"""Which workflow a published artifact came from (#2626: the Artifacts list).

Nothing is stored for this. An artifact records the session that published it; the automations
store records, for every session an automation launched, which automation that was
(``automation_origins``, never pruned); a workflow records its automation. So the source of a whole
page is two reads, whatever the page holds: the origins of the page's session keys, and the
installed workflows. No read per row.
"""

from __future__ import annotations

from .. import automations_store
from . import store


class SourceUnknown(Exception):
    """The stores that say where a report came from could not be read."""


def _workflows() -> dict[str, dict]:
    """``automation id -> {id, title}`` for every installed workflow that has its automation."""
    try:
        rows = store.list_installed()
    except Exception as e:  # noqa: BLE001 — any store fault is the same answer here
        raise SourceUnknown() from e
    return {
        w["automation_id"]: {"id": w["id"], "title": str(w["title"] or "")[:200]}
        for w in rows
        if w["automation_id"]
    }


def annotate(items: list[dict], owners: dict[str, tuple[str, str]]) -> None:
    """Set ``workflow`` (``{id, title}`` or ``None``) on each item of one page, in ONE batch.
    ``owners`` is ``artifact id -> its session keys`` (`artifact_store.list_artifacts`). A store
    that cannot be read leaves every row without a workflow: a source line is never worth failing
    the list over."""
    for item in items:
        item["workflow"] = None
    keys = [k for pair in owners.values() for k in pair if k]
    if not keys:
        return
    launched = automations_store.launchers_of(keys)
    if not launched:
        return
    try:
        workflows = _workflows()
    except SourceUnknown:
        return
    for item in items:
        for key in owners.get(item["id"], ()):
            wf = workflows.get(launched.get(key, ""))
            if wf is not None:
                item["workflow"] = wf
                break


def workflow_sessions() -> list[str]:
    """Every session key a workflow's run launched: what the list's source filter selects on
    (``made_by`` for "from workflows", ``not_made_by`` for "from sessions"). Two reads. Raises
    :class:`SourceUnknown` rather than answer a filter with a guess."""
    workflows = _workflows()
    launched = automations_store.launched_by(list(workflows))
    if launched is None:
        raise SourceUnknown()
    return list(launched)
