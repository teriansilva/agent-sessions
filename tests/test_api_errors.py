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
