"""Variable names up to 64 characters (#2511): one definition, every surface agrees.

What this pins, at the boundary (1 / 32 / 33 / 64 accepted, 65 and a bad grammar refused):

* the store creates plain **and** secret variables, and a long-name secret still decrypts after a
  fresh read of the store (the name is the AES-GCM AAD);
* ``{{name}}`` expands in a template send, and the masked text never carries the secret;
* a playbook declares the variable, uses it as a connection credential and as
  ``{{secret_path:name}}``;
* an automation's template ``values`` key, an MCP server's variable reference, HQ's secret capture
  and the ``secret_path`` broker all take the same names;
* a share bundle carrying a 33–64 character name, read by an OLDER build (pinned: the 32-character
  validator), is refused explicitly and imports nothing.
"""

from __future__ import annotations

import re

import pytest

from agent_sessions import (
    ask_secrets,
    automations,
    mcp_registry,
    secrets_broker,
    template_secrets,
    template_send,
    template_vars,
    templates,
    variable_names,
)
from agent_sessions.playbooks import loader, store
from agent_sessions.playbooks.errors import PlaybookFormatError

ACCEPTED = [1, 32, 33, 64]
SECRET = "long-name-secret-value-0042"  # noqa: S105 — test fixture value


def _name(n: int) -> str:
    return ("v" + "a" * 63)[:n] if n <= 64 else "v" + "a" * (n - 1)


NAME_64 = _name(64)
NAME_65 = _name(65)
BAD_GRAMMAR = ["Upper", "1lead", "has-dash", "_lead", "a b", "name\n"]


@pytest.fixture(autouse=True)
def _fresh_redaction():
    template_secrets._reset_for_tests()
    yield
    template_secrets._reset_for_tests()


def test_one_definition_derives_the_shape():
    assert variable_names.VARIABLE_NAME_MAX == 64
    assert template_vars.LIMITS["name_max"] == 64
    assert templates.FIELD_NAME_RE is variable_names.VARIABLE_NAME_RE
    assert template_send.FIELD_TOKEN_RE is variable_names.FIELD_TOKEN_RE
    for n in ACCEPTED:
        assert variable_names.VARIABLE_NAME_RE.fullmatch(_name(n))
        assert variable_names.FIELD_TOKEN_RE.fullmatch("{{" + _name(n) + "}}")
        assert variable_names.SECRET_PATH_TOKEN_RE.fullmatch("{{secret_path:" + _name(n) + "}}")
    assert not variable_names.VARIABLE_NAME_RE.fullmatch(NAME_65)
    assert not variable_names.FIELD_TOKEN_RE.fullmatch("{{" + NAME_65 + "}}")
    for bad in BAD_GRAMMAR:
        assert not variable_names.VARIABLE_NAME_RE.fullmatch(bad)


# ---- the store ------------------------------------------------------------------------------


@pytest.mark.parametrize("n", ACCEPTED)
def test_the_store_creates_plain_and_secret_variables_up_to_64(tmp_home, n):
    name = _name(n)
    template_vars.create_variable({"name": name, "value": "plain"})
    template_vars.create_variable({"name": f"s{name[1:]}", "kind": "secret", "value": SECRET})
    assert template_vars.values()[name] == "plain"
    assert template_vars.secret_values()[f"s{name[1:]}"] == SECRET


@pytest.mark.parametrize("bad", [NAME_65, *BAD_GRAMMAR])
def test_the_store_refuses_65_and_a_bad_grammar(tmp_home, bad):
    with pytest.raises(template_vars.VariableError, match="max 64 characters"):
        template_vars.create_variable({"name": bad, "value": "x"})


def test_a_long_name_secret_decrypts_after_a_fresh_read_and_never_leaves_in_a_listing(tmp_home):
    template_vars.create_variable({"name": NAME_64, "kind": "secret", "value": SECRET})
    template_secrets._reset_for_tests()  # what a restart forgets: the cached key and redactions
    assert template_vars.secret_values() == {NAME_64: SECRET}
    assert SECRET in template_secrets.redaction_values()
    assert SECRET not in repr(template_vars.list_variables())


# ---- template send --------------------------------------------------------------------------


def test_a_64_character_token_expands_and_the_masked_text_keeps_the_secret_out(tmp_home):
    plain, secret = NAME_64, "s" + NAME_64[1:]
    template_vars.create_variable({"name": plain, "value": "staging.test"})
    template_vars.create_variable({"name": secret, "kind": "secret", "value": SECRET})
    tpl = templates.create_template(
        {
            "name": "Long names",
            "body": f"Deploy to {{{{{plain}}}}} with {{{{{secret}}}}}.",
            "fields": [
                {"name": plain, "source": "library"},
                {"name": secret, "source": "library", "kind": "secret"},
            ],
        }
    )
    out = template_send.render(
        tpl,
        {},
        library=template_vars.values(),
        secrets=template_vars.secret_values(),
        secret_state=template_vars.secret_state(),
    )
    assert out.text == f"Deploy to staging.test with {SECRET}."
    assert SECRET not in out.masked and template_send.mask(secret) in out.masked
    assert "staging.test" in out.masked


def test_a_65_character_field_is_refused_by_the_template_store(tmp_home):
    with pytest.raises(templates.TemplateError, match="max 64 characters"):
        templates.create_template({"name": "Too long", "body": "x", "fields": [{"name": NAME_65}]})


# ---- playbooks ------------------------------------------------------------------------------


def _playbook(var: str) -> dict:
    from test_playbook_review import files

    contents = files(3)
    manifest = contents["playbook.toml"]
    contents["playbook.toml"] = manifest.replace('name = "token"', f'name = "{var}"')
    contents["template/RULES.md"] = f"Check {{{{endpoint}}}}. Token: {{{{secret_path:{var}}}}}.\n"
    return contents


def _validate(contents: dict) -> None:
    loader.validate_named(store.tree_from_files(contents), "review-demo")


@pytest.mark.parametrize("n", ACCEPTED)
def test_a_playbook_declares_and_references_a_variable_up_to_64(n):
    _validate(_playbook(_name(n)))


def test_a_playbook_refuses_a_65_character_variable():
    with pytest.raises(PlaybookFormatError):
        _validate(_playbook(NAME_65))


# ---- automations, MCP, HQ secret capture, the secret_path broker -----------------------------


@pytest.mark.parametrize("n", ACCEPTED)
def test_an_automation_template_value_key_takes_a_name_up_to_64(n):
    out = automations.validate_message({"template_id": "t1", "values": {_name(n): "x"}}, "m")
    assert out["values"] == {_name(n): "x"}


@pytest.mark.parametrize("bad", [NAME_65, "name\n"])
def test_an_automation_template_value_key_refuses_65_and_a_trailing_newline(bad):
    with pytest.raises(automations.AutomationError, match="is not a field name"):
        automations.validate_message({"template_id": "t1", "values": {bad: "x"}}, "m")


def test_mcp_and_hq_secret_capture_follow_the_same_rule():
    for n in ACCEPTED:
        assert mcp_registry.VARIABLE_RE.fullmatch(_name(n))
        assert ask_secrets.secret_name(_name(n)) == _name(n)
    assert not mcp_registry.VARIABLE_RE.fullmatch(NAME_65)
    for bad in (NAME_65, "name\n"):
        with pytest.raises(Exception, match=r"up to 64"):
            ask_secrets.secret_name(bad)


def test_the_secret_path_broker_takes_a_64_character_name_and_refuses_65(tmp_home):
    # An unknown capability is refused AFTER the name check; a bad name never reaches it.
    assert secrets_broker.handle("not-a-token", "path", NAME_64)["error"] != "bad_request"
    assert secrets_broker.handle("not-a-token", "path", NAME_65) == {
        "ok": False,
        "error": "bad_request",
    }


# ---- an older build reading a share bundle ---------------------------------------------------


OLD_NAME_RE = re.compile(r"[a-z][a-z0-9_]{0,31}")
OLD_TOKEN_RE = re.compile(r"\{\{([a-z][a-z0-9_]{0,31})\}\}")


def test_an_older_reader_refuses_a_long_name_bundle_explicitly_and_imports_nothing(
    tmp_path, monkeypatch
):
    import test_share_templates as share

    share._install(tmp_path / "one", monkeypatch)
    share._variable(NAME_64, value="https://api.example.test")
    tid = templates.create_template(
        {
            "name": "Long",
            "body": f"Go {{{{{NAME_64}}}}}.",
            "fields": [{"name": NAME_64, "source": "library"}],
        }
    )["id"]
    data = share._export(("template", tid))

    share._install(tmp_path / "two", monkeypatch)
    # The receiving build is pinned to the pre-#2511 rule everywhere a variable name is read.
    from agent_sessions.sharebundle import kinds, service

    monkeypatch.setattr(kinds, "FIELD_NAME_RE", OLD_NAME_RE)
    monkeypatch.setattr(templates, "FIELD_NAME_RE", OLD_NAME_RE)
    monkeypatch.setattr(template_send, "FIELD_TOKEN_RE", OLD_TOKEN_RE)

    refused: str | None = None
    try:
        preview = service.preview(data)
    except Exception as e:  # noqa: BLE001 — the old reader may refuse the whole bundle up front
        refused = str(e)
    else:
        statuses = {i["key"]: i["status"] for i in preview["items"]}
        assert statuses, preview
        # The bundle holds the template and its variable; the old reader refuses both.
        assert set(statuses.values()) == {"refused"}, statuses
        reasons = [i.get("reason") for i in preview["items"] if i["status"] == "refused"]
        assert all(reasons), preview
        refused = "; ".join(map(str, reasons))
        keys = [i["key"] for i in preview["items"] if i["status"] not in ("refused", "reused")]
        if keys:
            with pytest.raises(Exception):  # noqa: B017 — any refusal; nothing may land
                service.confirm(preview["token"], keys)
    assert refused
    assert templates.list_templates() == []
    assert NAME_64 not in {v["name"] for v in template_vars.list_variables()}
