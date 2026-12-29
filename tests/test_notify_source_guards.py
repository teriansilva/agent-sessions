"""The bell checks each derived name in full. Delivery checks it again."""

from unittest.mock import Mock

from agent_sessions import ask_store, notify_source, template_secrets
from agent_sessions.workflows import store


def _legacy_rows(monkeypatch, *titles):
    workflows = [
        {
            "id": f"{i:016x}",
            "automation_id": f"a{i}",
            "state": "removed" if i else "on",
            "title": title,
        }
        for i, title in enumerate(titles)
    ]
    monkeypatch.setattr(store, "sources_for", lambda *args, **kwargs: workflows)
    return [{"action_id": f"workflow:{w['id']}:done:r"} for w in workflows]


def test_unreadable_inventory_hides_only_derived_names_and_next_listing_recovers(monkeypatch):
    rows = _legacy_rows(monkeypatch, "Garden", "Field")
    rows.append({"source": notify_source.make("mission", "m", "Stored")})
    inventory = Mock(side_effect=[template_secrets.RedactionUnavailable("offline"), []])
    monkeypatch.setattr(template_secrets, "redaction_values", inventory)
    hidden = notify_source.project(rows)
    inventory.assert_called_once_with()
    assert [s["name"] for s in hidden] == ["", "", "Stored"]
    assert hidden[0]["link"] == "/workflows/0000000000000000"
    assert hidden[1]["gone"] and not hidden[1]["link"]
    recovered = notify_source.project(rows)
    assert [s["name"] for s in recovered] == ["Garden", "Field", "Stored"]
    assert hidden == [{**s, "name": ""} for s in recovered[:2]] + [recovered[2]]


def test_one_failed_guard_or_unsafe_name_does_not_affect_other_rows(monkeypatch):
    secret = "orchard lantern"
    rows = _legacy_rows(
        monkeypatch, "Garden", "Watch password=hunter2 prices", "x" * 75 + secret, "Field"
    )
    monkeypatch.setattr(template_secrets, "redaction_values", lambda: [secret])
    guard = ask_store.guard_text

    def check(value, *args, **kwargs):
        if value == "Garden":
            raise ask_store.StoreRefused("unavailable")
        return guard(value, *args, **kwargs)

    monkeypatch.setattr(ask_store, "guard_text", check)
    projected = notify_source.project(rows)
    assert [s["name"] for s in projected] == ["", "", "", "Field"]
    assert all(s["kind"] == "workflow" and s["id"] == f"{i:016x}" for i, s in enumerate(projected))


def test_later_list_single_resolution_and_delivery_see_new_redactions(monkeypatch):
    rows = _legacy_rows(monkeypatch, "Orchard lantern", "Watch password=hunter2 prices")
    first, shaped = notify_source.project(rows)
    assert first["name"] == "Orchard lantern" and not shaped["name"]
    template_secrets.register_typed(["Orchard lantern"])
    assert not notify_source.project(rows)[0]["name"]
    assert not notify_source.resolve(**rows[0])["name"]
    row = {"source": first}
    assert notify_source.push_line(row) == "Workflow"
    assert notify_source.copy_label("Done", row, failed=False, cap=100) == "Done · Workflow"


def test_one_inventory_per_projection_still_guards_each_full_name(monkeypatch):
    titles = [f"Report {i}" for i in range(198)] + ["a" * 90] * 2
    rows = _legacy_rows(monkeypatch, *titles)
    inventory = Mock(return_value=[])
    guard = Mock(wraps=ask_store.guard_text)
    monkeypatch.setattr(template_secrets, "redaction_values", inventory)
    monkeypatch.setattr(ask_store, "guard_text", guard)
    sources = notify_source.project(rows)
    inventory.assert_called_once_with()
    assert [call.args[0] for call in guard.call_args_list] == titles
    assert [s["name"] for s in sources] == [t[: notify_source.NAME_MAX] for t in titles]


def test_nothing_to_guard_does_not_read_the_inventory(monkeypatch):
    inventory = Mock(return_value=[])
    monkeypatch.setattr(template_secrets, "redaction_values", inventory)
    assert notify_source.project([]) == []
    stored = {"source": notify_source.make("mission", "m", "Stored")}
    blank = _legacy_rows(monkeypatch, " \t ")
    sources = notify_source.project([stored, *blank, {"hq_conversation": "c"}])
    assert [s["name"] for s in sources] == ["Stored", "", ""]
    inventory.assert_not_called()
