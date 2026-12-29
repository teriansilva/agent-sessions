"""One display snapshot must preserve the complete list and detail responses (#2657)."""

import json
from pathlib import Path
from unittest.mock import Mock

import pytest

from agent_sessions import automation_blocks, automation_runner, template_vars, templates
from agent_sessions import automations as model
from agent_sessions import automations_store as store
from agent_sessions.routes import automations as routes
from test_automations import SECRET, Clock, _hourly, _made, _send_config
from test_templates import _put_upload


def _scheduled(template, **values):
    config = _hourly()
    config["name"] = template["name"]
    config["action"]["message"] = {"template_id": template["id"], "values": values}
    return _made(config)


@pytest.fixture
def approved(tmp_home, monkeypatch):
    # The next run, local dates, engine availability and library references stay fixed
    # for both reads. Use a send action, the one kind allowed to carry a library secret.
    monkeypatch.setattr(routes.time, "time", Clock(1_800_000_000.0))
    monkeypatch.setattr(model, "host_timezone", lambda: "UTC")
    monkeypatch.setattr(automation_runner, "target_state", lambda _engine: (True, ""))
    template_vars.create_variable({"name": "region", "kind": "text", "value": "west"})
    template_vars.create_variable({"name": "token", "kind": "secret", "value": SECRET})
    image = _put_upload(tmp_home, "20261006-133000-status.png")
    template = templates.create_template(
        {
            "name": "Report",
            "body": "Check {{service}} in {{region}} using {{token}}",
            "fields": [
                {"name": "service"},
                {"name": "region", "source": "library"},
                {"name": "token", "source": "library", "kind": "secret"},
            ],
            "images": [{"name": "Status", "path": str(image)}],
        }
    )
    return _scheduled(template, service="mail"), template


def _responses():
    listing = routes._list()
    details = {row["id"]: routes.public(store.get(row["id"])) for row in listing["automations"]}
    assert listing["automations"] == list(details.values())
    return listing, details


def _assert_same_display(monkeypatch):
    # Reference path: pins and previews use their ordinary, independent lookups.
    # Blocks also read the current library independently, without a prior row's cache.
    pins, preview, blocks = model.compute_pins, model.message_preview, automation_blocks.blocks_of
    with monkeypatch.context() as legacy:
        legacy.setattr(model, "compute_pins", lambda config, **kw: pins(config))
        legacy.setattr(model, "message_preview", lambda config, **kw: preview(config))
        legacy.setattr(automation_blocks, "blocks_of", lambda row, seen: blocks(row))
        getter = Mock(wraps=templates.get_template)
        legacy.setattr(templates, "get_template", getter)
        expected = routes._json(_responses()).body
        assert getter.call_count >= 4  # pins + preview, on the list and the detail
    with monkeypatch.context() as snapshot:
        snapshot.setattr(templates, "get_template", lambda tid: pytest.fail(f"re-read {tid}"))
        actual = _responses()
    body = routes._json(actual).body
    assert SECRET.encode() not in body
    assert body == expected
    return actual[1]


def test_complete_display_with_images_masked_library_fields_and_a_deleted_template(
    approved, monkeypatch
):
    aid, template = approved
    gone = templates.create_template({"name": "Gone", "body": "old"})
    missing = _scheduled(gone)
    templates.delete_template(gone["id"], gone["updated_at"])
    _made(_send_config(name="Plain text"), enabled=False)
    details = _assert_same_display(monkeypatch)
    row = details[aid]
    assert row["next_run"] and row["scope"] == row["consented_scope"]
    assert row["scope"]["template"] == model.template_digest(template)
    assert row["scope"]["template_library"] == {"region": "text", "token": "secret"}
    assert "Check mail in west using [secret: token]" in "\n".join(row["scope_lines"])
    assert details[missing]["blocks"][0]["missing"] is True
    assert "the template no longer exists" in "\n".join(details[missing]["scope_lines"])


@pytest.mark.parametrize("damage", ["missing", "unreadable", "malformed", "future"])
def test_empty_display_does_not_retry_or_rewrite_an_unusable_store(approved, monkeypatch, damage):
    aid, template = approved
    path = templates.store_path()
    if damage == "future":
        path.write_text(
            json.dumps({"version": templates.STORE_VERSION + 1, "templates": [template]})
        )
    elif damage == "malformed":
        path.write_text("{Invalid JSON")
    else:
        read_text = Path.read_text

        def unavailable(self, *args, **kwargs):
            if self == path:
                raise FileNotFoundError if damage == "missing" else PermissionError
            return read_text(self, *args, **kwargs)

        monkeypatch.setattr(Path, "read_text", unavailable)
    before = path.read_bytes()
    row = _assert_same_display(monkeypatch)[aid]
    assert row["scope"]["template"] is None
    assert row["blocks"][0]["missing"] is True
    assert row["pins"]["template"]["digest"] == model.template_digest(template)
    assert path.read_bytes() == before


def test_display_keeps_an_old_image_reference_but_a_write_still_checks_the_upload(
    approved, monkeypatch
):
    aid, template = approved
    Path(template["images"][0]["path"]).unlink()
    row = _assert_same_display(monkeypatch)[aid]
    assert row["scope"]["template"] == model.template_digest(template)
    editable = {k: template[k] for k in templates.EDITABLE_KEYS}
    with pytest.raises(templates.TemplateError, match="image does not exist"):
        templates.update_template(template["id"], editable, template["updated_at"])


def test_next_response_sees_the_edit_and_a_save_refuses_the_previous_consent(approved, monkeypatch):
    aid, template = approved
    old = _assert_same_display(monkeypatch)[aid]
    templates.update_template(
        template["id"],
        {
            "name": "Revised",
            "body": "Recheck {{service}} in {{region}} using {{token}}",
            "fields": template["fields"],
            "images": template["images"],
        },
        template["updated_at"],
    )
    new = _assert_same_display(monkeypatch)[aid]
    assert new["blocks"][0]["name"] == "Revised"
    assert "Recheck mail in west using [secret: token]" in "\n".join(new["scope_lines"])
    assert new["scope_digest"] != old["scope_digest"]
    assert new["consented_scope"] == old["scope"]
    with pytest.raises(model.AutomationError) as caught:
        routes._patch(
            aid,
            {"revision": old["revision"], "consent": True, "scope_digest": old["scope_digest"]},
        )
    assert caught.value.status == 409
    assert caught.value.extra["scope_digest"] == new["scope_digest"]
    assert store.get(aid)["consented_scope"] == old["scope"]
