"""Bounded ID filters shared by the workflow and automation stores."""

from __future__ import annotations

import sqlite3
from collections.abc import Iterable, Iterator

ID_BATCH_SIZE = 500  # Below even SQLite's older default limit of 999 parameters.


def id_batches(
    con: sqlite3.Connection, ids: Iterable[str], *, reserved: int = 0
) -> Iterator[list[str]]:
    """Bind each ID once, leaving room for the query's other parameters."""
    size = min(ID_BATCH_SIZE, con.getlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER) - reserved)
    if size < 1:
        raise sqlite3.OperationalError("too many SQL variables")
    distinct = list(dict.fromkeys(ids))
    for start in range(0, len(distinct), size):
        yield distinct[start : start + size]
