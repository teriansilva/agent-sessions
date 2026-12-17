"""Both launch brokers resolve each project from one fresh metadata index (#2680)."""

import json
import uuid

import pytest

from agent_sessions import memory, metadata, projects, secrets_broker


@pytest.mark.parametrize("lookup", [memory._project_for, secrets_broker.project_for])
def test_one_fresh_index_per_lookup_even_after_reconciliation(tmp_home, monkeypatch, lookup):
    cwd = str(tmp_home / "repo")
    folder = projects.Project("folder", "Folder owner", folders=(cwd,))
    assigned = projects.Project("assigned", "Explicit assignment")
    entities = {p.id: p for p in (folder, assigned)}
    monkeypatch.setattr(projects, "load", lambda: entities)
    physical = f"codex:new-{uuid.uuid4()}"
    logical = f"codex:{uuid.uuid4()}"
    metadata.patch(physical, project_id=assigned.id)
    metadata.set_alias(physical, logical)

    builds = []
    build = metadata._index_from_raw

    def counted(raw, **kwargs):
        builds.append(len(raw))
        return build(raw, **kwargs)

    monkeypatch.setattr(metadata, "_index_from_raw", counted)

    def check(expected):
        builds.clear()
        assert lookup(logical, cwd) == expected
        assert builds == [1]  # The single typed decode must cover just the requested row.

    check(assigned.id)  # Only the physical key has a sidecar.
    metadata.set_alias(physical, f"codex:{uuid.uuid4()}")
    check(folder.id)  # The old alias no longer confers the assignment.
    metadata.set_alias(physical, logical)
    check(assigned.id)
    metadata.patch(physical, project_id="")
    check(folder.id)  # A reassignment must take effect at the very next call.
    metadata.patch(physical, project_id=assigned.id)
    metadata.patch(logical, title="Display name only")
    check(folder.id)  # The logical row now wins, even without an explicit assignment.
    del entities[folder.id]
    check(None)  # An implicit folder never grants a project identity on its own.


def test_resolved_read_matches_the_full_index_for_legacy_and_malformed_rows(tmp_path):
    legacy = str(uuid.uuid4())
    logical = f"codex:{uuid.uuid4()}"
    physical = f"codex:new-{uuid.uuid4()}"
    path = tmp_path / "metadata.json"
    path.write_text(
        json.dumps(
            {
                legacy: {"project_id": "older", "project_alias": "Legacy"},
                logical: "malformed",
                physical: {"project_id": "assigned"},
                "__aliases__": {physical: logical, "damaged": []},
            }
        )
    )
    for key in (logical, physical, f"claude:{legacy}", f"codex:{uuid.uuid4()}"):
        assert metadata.get_resolved(key, path) == metadata.get(
            metadata.resolve_key(key, path), path
        )
