"""API error details in the reader's language (#2614 L2, step E): `api_errors.api_error`, its
handler's language choice, the catalog ids the routes name, and the ratchet on the English error
literals still left in route modules (they may only go down)."""

from __future__ import annotations

import ast
import json
import os
import re
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from agent_sessions import api_errors, asgi_call, i18n
from agent_sessions.api_errors import api_error

REPO = Path(__file__).resolve().parent.parent
SRC = REPO / "src" / "agent_sessions"
LOCALES = REPO / "web" / "src" / "locales"
BASELINE = Path(__file__).with_name("api_error_literals.baseline.json")
EN = {
    f"{f.stem}.{k}": v
    for f in (LOCALES / "en").glob("errors*.json")
    for k, v in json.loads(f.read_text("utf-8")).items()
}


def _app() -> TestClient:
    app = FastAPI()
    api_errors.register(app)

    @app.get("/api/thing")
    def thing():
        raise api_error(409, "errors.upload.abandoned", code="abandoned")

    @app.get("/api/public/thing")
    def public_thing():
        raise api_error(404, "errors.upload.notFound", headers={"Cache-Control": "no-store"})

    return TestClient(app)


def test_english_reads_as_the_literal_did(monkeypatch):
    monkeypatch.setattr(i18n, "effective_language", lambda: "en")
    r = _app().get("/api/thing")
    assert r.status_code == 409
    assert r.json() == {"detail": "the upload was abandoned", "code": "abandoned"}


def test_an_operator_route_speaks_the_operators_language(monkeypatch):
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    r = _app().get("/api/thing", headers={"Accept-Language": "en"})
    assert r.json()["detail"] == "Der Upload wurde abgebrochen"


def test_a_public_route_speaks_the_visitors_language_never_the_operators(monkeypatch):
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    c = _app()
    r = c.get("/api/public/thing", headers={"Accept-Language": "en-US,en;q=0.9"})
    assert r.status_code == 404 and r.json() == {"detail": "no such upload"}
    assert r.headers["cache-control"] == "no-store"
    r = c.get("/api/public/thing", headers={"Accept-Language": "de-AT"})
    assert r.json() == {"detail": "Diesen Upload gibt es nicht"}
    assert c.get("/api/public/thing").json() == {"detail": "no such upload"}


def test_an_in_process_call_is_answered_in_english(monkeypatch):
    # HQ's cards and drives call the routes in-process; the model reads what they answer.
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    inner = _app().app

    async def marked(scope, receive, send):
        if scope["type"] == "http":
            scope = {**scope, asgi_call.IN_PROCESS: True}
        await inner(scope, receive, send)

    r = TestClient(marked).get("/api/thing")
    assert r.json() == {"detail": "the upload was abandoned", "code": "abandoned"}


def test_a_neutral_brand_never_names_a_rank(monkeypatch):
    # #2662 W4 P2: an error that names the operator by rank has a neutral variant, and the
    # neutral style picks it, in-process (HQ reads it) and in the operator's language alike.
    battlelab = api_error(403, "errors.ask.cancelOperatorOnly")
    assert battlelab.detail == "only the Commander cancels here"
    monkeypatch.setattr(i18n, "neutral_style", lambda: True)
    assert i18n.t("en", "errors.ask.cancelOperatorOnly") == "only the operator cancels here"
    assert i18n.t("de", "errors.ask.cancelOperatorOnly") == "Hier brichst nur du ab"
    for msg_id, text in EN.items():
        if re.search(r"\bCommanders?\b", text) and not msg_id.endswith("_neutral"):
            neutral = i18n.t("en", msg_id, neutral=True)
            assert not re.search(r"\bCommanders?\b", neutral), msg_id


def test_an_unreadable_language_never_turns_an_error_into_a_500(monkeypatch):
    def boom() -> str:
        raise OSError("prefs unreadable")

    monkeypatch.setattr(i18n, "effective_language", boom)
    r = _app().get("/api/thing")
    assert r.status_code == 409 and r.json()["detail"] == "the upload was abandoned"


def test_the_exception_itself_carries_the_english():
    e = api_error(422, "errors.upload.empty")
    assert e.status_code == 422 and e.detail == "empty upload"


def test_every_id_a_route_names_is_in_the_catalog():
    named: set[str] = set()
    for f in SRC.rglob("*.py"):
        named |= set(re.findall(r'api_error\(\s*\d+,\s*"([A-Za-z0-9_.]+)"', f.read_text("utf-8")))
    assert named, "no route raises api_error"
    assert sorted(named - set(EN)) == []


# --------------------------------------------------------------------------------------------
# The ratchet: English error literals left in route modules


def _literal(node: ast.AST | None) -> bool:
    return isinstance(node, ast.JoinedStr) or (
        isinstance(node, ast.Constant) and isinstance(node.value, str)
    )


def _count(tree: ast.AST) -> int:
    n = 0
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        name = getattr(node.func, "id", None) or getattr(node.func, "attr", None)
        if name == "HTTPException":
            detail = node.args[1] if len(node.args) > 1 else None
            for kw in node.keywords:
                if kw.arg == "detail":
                    detail = kw.value
            n += _literal(detail)
        elif name == "JSONResponse" and node.args and isinstance(node.args[0], ast.Dict):
            d = node.args[0]
            n += any(
                isinstance(k, ast.Constant) and k.value == "detail" and _literal(v)
                for k, v in zip(d.keys, d.values, strict=True)
            )
    return n


def _counts() -> dict[str, int]:
    out: dict[str, int] = {}
    for f in sorted((SRC / "routes").rglob("*.py")):
        n = _count(ast.parse(f.read_text("utf-8")))
        if n:
            out[f.relative_to(SRC).as_posix()] = n
    return out


def test_english_error_literals_in_routes_only_go_down():
    now = _counts()
    if os.environ.get("API_ERROR_BASELINE_WRITE") == "1":
        BASELINE.write_text(json.dumps(now, indent=2, sort_keys=True) + "\n", "utf-8")
        pytest.skip("baseline written")
    base = json.loads(BASELINE.read_text("utf-8"))
    grew = {f: (base.get(f, 0), n) for f, n in now.items() if n > base.get(f, 0)}
    assert not grew, f"new English error literals (baseline, now): {grew}; use api_errors.api_error"
    stale = {f: (n, now.get(f, 0)) for f, n in base.items() if now.get(f, 0) < n}
    assert not stale, (
        f"fewer literals than the baseline (baseline, now): {stale}; lower it with "
        "API_ERROR_BASELINE_WRITE=1"
    )
    # API sessions' (#2614 L2 F): HQ's drive refusals too, rendered English in-process.
    assert now.get("routes/structured.py", 0) == 0
    # Connectors, voice, AI review and HQ's settings' (#2614 L2 F).
    for f in ("connectors", "voice", "ai_review", "hq_authority", "hq_initiative"):
        assert now.get(f"routes/{f}.py", 0) == 0, f
    # HQ's own refusals (#2614 L2 F): the conversation, turn, card and HQ routes.
    for f in ("ask", "hq_contacts", "hq_dispatches", "hq_proactive", "hq_safeguards"):
        assert now.get(f"routes/{f}.py", 0) == 0, f
    # The last route literals (#2614 L2): every route speaks a catalog message or `wire`.
    assert now == {}


# --------------------------------------------------------------------------------------------
# Fields beside the detail, a middleware's own answer, and the fixed-byte `wire` answers


def _extra_app() -> TestClient:
    app = FastAPI()
    api_errors.register(app)

    @app.post("/api/public/unlock")
    def unlock():
        raise api_error(
            401, "errors.shares.passwordWrong", extra={"password_required": True, "tries_left": 2}
        )

    @app.get("/api/templates/x")
    def conflict():
        raise api_error(
            409, "errors.templates.changedSince", what="variable", extra={"current": {"n": 1}}
        )

    @app.middleware("http")
    async def answers_itself(request, call_next):
        if request.url.path == "/api/templates/busy":
            return api_errors.respond(request, api_error(503, "errors.system.busySending"))
        return await call_next(request)

    return TestClient(app)


def test_extra_fields_follow_the_detail_in_their_order(monkeypatch):
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    c = _extra_app()
    r = c.post("/api/public/unlock", headers={"Accept-Language": "en"})
    assert r.content == b'{"detail":"wrong password","password_required":true,"tries_left":2}'
    r = c.post("/api/public/unlock", headers={"Accept-Language": "de"})
    assert r.json() == {"detail": "Falsches Passwort", "password_required": True, "tries_left": 2}
    monkeypatch.setattr(i18n, "effective_language", lambda: "en")
    r = c.get("/api/templates/x")
    assert r.json() == {"detail": "variable changed since you loaded it", "current": {"n": 1}}


def test_a_middleware_answers_in_the_readers_language(monkeypatch):
    monkeypatch.setattr(i18n, "effective_language", lambda: "en")
    c = _extra_app()
    r = c.get("/api/templates/busy")
    assert r.status_code == 503
    assert r.json() == {"detail": "busy sending into a session — nothing was saved; try again"}
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    german = i18n.t("de", "errors.system.busySending")
    assert c.get("/api/templates/busy").json()["detail"] == german


#: Every answer whose detail is fixed bytes (`api_errors.wire` / `WireError`): a new one is a
#: change to this list, made on purpose.
WIRE = {
    "routes/artifacts.py": ["public_off"],
    # #2969 release N: coded, still English for a share viewer cached from before the codes.
    "routes/shares.py": ["bad csrf", "enter your name first"],
    "routes/hooks.py": [
        "slow down",
        "try again later",
        "automations are switched off on this server",
        "too slow",
        "too large",
    ],
}


def _wire_calls() -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    for f in sorted(SRC.rglob("*.py")):
        if f.name == "api_errors.py":  # where they are defined: `WireError`'s handler re-wires it
            continue
        tree = ast.parse(f.read_text("utf-8"))
        # A module-level text constant names its bytes (`shares._BAD_CSRF`).
        consts = {
            t.id: n.value.value
            for n in tree.body
            if isinstance(n, ast.Assign) and isinstance(n.value, ast.Constant)
            for t in n.targets
            if isinstance(t, ast.Name) and isinstance(n.value.value, str)
        }
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Call)
                and getattr(node.func, "id", None) in ("wire", "WireError")
                and len(node.args) > 1
            ):
                arg = node.args[1]
                if isinstance(arg, ast.Name) and arg.id in consts:
                    text = consts[arg.id]
                else:
                    text = arg.value if isinstance(arg, ast.Constant) else ast.dump(arg)
                out.setdefault(f.relative_to(SRC).as_posix(), []).append(text)
    return out


def test_the_fixed_byte_answers_are_the_listed_ones():
    got = {f: sorted(v) for f, v in _wire_calls().items()}
    assert got == {f: sorted(v) for f, v in WIRE.items()}


def test_the_share_viewer_matches_its_refusals_by_their_fixed_text():
    from agent_sessions.routes import shares

    # web/src/share before #2969: `e.message === "bad csrf"`, and `/name/` on the send refusal.
    assert shares._BAD_CSRF == "bad csrf"
    assert shares._NAME_FIRST == "enter your name first"


def test_a_wire_error_answers_its_fixed_bytes_and_code_in_every_language():
    """#2969 release N: the two share refusals carry a code, and their detail stays the fixed
    English, so a viewer cached from before the codes still matches it."""
    app = FastAPI()
    api_errors.register(app)

    @app.get("/api/public/x")
    async def _x():
        raise api_errors.WireError(403, "bad csrf", code="bad_csrf", headers={"X-T": "1"})

    r = TestClient(app).get("/api/public/x", headers={"Accept-Language": "de-DE"})
    assert r.status_code == 403 and r.headers["x-t"] == "1"
    assert r.json() == {"detail": "bad csrf", "code": "bad_csrf"}


def test_every_conflict_kind_keeps_its_english():
    """``templates._conflict``'s ``what`` picks the English the route said before (#2614): the
    shared variables routes' "variable or collection" included (they raise it too)."""
    for what, english in (
        ("template", "template changed since you loaded it"),
        ("variable", "variable changed since you loaded it"),
        ("variableOrCollection", "variable or collection changed since you loaded it"),
    ):
        assert i18n.t("en", "errors.templates.changedSince", {"what": what}) == english


_ERROR_TYPES = {"ApiError", "HTTPException"}
_ERROR_MAKERS = {"api_error", "ApiError", "HTTPException"}
_FUNCTIONS = ast.FunctionDef | ast.AsyncFunctionDef


def _builds_error(fn: ast.AST) -> bool:
    """A helper that builds the error for its caller to raise: annotated ``-> ApiError`` /
    ``-> HTTPException`` (``templates._conflict``, ``api_errors.from_said``, ``upload._gone``)."""
    returns = getattr(fn, "returns", None)
    return returns is not None and ast.unparse(returns).split(".")[-1] in _ERROR_TYPES


def _scan_returns(node: ast.AST, inside_builder: bool, names: set[str], hits: list[int]) -> None:
    for child in ast.iter_child_nodes(node):
        if isinstance(child, _FUNCTIONS | ast.Lambda):
            _scan_returns(child, _builds_error(child), names, hits)
            continue
        if (
            isinstance(child, ast.Return)
            and not inside_builder
            and isinstance(child.value, ast.Call)
        ):
            f = child.value.func
            if (f.id if isinstance(f, ast.Name) else getattr(f, "attr", "")) in names:
                hits.append(child.lineno)
        _scan_returns(child, inside_builder, names, hits)


def _returned_errors(trees: dict[str, ast.Module]) -> list[str]:
    """Every ``return <error>(…)`` outside an error-building helper, by ``module:line``. A returned
    ApiError is not a response: FastAPI answers 500 (the shared variables conflict, #2614)."""
    helpers = {
        mod: {n.name for n in ast.walk(tree) if isinstance(n, _FUNCTIONS) and _builds_error(n)}
        for mod, tree in trees.items()
    }
    found = []
    for mod, tree in trees.items():
        names = _ERROR_MAKERS | helpers[mod]
        package = mod.split(".")[:-1]
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and node.level:
                base = package[: len(package) - (node.level - 1)]
                source = ".".join(base + ([node.module] if node.module else []))
                known = helpers.get(source, set())
                names |= {a.asname or a.name for a in node.names if a.name in known}
        hits: list[int] = []
        _scan_returns(tree, False, names, hits)
        found += [f"{mod}:{line}" for line in hits]
    return sorted(found)


def test_no_function_returns_an_api_error_instead_of_raising_it():
    root = Path(api_errors.__file__).parent
    trees = {
        ".".join(p.relative_to(root.parent).with_suffix("").parts): ast.parse(
            p.read_text(encoding="utf-8")
        )
        for p in root.rglob("*.py")
    }
    assert _returned_errors(trees) == []


def test_the_returned_error_scan_is_not_vacuous():
    helper = ast.parse(
        "def _conflict(exc) -> ApiError:\n    return api_error(409, 'x')\n"
        "def _gone() -> HTTPException:\n    return api_error(404, 'y')\n"
    )
    route = ast.parse(
        "from .templates import _conflict\n"
        "async def _run(fn):\n"
        "    try:\n        return fn()\n"
        "    except Exception as exc:\n        return _conflict(exc)\n"
        "def route():\n"
        "    def bad(d) -> HTTPException:\n        return api_error(422, d)\n"
        "    raise bad('z')\n"
        "def other():\n    return api_error(400, 'w')\n"
    )
    found = _returned_errors(
        {"agent_sessions.routes.templates": helper, "agent_sessions.routes.variables": route}
    )
    assert found == ["agent_sessions.routes.variables:12", "agent_sessions.routes.variables:6"]
