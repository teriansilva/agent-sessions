"""Version-four variable identities and the retained upgrade snapshot (#1390).

IDs, the legacy identity ledger and values publish in ONE atomic document. Consumers
remain untouched; the ledger records scope/name/kind explicitly, including retired IDs.
The encryption identity remains the original scope/name, never the display label or ID.
No helper in this module decrypts a value or downgrades a store.
"""

from __future__ import annotations

import hashlib
import os
import re
import stat
from pathlib import Path
from uuid import uuid4

from .atomicjson import fsync_dir
from .error_text import said

ID_RE = re.compile(r"[0-9a-f]{32}")
IDENTITY_KEYS = frozenset({"id", "scope", "project_id", "name", "kind"})
DOCUMENT_KEYS = frozenset({"version", "variables", "identities", "collections"})
COLLECTIONS_MAX = 100
IDENTITIES_MAX = 32_000


class IdentityError(ValueError):
    """The identity ledger is incomplete or inconsistent; refuse use and publication."""


def new_id() -> str:
    return uuid4().hex


def identity(record: dict) -> dict:
    return {key: record[key] for key in IDENTITY_KEYS}


def validate_id(value: object) -> str:
    if not isinstance(value, str) or not ID_RE.fullmatch(value):
        raise IdentityError(
            said(
                "a variable ID must be 32 lowercase hexadecimal characters",
                "errorsLibrary.identity.variableIdLowercaseHexadecimal",
            )
        )
    return value


def validate(doc: dict, records: list[dict]) -> list[dict]:
    """Require every live record's immutable identity to match its durable ledger entry."""
    if set(doc) != DOCUMENT_KEYS or not isinstance(doc.get("identities"), list):
        raise IdentityError(
            said(
                "the variable identity ledger is missing or has unknown metadata",
                "errorsLibrary.identity.variableIdentityLedgerMissing",
            )
        )
    ledger = doc["identities"]
    if len(ledger) > IDENTITIES_MAX:
        raise IdentityError(
            said(
                "the variable identity ledger is full",
                "errorsLibrary.identity.variableIdentityLedgerFull",
            )
        )
    by_id: dict[str, dict] = {}
    # Retired entries still validate completely; they are never silently repaired from a
    # same-name record. Imports are deferred to avoid the store/format import cycle.
    from . import template_vars as store

    for entry in ledger:
        if not isinstance(entry, dict) or set(entry) != IDENTITY_KEYS:
            raise IdentityError(
                said(
                    "an unreadable variable identity remains unresolved",
                    "errorsLibrary.identity.unreadableVariableIdentityRemains",
                )
            )
        vid = validate_id(entry["id"])
        if vid in by_id:
            raise IdentityError(
                said(
                    "a duplicate variable ID remains unresolved",
                    "errorsLibrary.identity.duplicateVariableIdRemains",
                )
            )
        try:
            store._name(entry["name"])
            if entry["kind"] not in store.KINDS:
                raise store.VariableError("invalid kind")
            store._coerce_scope(entry, 4)
        except store.VariableError as exc:
            raise IdentityError(
                said(
                    "an unreadable variable identity remains unresolved",
                    "errorsLibrary.identity.unreadableVariableIdentityRemains",
                )
            ) from exc
        by_id[vid] = entry
    live_ids = set()
    for record in records:
        vid = validate_id(record.get("id"))
        if vid in live_ids or by_id.get(vid) != identity(record):
            raise IdentityError(
                said(
                    "a variable's immutable identity does not match its ledger",
                    "errorsLibrary.identity.variableImmutableIdentity",
                )
            )
        live_ids.add(vid)
    collections = doc.get("collections")
    if not isinstance(collections, list) or len(collections) > COLLECTIONS_MAX:
        raise IdentityError(
            said(
                "the variable collections inventory is unreadable",
                "errorsLibrary.identity.variableCollectionsInventoryUnreadable",
            )
        )
    collection_ids: set[str] = set()
    labels: set[str] = set()
    globals_ = {r["id"] for r in records if r["scope"] == "global"}
    for collection in collections:
        if not isinstance(collection, dict) or set(collection) != {
            "id",
            "name",
            "variable_ids",
            "created_at",
            "updated_at",
        }:
            raise IdentityError(
                said(
                    "a variable collection has unknown or missing metadata",
                    "errorsLibrary.identity.variableCollectionUnknownMissing",
                )
            )
        cid = validate_id(collection["id"])
        try:
            label = store.tstore._text(collection, "name", max_len=80, required=True)
            store.tstore._number(collection["created_at"], "created_at")
            store.tstore._number(collection["updated_at"], "updated_at")
        except store.VariableError as exc:
            raise IdentityError(
                said(
                    "a variable collection is unreadable",
                    "errorsLibrary.identity.variableCollectionUnreadable",
                )
            ) from exc
        members = collection["variable_ids"]
        if not isinstance(members, list) or any(not isinstance(v, str) for v in members):
            raise IdentityError(
                said(
                    "collection membership must contain variable IDs",
                    "errorsLibrary.identity.collectionMembershipContainVariable",
                )
            )
        if len(set(members)) != len(members) or not set(members) <= globals_:
            raise IdentityError(
                said(
                    "a collection contains duplicate or missing variable IDs",
                    "errorsLibrary.identity.collectionContainsDuplicateMissing",
                )
            )
        if cid in collection_ids or label.casefold() in labels:
            raise IdentityError(
                said(
                    "a collection's ID and name must be unique",
                    "errorsLibrary.identity.collectionIdName",
                )
            )
        collection_ids.add(cid)
        labels.add(label.casefold())
    return ledger


def prepare(records: list[dict], original: dict) -> list[dict]:
    """Assign legacy IDs only inside the caller's authority fence and store lock."""
    if original.get("version", 0) >= 4:
        return list(validate(original, records))
    if set(original) - {"version", "variables"}:
        raise IdentityError(
            said(
                "the legacy variables store has unknown metadata; nothing was written",
                "errorsLibrary.identity.legacyVariablesStoreUnknown",
            )
        )
    for record in records:
        record["id"] = new_id()
        record["definition"] = {"value_type": "text"}
    return [identity(record) for record in records]


def publish_document(
    records: list[dict], ledger: list[dict], version: int, collections: list[dict]
) -> dict:
    """Append new identities; keep retired ones so deletion never makes an old ID reusable."""
    known = {entry["id"] for entry in ledger}
    out = list(ledger)
    for record in records:
        if record["id"] not in known:
            out.append(identity(record))
            known.add(record["id"])
    doc = {"version": version, "variables": records, "identities": out, "collections": collections}
    validate(doc, records)
    return doc


def retain_upgrade_backup(path: Path) -> Path:
    """Durably link the exact pre-upgrade bytes before publishing v4, never overwrite.

    A content-addressed name makes a retry after a crash idempotent. Symlinks and a
    mismatching pre-existing backup refuse the upgrade. A failed backup or directory
    flush propagates before the caller can replace the original store.
    """
    content = path.read_bytes()
    digest = hashlib.sha256(content).hexdigest()
    target = path.with_name(f"{path.name}.pre-v4-{digest}")
    if not stat.S_ISREG(path.lstat().st_mode):
        raise IdentityError(
            said(
                "the variable store must be a regular file before upgrade",
                "errorsLibrary.identity.variableStoreRegularFile",
            )
        )
    # Existing stores are private; tightening a legacy mode preserves its data and also
    # applies to the retained hard link. Never create a readable secret-bearing backup.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fchmod(fd, 0o600)
        os.fsync(fd)
        try:
            os.link(path, target, follow_symlinks=False)
        except FileExistsError:
            if not stat.S_ISREG(target.lstat().st_mode) or target.read_bytes() != content:
                raise IdentityError(
                    said(
                        "the retained variable backup does not match the store",
                        "errorsLibrary.identity.retainedVariableBackupDoes",
                    )
                ) from None
        backup_fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            os.fchmod(backup_fd, 0o600)
            os.fsync(backup_fd)
        finally:
            os.close(backup_fd)
        fsync_dir(path.parent)
    finally:
        os.close(fd)
    return target
