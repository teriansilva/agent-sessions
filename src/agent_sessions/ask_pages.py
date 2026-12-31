"""One list a tool of HQ's answers, in parts (#3008).

A tool result past `ask_orchestrator.TOOL_RESULT_MAX` is refused whole, so a list of any length
answers as many rows as fit and says where the next part starts."""

from __future__ import annotations

import json

#: Characters of one part's rows: well inside the tool result's limit, with room for what an
#: answer says beside its rows.
PART_CHARS_MAX = 30_000

FROM = {"from": {"type": "integer", "description": "the next_from of the answer before"}}


def start(args: dict) -> int | None:
    """Where the part begins (0 without ``from``), or None when it isn't a place in a list."""
    at = args.get("from")
    if at is None:
        return 0
    return at if isinstance(at, int) and not isinstance(at, bool) and at >= 0 else None


class Part:
    """The rows of one part. ``add`` answers False when the row belongs to the next one; the first
    row always fits, so every part moves on."""

    def __init__(self, at: int, total: int) -> None:
        self.at, self.total = at, total
        self.rows: list[dict] = []
        self.used = 0

    def reserve(self, beside: object) -> None:
        """Keep room for something as long as the rows that the answer says beside them."""
        self.used += len(json.dumps(beside, ensure_ascii=False))

    def add(self, row: dict) -> bool:
        size = len(json.dumps(row, ensure_ascii=False)) + 2
        if self.rows and self.used + size > PART_CHARS_MAX:
            return False
        self.rows.append(row)
        self.used += size
        return True

    def more(self, seen: int | None = None) -> dict:
        """``next_from`` and the whole count when something is left. ``seen``: items of the list
        gone through, where that is not the number of rows."""
        after = self.at + (len(self.rows) if seen is None else seen)
        return {"next_from": after, "total": self.total} if after < self.total else {}
