"""A domain exception's words in the reader's language (#2614 L2, step F): `error_text`,
`api_errors.from_exception` / `from_said`, the sessions, system and library routes that use them
(templates, variables, specialists, mission plans, prompts), and the
ratchet on the exception text those route modules still pass on as English.

The identity test walks every ``said(...)`` / ``said_with(...)`` site of the converted modules:
the English a site passes is the literal (or f-string) it raised before, kept in place, and the
message must render to exactly it, value for value."""

from __future__ import annotations

import ast
import builtins
import importlib
import itertools
import json
import os
import time
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from agent_sessions import (
    api_errors,
    asgi_call,
    error_text,
    i18n,
    mcp_check,
    mcp_oauth,
    mcp_registry,
    mcp_updates,
    missions,
    projects,
    runs_text,
    runtime_freeze,
    shares,
    view_text,
)
from agent_sessions import template_vars as vstore
from agent_sessions.error_text import said
from agent_sessions.main import create_app
from agent_sessions.notify_text import Msg

REPO = Path(__file__).resolve().parent.parent
SRC = REPO / "src" / "agent_sessions"
LOCALES = REPO / "web" / "src" / "locales"
NAMESPACES = ("errorsSessions", "errorsSystem", "errorsLibrary", "errorsMcp")
BASELINE = Path(__file__).with_name("error_text_sites.baseline.json")

#: Every module whose exceptions reach a `detail` in routes/sessions.py or routes/system.py.
CONVERTED = (
    "projects",
    "project_dirs",
    "fsbrowse",
    "lineage",
    "archive",
    "freeze_lock",
    "metadata",
    "shares",
    "runtime_freeze",
    "runtime_cleanup",
    "missions",
    "prefs",
    "ai_providers",
    "resource_limits",
    "specialist_capacity",
    "model_grades",
    "authfence",
    "session_input",
    "routes.sessions",
    # The library (#2614 L2 F): templates, variables, secrets, specialists, mission plans.
    "templates",
    "template_vars",
    "template_secrets",
    "template_suggest",
    "template_send",
    "variables",
    "vault_files",
    "variable_types",
    "variable_document",
    "specialists",
    "specialists_store",
    "specialist_scope",
    "mission_plan_library",
    "prompts",
    "routes.templates",
    # MCP servers (#2614 L2 F): registry, sign-in, link reviews, installs, jobs, updates.
    "mcp_registry",
    "mcp_oauth",
    "mcp_gitsource",
    "mcp_install",
    "mcp_gotool",
    "mcp_jobs",
    "mcp_updates",
    "routes.mcp",
)


def _catalog(lang: str) -> dict[str, str]:
    return {
        f"{ns}.{k}": v
        for ns in NAMESPACES
        for k, v in json.loads((LOCALES / lang / f"{ns}.json").read_text("utf-8")).items()
    }


EN, DE = _catalog("en"), _catalog("de")


@pytest.fixture
def strict(monkeypatch):
    monkeypatch.setattr(runs_text, "STRICT", True)


# ---- the identity: every converted site renders the English it raised before -------------


class _V:
    """A stand-in for an object a site reads one attribute or key of (``exc.detail``,
    ``row.label``, ``owner['mission_id']``): every read gives ``v``."""

    def __init__(self, v):
        self.v = v

    def __getattr__(self, k):
        return self.v

    def __getitem__(self, k):
        return self.v

    def get(self, k, d=None):
        return self.v

    def __str__(self):
        return str(self.v)


_TEXT = ["", "x", "a'b", "{n}", "it's {x}", "ünï 🎉", "/home/u/p"]
_OURS = [
    view_text.msg("errorsSessions.projects.unknown"),
    view_text.msg("errorsSessions.folders.notCreated", error="[Errno 13] denied"),
]
_STATES = sorted(missions.RESERVED_ARCHIVE_STATES)
_POOLS = {
    "what": ["archive", "unarchive", "session", "room", "other"],
    "scope": ["session", "mission", "other"],
    "timeout": [0.5, 3, 10.0],
    "over": [["answer"], ["a", "b"]],
    "unknown": [{"a"}, {"b", "a"}],
    "owner": [_V(s) for s in _STATES],
    "row": [_V("Anthropic"), _V("a'b")],
    "result": [_V("leaked"), _V("")],
    "listing": [_V("timeout")],
    "containment": ["leaked", "", None],
    "exc": [_V("boom"), _V("a'b")],
    "e": [OSError(13, "Permission denied"), ValueError("x")],
    "low": [1, 256],
    "high": [64, 16384],
    "lo": [1, 5],
    "hi": [60],
    "k": ["interval_minutes"],
    "model": ["gpt", 3],
    "effort": ["high", 2],
    "limit": [1, 32],
    "new_base": ["https://x.example/v1", "", "not a url"],
    "new_origin": ["https://x:443", None],
    "base_url": ["https://y.example "],
    "cfg": [{"provider": "custom", "base_url": "https://h.example/v1"}],
    "why": [*_OURS, "plain words"],
    # The library's (#2614 L2 F).
    "fields": [_V("api_key"), _V("a'b")],
    "rec": [_V("text"), _V("secret")],
    "b": [_V("api_key")],
    "f": [_V("Token"), _V("")],
}
_ROUTE_POOLS = {
    "e": [runtime_freeze.FreezeFailed(p) for p in [*_OURS, "plain"]]
    + [shares.SharesUnavailable(p) for p in [*_OURS, "plain"]]
}
_LIBRARY_OURS = [
    view_text.msg("errorsLibrary.variables.needsReEntry"),
    view_text.msg(
        "errorsLibrary.secrets.templateSecretsKeyUnreadable", strerror="Permission denied"
    ),
]
#: The names a module's sites read that mean something else there.
_MODULE_POOLS = {
    "routes.sessions": _ROUTE_POOLS,
    "specialists": {"e": [_V(p) for p in [*_LIBRARY_OURS, "plain"]]},
    "routes.templates": {
        "e": [ValueError(p) for p in [*_LIBRARY_OURS, "plain", "a'b {x}"]]
        + [vstore.VariableInUse("api_key", [{"id": "t"}], ["p1"])],
        "t": [1, 2],
        "p": [1, 3],
    },
    "prompts": {"p": [_V(4000)]},
    "mission_plan_library": {"i": [0, 3], "unused": [["p2"], ["p3", "p4"]]},
    # MCP servers' (#2614 L2 F).
    "mcp_registry": {
        "what": [*mcp_registry._FIELDS, "the value of API_KEY"],
        "s": [{"variable": "api_key"}],
        "other": [{"name": "github"}],
        "foreign": [["api_key"], ["a", "b"]],
        "r": [_V(["API_KEY"]), _V(["A", "B"])],
    },
    "mcp_oauth": {"what": list(mcp_oauth._WHATS)},
    "mcp_gitsource": {
        "one": [{"manifest": "package.json", "package": "", "version": ""}],
        "link_id": [("github.com", "o", "r")],
        "named": [[("gitlab.com", "x", "y")]],
        "reply": [_V(404), _V(503)],
    },
    "mcp_install": {
        "what": [view_text.msg("errorsMcp.step.resolveNpm"), "reading go.mod"],
        "refused": [["proxy.example"]],
        "key": [("example.com/m", "v1.0.0")],
        "timeout": [300, 600],
    },
    "mcp_gotool": {"reply": [_V(404)]},
    "mcp_jobs": {"op": [_V("resolve"), _V("review"), _V("install")]},
    "mcp_updates": {"kind": ["npm", "pypi", "go"], "reply": [_V(404)]},
}


def _sites():
    for mod in CONVERTED:
        tree = ast.parse((SRC / f"{mod.replace('.', '/')}.py").read_text("utf-8"))
        for call in ast.walk(tree):
            if not isinstance(call, ast.Call):
                continue
            f = call.func
            name = f.attr if isinstance(f, ast.Attribute) else getattr(f, "id", None)
            if name not in ("said", "said_with", "said_around"):
                continue
            if isinstance(f, ast.Attribute) and ast.unparse(f.value) != "error_text":
                continue
            yield mod, name, call


def test_every_converted_site_renders_the_english_it_raised(strict):
    sites = messages = 0
    for mod, name, call in _sites():
        module = importlib.import_module(f"agent_sessions.{mod}")
        env0 = dict(vars(module))
        mid = ast.literal_eval(call.args[1])
        assert mid in EN, mid
        part = call.args[3] if name in ("said_with", "said_around") else None
        nodes = [call.args[0], *(k.value for k in call.keywords), *([part] if part else [])]
        free = sorted(
            {n.id for node in nodes for n in ast.walk(node) if isinstance(n, ast.Name)}
            - set(env0)
            - set(dir(builtins))
        )
        pools = [_MODULE_POOLS.get(mod, {}).get(n) or _POOLS.get(n, _TEXT) for n in free]
        sites += 1
        ran = 0
        for combo in itertools.product(*pools):
            env = {**env0, **dict(zip(free, combo, strict=True))}

            def ev(node, env=env):
                return eval(compile(ast.Expression(node), "<site>", "eval"), env)

            try:
                english = ev(call.args[0])
                values = {k.arg: ev(k.value) for k in call.keywords}
                nested = (runs_text.said_with, error_text.said_around)[name == "said_around"]
                got = (
                    nested(english, mid, ast.literal_eval(call.args[2]), ev(part), **values)
                    if part
                    else runs_text.said(english, mid, **values)
                )
            except AttributeError:
                continue  # a stand-in this site can't read (a SharesUnavailable has no reason)
            ran += 1
            assert str.__str__(got) == str.__str__(english), (mod, mid, combo)
            if isinstance(got, Msg):
                messages += 1
                if DE[mid] != EN[mid]:
                    assert view_text.render(got, "de") != str.__str__(got), (mod, mid)
        assert ran, f"{mod}: {mid} never ran"
    assert sites >= 140 and messages > sites


def test_every_message_has_german_with_the_same_values():
    def args(src: str) -> set[str]:
        out: set[str] = set()

        def walk(tokens):
            for tok in tokens:
                if isinstance(tok, tuple) and tok[0] == "arg":
                    out.add(tok[1])
                elif isinstance(tok, tuple) and tok[0] in ("plural", "select"):
                    out.add(tok[1])
                    for body in tok[2].values():
                        walk(body)

        walk(i18n.compile_message(src))
        return out

    assert set(EN) == set(DE)
    for mid, en in EN.items():
        assert args(DE[mid]) == args(en), mid
        assert DE[mid] != en, mid
        assert not mid.endswith(i18n.NEUTRAL_SUFFIX), mid  # no rank in these sentences


def test_the_namespaces_are_server_only_and_view_text_renders_them():
    server = json.loads((REPO / "web/src/lib/i18n/serverNamespaces.json").read_text("utf-8"))
    for ns in NAMESPACES:
        assert ns in server and ns in view_text.NAMESPACES
        assert (SRC / "locales" / "de" / f"{ns}.json").is_file()


def test_plain_text_never_becomes_a_message():
    # Text that is not exactly the message's English stays plain, never a wrong translation.
    assert type(said("unknown project!", "errorsSessions.projects.unknown")) is str
    assert type(said("x", "errorsSessions.projects.handlesTooLong", max=None)) is str
    e = projects.ProjectError("unknown project")  # an old caller's plain English
    assert type(error_text.of(e)) is str and error_text.of(e) == "unknown project"
    m = said("unknown project", "errorsSessions.projects.unknown")
    assert isinstance(m, Msg) and error_text.of(projects.ProjectError(m)) is m
    assert type(error_text.of(ValueError(m, "two"))) is str  # not its whole text


def test_a_lead_in_nests_ours_and_keeps_other_words_as_a_value():
    ours = ValueError(said("needs re-entry", "errorsLibrary.variables.needsReEntry"))
    m = error_text.said_around(
        "needs re-entry — nothing was written",
        "errorsLibrary.variables.keyNotWritten",
        "reason",
        ours,
    )
    assert view_text.render(m, "de") == "muss neu eingegeben werden – nichts wurde geschrieben"
    other = ValueError("HTTP 500 from the endpoint")
    m = error_text.said_around(
        "Writing failed — HTTP 500 from the endpoint",
        "errorsLibrary.suggest.writingFailed",
        "reason",
        other,
    )
    assert str(m) == "Writing failed — HTTP 500 from the endpoint"
    assert view_text.render(m, "de") == "Schreiben fehlgeschlagen – HTTP 500 from the endpoint"


def test_an_exception_reads_exactly_as_before():
    with pytest.raises(projects.ProjectError) as raised:
        projects._normalize_folder("rel/path")
    e = raised.value
    assert str(e) == "folder must be an absolute path: 'rel/path'"
    assert e.args == ("folder must be an absolute path: 'rel/path'",)
    assert json.dumps({"r": e.args[0]}) == json.dumps({"r": str(e)})
    busy = missions.SessionBusy(
        "claude:x", said("a is changing it", "errorsSessions.reserve.holderChanging", holder="a")
    )
    assert str(busy) == "session claude:x: a is changing it" and busy.status == 409
    assert error_text.of(busy).values["why"].id == "errorsSessions.reserve.holderChanging"


# ---- the response: from_exception / from_said ----------------------------------------------


def _app() -> TestClient:
    app = FastAPI()
    api_errors.register(app)

    @app.get("/api/folder")
    def folder():
        try:
            projects._normalize_folder("rel")
        except projects.ProjectError as e:
            raise api_errors.from_exception(e.status, e) from None

    @app.get("/api/plain")
    def plain():
        raise api_errors.from_exception(409, projects.ProjectError("an old English sentence"))

    @app.get("/api/busy")
    def busy():
        why = said("mission m1 is using it", "errorsSessions.reserve.missionUsing", mission="m1")
        raise api_errors.from_exception(409, missions.SessionBusy("claude:x", why))

    @app.get("/api/composite")
    def composite():
        e = shares.SharesUnavailable(
            said("this session is busy — try again", "errorsSessions.shares.sessionBusy")
        )
        raise api_errors.from_said(
            503,
            error_text.said_with(
                f"{e} — not archived",
                "errorsSessions.archive.linksNotEnded",
                "reason",
                error_text.of(e),
            ),
        )

    return TestClient(app)


def test_english_detail_is_byte_identical(monkeypatch):
    monkeypatch.setattr(i18n, "effective_language", lambda: "en")
    c = _app()
    assert c.get("/api/folder").json() == {"detail": "folder must be an absolute path: 'rel'"}
    assert c.get("/api/plain").json() == {"detail": "an old English sentence"}
    assert c.get("/api/busy").json() == {"detail": "session claude:x: mission m1 is using it"}
    assert c.get("/api/composite").json() == {
        "detail": "this session is busy — try again — not archived"
    }


def test_the_operators_language_reaches_each_level(monkeypatch):
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    c = _app()
    r = c.get("/api/folder")
    assert r.status_code == 422
    assert r.json() == {"detail": "der Ordner muss ein absoluter Pfad sein: 'rel'"}
    assert c.get("/api/plain").json() == {"detail": "an old English sentence"}
    assert c.get("/api/busy").json() == {"detail": "Sitzung claude:x: Mission m1 nutzt sie"}
    assert c.get("/api/composite").json() == {
        "detail": "diese Sitzung ist gerade beschäftigt – versuch es noch einmal – nicht archiviert"
    }


def test_an_in_process_call_reads_english(monkeypatch):
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    inner = _app().app

    async def marked(scope, receive, send):
        if scope["type"] == "http":
            scope = {**scope, asgi_call.IN_PROCESS: True}
        await inner(scope, receive, send)

    r = TestClient(marked).get("/api/busy")
    assert r.json() == {"detail": "session claude:x: mission m1 is using it"}


# ---- the real routes -------------------------------------------------------------------------


def _client(cfg):
    return TestClient(create_app(cfg), base_url="https://testserver")


def _login(c, cfg):
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": cfg.origin},
    )
    assert r.status_code == 303
    return {"X-CSRF-Token": c.get("/api/config").json()["csrf"], "Origin": cfg.origin}


@pytest.mark.parametrize(
    ("lang", "project", "prefs_detail"),
    [
        (
            "en",
            "folder must be an absolute path: 'relative/path'",
            "hq_route.enabled must be a boolean",
        ),
        (
            "de",
            "der Ordner muss ein absoluter Pfad sein: 'relative/path'",
            "hq_route.enabled muss ein Wahrheitswert sein",
        ),
    ],
)
def test_sessions_and_system_routes_answer_in_the_operators_language(
    auth_cfg, tmp_home, monkeypatch, lang, project, prefs_detail
):
    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.post("/api/projects", json={"name": "X", "folders": ["relative/path"]}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": project}
    r = c.post("/api/prefs", json={"hq_route": {"enabled": "yes"}}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": prefs_detail}


@pytest.mark.parametrize(
    ("lang", "reason"),
    [
        ("en", "session {key}: project-archive is changing it"),
        ("de", "Sitzung {key}: project-archive ändert sie gerade"),
    ],
)
def test_a_bulk_archive_reports_each_reason_in_the_operators_language(
    auth_cfg, fake_jsonl, monkeypatch, lang, reason
):
    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    p = projects.create("Side", folders=["/home/user/claude/repo/a"])

    def busy(key, holder):
        why = said(
            f"{holder} is changing it", "errorsSessions.reserve.holderChanging", holder=holder
        )
        raise missions.SessionBusy(key, why)

    monkeypatch.setattr(missions, "reserve_session", busy)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.post(f"/api/projects/{p.id}/archive", headers=h)
    assert r.status_code == 200, r.text
    rows = r.json()["sessions"]
    assert rows and all(x["result"] == "failed" for x in rows)
    assert {x["reason"] for x in rows} == {reason.format(key=x["id"]) for x in rows}


@pytest.mark.parametrize(
    ("lang", "template", "variable", "specialist", "plan"),
    [
        (
            "en",
            "tags must be a list",
            "a variable name is a lowercase letter followed by letters, digits or '_' "
            "(max 64 characters)",
            "unknown field(s): name",
            "unknown mission plan",
        ),
        (
            "de",
            "tags muss eine Liste sein",
            "ein Variablenname ist ein Kleinbuchstabe, gefolgt von Buchstaben, Ziffern oder '_' "
            "(max. 64 Zeichen)",
            "unbekannte(s) Feld(er): name",
            "unbekannter Missionsplan",
        ),
    ],
)
def test_library_routes_answer_in_the_operators_language(
    auth_cfg, tmp_home, monkeypatch, lang, template, variable, specialist, plan
):
    # An HTTPException detail (templates, variables) and a JSON body's (specialists, plans).
    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.post("/api/templates", json={"name": "x", "body": "y", "tags": "no"}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": template}
    r = c.post("/api/variables", json={"name": "Bad Name", "kind": "text"}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": variable}
    r = c.post("/api/specialists", json={"name": 5}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": specialist}
    r = c.get("/api/mission-plans/nope", headers=h)
    assert r.status_code == 404 and r.json() == {"detail": plan}


@pytest.mark.parametrize(
    ("lang", "detail"),
    [
        ("en", "revision must be the plan revision you are saving"),
        ("de", "revision muss die Planrevision sein, die du speicherst"),
    ],
)
def test_save_as_plan_refuses_in_the_operators_language(
    auth_cfg, tmp_home, monkeypatch, lang, detail
):
    # Save as plan is mounted under /api/missions, outside the Library's language boundary: its
    # refusal names its own request's language (Hermes, #2932).
    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.post("/api/missions/m-nope/plan/save-as-plan", json={}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": detail}, r.text


# ---- MCP servers: stored English read back as ours (#2614 L2 F) -----------------------------


def _check(*steps: tuple[str, bool, str]) -> dict:
    return {
        "server": "s1",
        "outcome": "failed",
        "steps": [{"step": s, "ok": ok, "detail": d} for s, ok, d in steps],
        "tools": [],
    }


def test_a_stored_check_step_reads_back_as_the_message_it_was():
    row = _check(
        ("settings", True, "resolved"),
        ("settings", False, "missing credentials: API_KEY, TOKEN"),
        ("timeout", False, f"no answer in {mcp_check.CHECK_TIMEOUT_S:.0f} s"),
        ("protocol", False, mcp_check.MALFORMED),
        ("sign-in", False, mcp_check.SIGN_IN_HINT),
        ("sign-in", False, "the authorization server's metadata answered 503"),
        ("installed", False, "resolving the npm package failed: the registry could not be reached"),
        ("tools", False, "no result"),
        ("probe", False, "the tool reported an error"),
        ("stderr", False, mcp_check.WITHHELD),
        ("handshake", True, mcp_registry.SUPERSEDED_DETAIL),
    )
    shown = mcp_check.shown(row)
    assert all(type(s["detail"]) is str for s in row["steps"])  # the stored row is untouched
    got = [s["detail"] for s in shown["steps"]]
    assert [str.__str__(m) for m in got] == [s["detail"] for s in row["steps"]]
    assert [m.id for m in got] == [
        "errorsMcp.check.resolved",
        "errorsMcp.check.missingCredentials",
        "errorsMcp.check.noAnswer",
        "errorsMcp.reply.malformed",
        "errorsMcp.check.signInHint",
        "errorsMcp.signIn.answered",
        "errorsMcp.install.failedHint",
        "errorsMcp.reply.noResult",
        "errorsMcp.reply.toolError",
        "errorsMcp.check.withheld",
        "errorsMcp.check.superseded",
    ]
    assert got[1].values == {"names": "API_KEY, TOKEN"}
    assert got[5].values == {"what": "authMetadata", "status": "503"}
    de = [view_text.render(m, "de") for m in got]
    assert (
        de[5] == "die Anfrage für die Metadaten des Autorisierungsservers wurde mit 503 beantwortet"
    )
    assert de[6] == (
        "das Auflösen des npm-Pakets ist fehlgeschlagen: die Registry war nicht erreichbar"
    )
    assert de[9] == "zurückgehalten: enthielt ein Zugangsdatum"


def test_a_servers_own_words_in_a_check_are_never_read_as_ours():
    # stderr, a handshake's serverInfo, a probe's answer and an error reply are the server's.
    ours = "the authorization server refused the sign-in"
    row = _check(
        ("stderr", False, "no answer in 60 s"),
        ("handshake", True, "the server exited"),
        ("probe", True, ours),
        ("probe", False, ours),
        ("tools", False, "missing credentials: x"),
    )
    assert [type(s["detail"]) for s in mcp_check.shown(row)["steps"]] == [str] * 5
    # What may stand in for a server's words is a whole sentence of ours with no value in it, so
    # a server's text (withheld or not) is never a message's value.
    for mid, src in EN.items():
        if any(mid.startswith(p) for p in mcp_check._REPLY):
            assert "{" not in src, mid


def test_a_name_that_equals_one_of_our_sentences_stays_the_name():
    # A credential variable may be named like a sentence of ours ("resolved" is
    # `errorsMcp.check.resolved`): an argument is data, read back as a sentence only where the
    # reader declared one (an install failure's step and hint), so the name stays the name.
    row = _check(
        ("settings", False, "missing credentials: resolved"),
        ("installed", False, "resolving the npm package failed: the registry could not be reached"),
    )
    names, install = (s["detail"] for s in mcp_check.shown(row)["steps"])
    assert names.id == "errorsMcp.check.missingCredentials"
    assert names.values == {"names": "resolved"} and type(names.values["names"]) is str
    assert view_text.render(names, "de") == "fehlende Zugangsdaten: resolved"
    # The declared slots still nest: the step and the hint are sentences of ours.
    assert install.id == "errorsMcp.install.failedHint"
    assert {k: v.id for k, v in install.values.items()} == {
        "what": "errorsMcp.step.resolveNpm",
        "hint": "errorsMcp.hint.registryUnreachable",
    }


def test_a_passing_tools_step_reads_back_as_our_count_and_a_failing_one_does_not():
    row = _check(("tools", True, "3 tools"), ("tools", False, "3 tools"))
    ok, failed = (s["detail"] for s in mcp_check.shown(row)["steps"])
    assert ok.id == "errorsMcp.check.tools" and view_text.render(ok, "de") == "3 Tools"
    assert type(failed) is str  # a failing tools step is the server's reply: never our count


def test_a_check_step_withheld_for_a_credential_reads_back_withheld():
    # (a) The read-back runs on the STORED text, after `withhold`: a step that carried a
    # credential is the whole WITHHELD sentence, and no language brings the credential back.
    secret = "s3cr3t-T0KEN-value"
    raw = f"auth failed: Bearer {secret} rejected"
    stored = mcp_check.withhold(raw, [secret])
    assert stored == mcp_check.WITHHELD
    row = _check(
        ("stderr", False, stored), ("handshake", False, stored), ("installed", False, stored)
    )
    for s in mcp_check.shown(row)["steps"]:
        assert s["detail"].id == "errorsMcp.check.withheld" and not s["detail"].values
        for lang in ("en", "de"):
            assert secret not in view_text.render(s["detail"], lang)


def test_only_the_stored_rows_readers_recognise_stored_text():
    # (a) `recognize` is asked only by the two readers of stored records, never on a server's
    # live output.
    callers = set()
    for path in SRC.rglob("*.py"):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for fn in ast.walk(tree):
            if not isinstance(fn, ast.FunctionDef | ast.AsyncFunctionDef):
                continue
            for node in ast.walk(fn):
                if (
                    isinstance(node, ast.Call)
                    and isinstance(node.func, ast.Attribute | ast.Name)
                    and getattr(node.func, "attr", getattr(node.func, "id", None)) == "recognize"
                ):
                    callers.add((path.relative_to(SRC).as_posix(), fn.name))
    assert callers == {
        ("error_text.py", "recognize"),  # its one level of nesting
        ("mcp_check.py", "shown"),
        ("mcp_updates.py", "shown"),
    }


def test_a_value_read_back_passes_the_writers_guard(monkeypatch):
    # (b) A captured value is admitted through the same guard as a writer's (`runs_text.admit`,
    # `said`'s own checks and English equality), not by re-rendering alone.
    asked = []
    real = runs_text.admit

    def spy(english, msg_id, **values):
        asked.append((english, msg_id, values))
        return real(english, msg_id, **values)

    monkeypatch.setattr(runs_text, "admit", spy)
    text = "the value of API_KEY is one line of text"
    assert error_text.recognize(text, "errorsMcp.").id == "errorsMcp.registry.fieldOneLine"
    assert (text, "errorsMcp.registry.fieldOneLine", {"key": "API_KEY", "what": "other"}) in asked
    monkeypatch.setattr(runs_text, "admit", lambda *a, **k: None)
    assert type(error_text.recognize(text, "errorsMcp.")) is str
    # The guard is said's: the same value refused by a writer is refused on the way back.
    assert runs_text.admit("x", "errorsMcp.registry.fieldOneLine", what=True) is None


def test_a_stored_update_error_reads_back_as_the_message_it_was():
    view = {"state": "unknown", "error": "the PyPI answered 503", "checked_at": None}
    shown = mcp_updates.shown(view)
    assert view["error"] == "the PyPI answered 503" and type(view["error"]) is str
    assert shown["error"].id == "errorsMcp.update.answered"
    assert view_text.render(shown["error"], "de") == "PyPI hat mit 503 geantwortet"
    assert mcp_updates.shown(None) is None
    assert type(mcp_updates.shown({"error": "HTTP 503 from a proxy"})["error"]) is str


def test_a_recognised_message_renders_back_to_exactly_its_text():
    # Each English template under a prefix reads back from its own rendering.
    for text, mid in [
        ("the server URL is at most 512 characters", "errorsMcp.registry.fieldTooLong"),
        ("the value of API_KEY is one line of text", "errorsMcp.registry.fieldOneLine"),
        ("the review failed unexpectedly", "errorsMcp.jobs.failedUnexpectedly"),
    ]:
        m = error_text.recognize(text, "errorsMcp.")
        assert m.id == mid and str.__str__(m) == text
    assert (
        view_text.render(
            error_text.recognize("the value of API_KEY is one line of text", "errorsMcp."), "de"
        )
        == "der Wert von API_KEY muss eine einzelne Textzeile sein"
    )
    assert error_text.recognize("the server URL is text!", "errorsMcp.") == (
        "the server URL is text!"
    )
    assert error_text.recognize(None, "errorsMcp.") is None


def test_a_text_longer_than_the_recognizer_reads_stays_plain_and_returns_at_once():
    # A record's text is matched only up to RECOGNIZE_MAX, so lazy groups between literal words
    # never backtrack over a long, adversarial stored detail: it stays the English it is.
    value = "API_KEY" * (error_text.RECOGNIZE_MAX // 7 + 1)
    text = f"the value of {value} is one line of text"
    assert len(text) > error_text.RECOGNIZE_MAX
    started = time.monotonic()
    got = error_text.recognize(text, "errorsMcp.")
    assert type(got) is str and got == text
    assert time.monotonic() - started < 0.5
    short = "the value of API_KEY is one line of text"
    assert error_text.recognize(short, "errorsMcp.").id == "errorsMcp.registry.fieldOneLine"


@pytest.mark.parametrize(
    ("lang", "project", "field", "steps"),
    [
        (
            "en",
            "No such project.",
            "unknown server field",
            ["resolved", "no answer in 60 s", "no answer in 60 s"],
        ),
        (
            "de",
            "Dieses Projekt gibt es nicht.",
            "unbekanntes Feld eines Servers",
            ["aufgelöst", "keine Antwort in 60 s", "no answer in 60 s"],
        ),
    ],
)
def test_mcp_routes_answer_in_the_operators_language(
    auth_cfg, tmp_home, tmp_path, monkeypatch, lang, project, field, steps
):
    monkeypatch.setattr(i18n, "effective_language", lambda: lang)
    monkeypatch.setenv("AGENT_SESSIONS_MCP_SERVERS", str(tmp_path / "mcp-servers.json"))
    c = _client(auth_cfg)
    h = _login(c, auth_cfg)
    r = c.get("/api/mcp/servers?project=nope", headers=h)
    assert r.status_code == 404 and r.json() == {"detail": project}
    r = c.post("/api/mcp/servers", json={"name": "demo", "nope": 1}, headers=h)
    assert r.status_code == 422 and r.json() == {"detail": field}
    rec = mcp_registry.create(
        {"name": "demo", "source": {"kind": "remote", "url": "https://mcp.example.test/x"}}
    )
    row = _check(
        ("settings", True, "resolved"),
        ("timeout", False, "no answer in 60 s"),
        ("stderr", False, "no answer in 60 s"),
    )
    monkeypatch.setattr(mcp_registry, "checks", lambda sid: [{**row, "server": sid}])
    r = c.get(f"/api/mcp/servers/{rec['id']}", headers=h)
    assert r.status_code == 200, r.text
    assert [s["detail"] for s in r.json()["checks"][0]["steps"]] == steps


# ---- the ratchet: exception text the route modules still pass on as English ---------------


def _is_exc_text(node: ast.AST | None) -> bool:
    """``str(e)`` / ``str(exc)``, or an f-string that formats an exception or its ``reason``."""
    if isinstance(node, ast.Call) and getattr(node.func, "id", None) == "str" and node.args:
        return isinstance(node.args[0], ast.Name)
    if isinstance(node, ast.JoinedStr):
        for v in node.values:
            if isinstance(v, ast.FormattedValue):
                x = v.value
                if isinstance(x, ast.Attribute):
                    x = x.value
                if isinstance(x, ast.Name) and x.id in ("e", "exc", "err", "error"):
                    return True
    return False


def _sites_in(tree: ast.AST) -> int:
    n = 0
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            name = getattr(node.func, "id", None) or getattr(node.func, "attr", None)
            if name == "HTTPException":
                detail = node.args[1] if len(node.args) > 1 else None
                for kw in node.keywords:
                    if kw.arg == "detail":
                        detail = kw.value
                n += _is_exc_text(detail)
            elif name == "bad" and node.args:
                n += _is_exc_text(node.args[0])
            elif name == "_err" and len(node.args) > 1:  # a module's own HTTPException helper
                n += _is_exc_text(node.args[1])
        elif isinstance(node, ast.Dict):
            n += sum(
                isinstance(k, ast.Constant)
                and k.value in ("reason", "note", "detail")
                and _is_exc_text(v)
                for k, v in zip(node.keys, node.values, strict=True)
            )
    return n


def _site_counts() -> dict[str, int]:
    out: dict[str, int] = {}
    for f in sorted((SRC / "routes").rglob("*.py")):
        n = _sites_in(ast.parse(f.read_text("utf-8")))
        if n:
            out[f.relative_to(SRC).as_posix()] = n
    return out


def test_exception_text_passed_on_as_english_only_goes_down():
    now = _site_counts()
    if os.environ.get("ERROR_TEXT_BASELINE_WRITE") == "1":
        BASELINE.write_text(json.dumps(now, indent=2, sort_keys=True) + "\n", "utf-8")
        pytest.skip("baseline written")
    base = json.loads(BASELINE.read_text("utf-8"))
    grew = {f: (base.get(f, 0), n) for f, n in now.items() if n > base.get(f, 0)}
    assert not grew, (
        f"new exception text passed on as English (baseline, now): {grew}; raise the exception "
        "with error_text.said and the route with api_errors.from_exception"
    )
    stale = {f: (n, now.get(f, 0)) for f, n in base.items() if now.get(f, 0) < n}
    assert not stale, (
        f"fewer sites than the baseline (baseline, now): {stale}; lower it with "
        "ERROR_TEXT_BASELINE_WRITE=1"
    )
    # The two modules this step converted keep only what is not ours to translate.
    assert now.get("routes/sessions.py", 0) == 0
    assert now.get("routes/system.py", 0) == 1  # a plugin entrypoint's own words (`note`)
    for f in ("templates", "variables", "specialists", "mission_plans"):  # the library's
        assert now.get(f"routes/{f}.py", 0) == 0, f
    assert now.get("routes/mcp.py", 0) == 0  # MCP servers' (#2614 L2 F)
