"""gemini-cli engine provider (split out of the single-file ``engines.py``, #265 S1)."""

from __future__ import annotations

import dataclasses
import json
from pathlib import Path

from .. import metadata as _metadata
from ..scanner import Session, derive_created_at
from . import base


def _gemini_text(content) -> str:
    """First text chunk of a gemini message ``content`` (list of ``{"text": …}`` parts,
    or a bare string)."""
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        for item in content:
            if isinstance(item, dict) and item.get("text"):
                return str(item["text"]).strip()
    return ""


def _one_row_per_session(rows: list[Session]) -> list[Session]:
    """One row per ``sessionId``. Resuming a gemini chat writes another
    ``session-<ts>-<short>.jsonl`` that holds only a header with the same ``sessionId``, so one
    session can have several files. The merged row keeps the oldest file's cwd and creation time,
    the first user message found in any of its files (oldest first), and the newest activity."""
    merged: dict[str, Session] = {}
    for r in sorted(rows, key=lambda r: (r.created_at, r.last_mtime)):
        prev = merged.get(r.uuid)
        if prev is None:
            merged[r.uuid] = r
            continue
        merged[r.uuid] = dataclasses.replace(
            prev,
            last_mtime=max(prev.last_mtime, r.last_mtime),
            first_user_message=prev.first_user_message or r.first_user_message,
        )
    return list(merged.values())


class GeminiProvider:
    """gemini-cli: chat logs under ``~/.gemini/tmp/<project>/chats/
    session-<iso-ts>-<short>.jsonl``, resumed via ``gemini --resume <uuid>``.

    File-based like Claude/codex (not a DB). Each chat file opens with a ``kind:"main"``
    header record carrying the full ``sessionId`` (a UUID) + ``projectHash``; subsequent
    records are messages (``type:"user"`` with ``content:[{"text":…}]``). The launch
    cwd is resolved from ``projectHash`` via ``tmp/project-map.json`` — that's also gemini's
    own resume scoping (``--resume`` searches the cwd's project chats dir), so launching in
    the session's real cwd makes ``--resume <uuid>`` find it. **Read-only + fail-soft**: a
    parse/IO error or an unmappable project skips that file, never the whole list. Archive
    is not a gemini concept, so it rides the engine-agnostic sidecar (like codex/opencode).
    """

    engine_id = "gemini"
    id_pattern = base._GEMINI_UUID_RE

    def store_present(self) -> bool:
        """Does this engine's store exist? Presence of the BINARY is the provider's question
        (its provenance-checked entrypoint, #853 §2b) — never a PATH lookup here."""
        return base._gemini_tmp_dir().is_dir()

    def is_present(self) -> bool:
        """Kind-level presence is the STORE only. Whether the binary is there is the owning
        provider's question, answered through provenance — never a PATH lookup (#853 §2b)."""
        return self.store_present()

    def _project_map(self) -> dict[str, str]:
        """``projectHash -> cwd`` from ``tmp/project-map.json`` (best-effort, fail-soft)."""
        try:
            data = json.loads((base._gemini_tmp_dir() / "project-map.json").read_text())
        except (OSError, json.JSONDecodeError):
            return {}
        return {k: v for k, v in data.items() if isinstance(k, str) and isinstance(v, str)}

    def _project_map_checked(self) -> dict[str, str]:
        """:meth:`_project_map`, but RAISING when the map cannot be read or parsed.

        It is AUXILIARY and read once, and every row's cwd comes from it — so a swallowed failure
        gives every chat an empty cwd, drops all of them, and an unreadable map becomes "no gemini
        sessions" (review 4915/4919, finding 4). Absence is still a real empty; a map that exists
        and cannot be read or parsed is not.
        """
        try:
            text = (base._gemini_tmp_dir() / "project-map.json").read_text()
        except FileNotFoundError:
            return {}
        data = json.loads(text)
        return {k: v for k, v in data.items() if isinstance(k, str) and isinstance(v, str)}

    def _read(self, path: Path, *, checked: bool = False) -> tuple[str, str, str] | None:
        """``(session_id, project_hash, first_user_message)`` from one chat file, single
        pass, best-effort. None if the header carries no usable ``sessionId``.

        ``checked`` selects the failure policy, never the parse: the sidebar wants a bad file to
        cost only its own row, while a measurement authorising deletion must not read an
        unreadable chat as "no usable sessionId" (review 4951, P2)."""
        sid = phash = first_user = ""
        try:
            with path.open(encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        rec = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(rec, dict):
                        continue
                    if not sid and isinstance(rec.get("sessionId"), str):
                        sid = rec["sessionId"]
                        phash = rec.get("projectHash") or phash
                    if not first_user and rec.get("type") == "user":
                        first_user = _gemini_text(rec.get("content"))
                    if sid and first_user:
                        break
        except OSError:
            if checked:
                raise
            return None
        return (sid, phash, first_user) if self.id_pattern.match(sid) else None

    def _row(self, path: Path, pmap: dict[str, str], *, checked: bool = False) -> Session | None:
        """One row from one chat file, or ``None`` when it is not listable. Shared by ``scan`` and
        ``scan_checked`` so neither can disagree with the other about what a row contains.

        ``checked`` propagates a failed READ instead of turning it into a missing row — both the
        chat file and its ``stat`` — so ``checked_rows`` can name it (review 4951, P2)."""
        meta = self._read(path, checked=checked)
        if meta is None:
            return None
        sid, phash, first_user = meta
        cwd = pmap.get(phash, "")
        # cwd is the launch dir + open-path allowlist key + gemini's own resume
        # scope. No mapping -> no usable cwd -> skip (like codex), never a bogus row.
        if not cwd:
            return None
        try:
            st = path.stat()
        except OSError:
            if checked:
                raise
            return None
        return Session(
            engine=self.engine_id,
            uuid=sid,
            cwd=cwd,
            last_mtime=st.st_mtime,
            first_user_message=first_user,
            archived=False,
            created_at=derive_created_at(path, st),
        )

    def scan(self) -> list[Session]:
        root = base._gemini_tmp_dir()
        out: list[Session] = []
        try:
            files = list(root.glob("*/chats/session-*.jsonl"))
        except OSError:
            return out
        pmap = self._project_map()
        for path in files:
            row = self._row(path, pmap)
            if row is not None:
                out.append(row)
        return _one_row_per_session(out)

    def lookup(self, native_id: str) -> Session | None:
        """This one session, read fresh (#2821): gemini's OWN store only, never a walk of every
        engine. A chat file is named by its time, not by its session id, so the id is known only
        after reading each file's head; this reads gemini's chats exactly as ``scan`` does and keeps
        the one row — the same rows and the same one-row-per-session rule, so it is exactly the row
        ``scan`` would return for it."""
        return next((s for s in self.scan() if s.uuid == native_id), None)

    def scan_checked(self) -> tuple[list[Session], list[str]]:
        """``scan()``'s rows, plus a line for each chat file that could not be READ (#993).

        ``glob`` above swallows a permission error on any project or ``chats`` directory and simply
        yields fewer files; worse, ``_read`` turns an unreadable file into ``None``, which is
        indistinguishable from a chat with no usable ``sessionId``. Both become "nothing archived"
        for a measurement that authorises deletion. Here the directory raises and the file is named,
        while every chat that read cleanly is kept.
        """
        paths = [
            Path(e.path)
            for e in base.scandir_checked(base._gemini_tmp_dir(), recurse=True)
            if e.is_file(follow_symlinks=False)
            and e.name.startswith("session-")
            and e.name.endswith(".jsonl")
            and Path(e.path).parent.name == "chats"
        ]
        pmap = self._project_map_checked()
        rows, problems = base.checked_rows(
            sorted(paths), lambda p: self._row(p, pmap, checked=True), engine_id=self.engine_id
        )
        return _one_row_per_session(rows), problems

    def archive(self, native_id):
        # gemini chat logs stay read-only; archive flag rides the engine-agnostic sidecar.
        _metadata.patch(f"{self.engine_id}:{native_id}", archived=True)

    def unarchive(self, native_id):
        _metadata.patch(f"{self.engine_id}:{native_id}", archived=False)
