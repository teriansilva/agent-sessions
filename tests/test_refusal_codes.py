"""Refusals a page acts on carry what was refused as data (#2933 MCP, #2934 plugins): the SPA
branches on the code, so their sentences follow the reader's language like every other refusal.
The English is the old wording, byte for byte, for HQ, a log and an older SPA's word match."""

from __future__ import annotations

import ast
import asyncio
import json
import uuid
from pathlib import Path

import pytest

from agent_sessions import api_errors, brand, error_text, i18n, mcp_gitsource, mcp_jobs, view_text
from agent_sessions import mcp_registry as reg
from agent_sessions.plugins import manager, probes, storage
from agent_sessions.routes import mcp as mcp_routes
from agent_sessions.routes import plugins as plugin_routes

SRC = Path(reg.__file__).parent


def _de(exc: BaseException) -> str:
    said = error_text.of(exc)
    assert said is not str(exc) and getattr(said, "id", None), "not a message"
    return str(view_text.render(said, "de"))


# ---- MCP (#2933) --------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("name", "servers", "code", "english"),
    [
        (
            "X",
            [],
            "name_invalid",
            "a name is lowercase letters, digits, - and _ (2–32, letter first)",
        ),
        ("battlelab_x", [], "name_reserved", None),
        ("nc", [{"name": "nc", "id": "other"}], "name_taken", "a server named nc exists"),
    ],
)
def test_a_name_refusal_names_what_it_refused_and_keeps_its_english(name, servers, code, english):
    with pytest.raises(reg.RegistryError) as e:
        reg._check_name(name, servers, None)
    if english is None:
        english = f"names starting with battlelab_ are {brand.current().name}'s own"
    assert str(e.value) == english
    assert e.value.refusal == code and e.value.concerns is None
    assert _de(e.value) != english


def test_the_refusal_rides_beside_the_words_on_the_route():
    e = reg.refused(
        reg.RegistryError(
            error_text.said(
                "no secret named nc_work in Variables",
                "errorsMcp.registry.secretUnknown",
                name="nc_work",
            )
        ),
        "secret_unknown",
        "nc_work",
    )
    body = json.loads(mcp_routes._error(e).body)
    assert body == {
        "detail": "no secret named nc_work in Variables",
        "code": "secret_unknown",
        "concerns": "nc_work",
    }
    plain = json.loads(mcp_routes._error(reg.RegistryError("at most 64 MCP servers")).body)
    assert plain == {"detail": "at most 64 MCP servers"}


def test_an_operation_names_its_refusal_only_when_there_is_one():
    op = mcp_jobs.Operation(id=str(uuid.uuid4()), server="", kind="resolve")
    assert "code" not in op.view()
    op.code = "no_published_release"
    assert op.view()["code"] == "no_published_release"


def test_an_unpublished_release_keeps_its_english_and_its_old_code():
    source = {"kind": "npm", "package": "a", "version": "1.0.0"}
    e = mcp_gitsource._unpublished(source, {"repository": "r"})
    assert str(e) == (
        f"npm has no published release a 1.0.0. {brand.current().name} installs only a published "
        "release and never builds one from the repository's code, so nothing was registered"
    )
    assert (e.code, e.refusal, e.facts) == (
        "unpublished",
        "no_published_release",
        {"repository": "r"},
    )
    assert "veröffentlicht" in _de(e)


#: Each code and the one message it stands for (a code never drifts from its sentence).
MCP_CODES = {
    "name_invalid": "errorsMcp.registry.nameShape",
    "name_reserved": "errorsMcp.registry.nameReserved",
    "name_taken": "errorsMcp.registry.nameTaken",
    "server_changed": "errorsMcp.registry.serverChanged",
    "secret_unknown": "errorsMcp.registry.secretUnknown",
    "secret_not_secret": "errorsMcp.registry.secretNotSecret",
    "several_commands": "errorsMcp.install.severalCommands",
    "module_proxy_mismatch": "errorsMcp.install.proxyOtherModule",
    "module_several_commands": "errorsMcp.install.moduleSeveralCommands",
    "no_published_release": "errorsMcp.link.noPublishedRelease",
    "module_proxy_missing": "errorsMcp.link.proxyNoModule",
    "module_proxy_commit": "errorsMcp.link.proxyOtherCommit",
    "module_proxy_answer": "errorsMcp.link.proxyAnswer",
}


def _ids(node: ast.AST) -> set[str]:
    return {
        n.value
        for n in ast.walk(node)
        if isinstance(n, ast.Constant)
        and isinstance(n.value, str)
        and n.value.startswith("errorsMcp.")
    }


def _coded(path: Path) -> list[tuple[str, set[str]]]:
    """Every ``refused(<exception>, "<code>")`` in ``path``: its code and the ids said in the
    exception (or in the ``words = said(...)`` just before it, in the same function)."""
    out = []
    for fn in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if not isinstance(fn, ast.FunctionDef):
            continue
        words = [
            n
            for n in ast.walk(fn)
            if isinstance(n, ast.Assign)
            and [getattr(t, "id", None) for t in n.targets] == ["words"]
        ]
        for node in ast.walk(fn):
            called = getattr(getattr(node, "func", None), "id", None)
            if not (isinstance(node, ast.Call) and called in ("refused", "_refused")):
                continue
            if len(node.args) < 2 or not isinstance(node.args[1], ast.Constant):
                continue
            ids = _ids(node.args[0])
            if not ids:
                before = [w for w in words if w.lineno < node.lineno]
                ids = _ids(max(before, key=lambda w: w.lineno).value) if before else set()
            out.append((node.args[1].value, ids))
    return out


def test_each_mcp_code_stands_for_one_sentence():
    seen: dict[str, set[str]] = {}
    for name in ("mcp_registry.py", "mcp_install.py", "mcp_gitsource.py"):
        for code, ids in _coded(SRC / name):
            seen.setdefault(code, set()).update(ids)
    assert {c: ids for c, ids in seen.items()} == {c: {i} for c, i in MCP_CODES.items()}
    de = json.loads((SRC / "locales/de/errorsMcp.json").read_text(encoding="utf-8"))
    for msg_id in MCP_CODES.values():
        assert i18n.known(msg_id) and msg_id.removeprefix("errorsMcp.") in de, msg_id


def test_no_mcp_refusal_is_kept_english_any_more():
    for name in ("mcp_registry.py", "mcp_install.py", "mcp_gitsource.py"):
        assert "Kept English" not in (SRC / name).read_text(encoding="utf-8"), name


# ---- plugins (#2934) ----------------------------------------------------------------------------


def test_a_missing_operation_names_itself_and_keeps_its_english():
    with pytest.raises(manager.ManagerError) as e:
        manager.operation(str(uuid.uuid4()))
    assert str(e.value) == "plugin operation not found"
    assert e.value.refusal == manager.OPERATION_UNKNOWN == "operation_unknown"
    assert _de(e.value) == "Plugin-Vorgang nicht gefunden"


def test_a_busy_store_names_itself():
    assert storage.LockBusy("x").refusal == manager.OPERATION_BUSY == "operation_busy"
    assert storage.StateError("x").refusal is None
    busy = manager.ManagerError(manager._busy_said(), refusal=manager.OPERATION_BUSY)
    assert str(busy) == "another plugin operation is busy"
    assert _de(busy) == "ein anderer Plugin-Vorgang läuft gerade"


@pytest.mark.parametrize(
    "exc",
    [
        manager.ManagerError(manager._busy_said(), refusal=manager.OPERATION_BUSY),
        storage.LockBusy(
            error_text.said(
                "another plugin operation is busy", "errorsAgents.manager.operationBusy"
            )
        ),
    ],
)
def test_the_plugin_routes_send_the_code_beside_the_words(exc):
    def refuse():
        raise exc

    with pytest.raises(api_errors.ApiError) as e:
        asyncio.run(plugin_routes._call(refuse))
    assert (e.value.status_code, e.value.code) == (409, "operation_busy")
    assert e.value.detail == "another plugin operation is busy"

    async def refuse_job():
        raise exc

    with pytest.raises(api_errors.ApiError) as e:
        asyncio.run(plugin_routes._job(refuse_job))
    assert e.value.code == "operation_busy"


def test_a_refusal_without_a_name_sends_no_code():
    def refuse():
        raise manager.ManagerError(
            error_text.said("invalid operation id", "errorsAgents.manager.invalidOperationId")
        )

    with pytest.raises(api_errors.ApiError) as e:
        asyncio.run(plugin_routes._call(refuse))
    assert e.value.code is None


def test_a_stopped_checks_cause_is_data_beside_its_words():
    started = probes._ended_reason(b"Failed to start transient service unit: x", 1)
    assert started == "the agent could not be started in its contained service"
    assert probes._CAUSES[started] == "start_failed"
    assert probes._CAUSES[probes._NOT_SIGNED_IN_SAID] == "not_signed_in"
    assert (
        probes._NOT_SIGNED_IN_SAID == "the agent is not signed in; sign in to it, then verify again"
    )
    assert probes._ended_reason(b"", 3) not in probes._CAUSES


def test_no_plugin_refusal_is_kept_english_any_more():
    for name in ("manager.py", "jobs.py", "storage.py"):
        text = (SRC / "plugins" / name).read_text(encoding="utf-8")
        assert "Kept English" not in text, name


# ---- the plan view's team card (#2940) ----------------------------------------------------------


def test_a_team_refusal_that_says_nothing_was_written_says_so_as_data():
    from agent_sessions import mission_team

    plain = mission_team._nothing_assignable(None)
    assert plain == "no step could be assigned (no step could be assigned); nothing was written"
    reason = mission_team._nothing_assignable("no specialist qualifies")
    assert reason == "no step could be assigned (no specialist qualifies); nothing was written"
    assert "nichts geschrieben" in _de(mission_team.TeamRefused("x", reason))
    nested = error_text.said("unknown project", "errorsSessions.projects.unknown")
    inner = mission_team._nothing_assignable(nested)
    assert inner == "no step could be assigned (unknown project); nothing was written"
    assert "unknown project" not in _de(mission_team.TeamRefused("x", inner))
    refused = mission_team.TeamRefused("nothing_assignable", reason, says_nothing_written=True)
    assert (
        refused.says_nothing_written and not mission_team.TeamRefused("x", "y").says_nothing_written
    )


# ---- API sessions and chat (#2942) --------------------------------------------------------------


@pytest.mark.parametrize(
    ("cause", "words", "sent"),
    [
        ("disk_full", "disk full", "disk_full"),
        ("io_error", "I/O error", "io_error"),
        ("weird", "write failed", "write_failed"),
        (None, "write failed", "write_failed"),
    ],
)
def test_an_unwritable_record_names_its_class_beside_its_words(monkeypatch, cause, words, sent):
    import contextlib

    from agent_sessions import native_journal, native_runtime, native_state

    monkeypatch.setattr(native_state, "session_lock", lambda _sid: contextlib.nullcontext())
    monkeypatch.setattr(native_runtime, "_segments_safe", lambda _sid: True)
    monkeypatch.setattr(native_runtime, "_journal_root", lambda _prov: Path("/nonexistent"))

    def fail(*_a):
        raise native_journal.JournalError("unwritable", "x", cause)

    monkeypatch.setattr(native_journal, "prepare", fail)
    with pytest.raises(native_runtime.NativeError) as e:
        native_runtime._prepare_journal(None, "s")
    product = brand.current().name
    assert (
        str(e.value)
        == f"{product} couldn't write this session's record ({words}); nothing was sent"
    )
    assert (e.value.status, e.value.reason, e.value.cause) == (409, "journal_unwritable", sent)
    assert "nichts gesendet" in _de(e.value)


def test_a_chat_conflict_names_itself_beside_its_words():
    from agent_sessions import chat_runtime
    from agent_sessions.routes import chat as chat_routes

    held = chat_runtime._in_flight()
    assert (held.detail, held.code) == ("in_flight", "in_flight")
    out = chat_routes._refused(held)
    assert isinstance(out, api_errors.ApiError) and (out.status_code, out.code) == (
        409,
        "in_flight",
    )
    assert out.detail == "in_flight"
    plain = chat_routes._refused(chat_runtime.ChatError(409, "the conversation changed"))
    assert getattr(plain, "code", None) is None
