"""A notification's words in the reader's language (#2614 L2, step D): `notify_text.Msg`, what
`notifications.add` stores for one, how the bell and a push render it, and the static pins that
keep producers from losing a message on the way to ``add``."""

from __future__ import annotations

import ast
import json
import re
from pathlib import Path

import pytest

from agent_sessions import brand, i18n, notifications, notify_source, notify_text, webpush
from agent_sessions.notify_text import Msg, msg

REPO = Path(__file__).resolve().parent.parent
SRC = REPO / "src" / "agent_sessions"
LOCALES = REPO / "web" / "src" / "locales"


def _catalog(lang: str) -> dict[str, str]:
    return json.loads((LOCALES / lang / "notifications.json").read_text("utf-8"))


# ---- the message ---------------------------------------------------------------------------------


def test_a_message_is_its_english_and_keeps_its_id_and_values():
    m = msg("notifications.missions.stepsNotStarted", title="Ship it")
    assert isinstance(m, str) and m == "Mission steps not started: Ship it"
    assert m.id == "notifications.missions.stepsNotStarted"
    assert m.values == {"title": "Ship it"}
    assert json.dumps({"t": m}) == json.dumps({"t": "Mission steps not started: Ship it"})
    # What the row keeps: the id and the values, never only the words.
    assert m.stored() == {"id": m.id, "values": {"title": "Ship it"}}


def test_slicing_or_formatting_a_message_leaves_plain_words():
    # Documented, and why the static pin below exists: the message would be lost.
    m = msg("notifications.missions.stepsNotStarted", title="x")
    for derived in (m[:10], m + "!", f"{m}", "%s" % m, str(m)):  # noqa: UP031
        assert type(derived) is str


@pytest.mark.parametrize(
    ("msg_id", "values"),
    [
        ("errors.upload.abandoned", {}),  # outside the namespace
        ("notifications.missions", {}),  # no key
        ("notifications.missions.stepsNotStarted", {"Title": "x"}),  # a value name, not a word
        ("notifications.missions.stepsNotStarted", {"title": True}),
        ("notifications.missions.stepsNotStarted", {"title": ["x"]}),
        ("notifications.missions.stepsNotStarted", {f"v{i}": "x" for i in range(9)}),
    ],
)
def test_a_bad_message_is_refused_where_it_is_built(msg_id, values):
    with pytest.raises(ValueError):
        msg(msg_id, **values)


def test_a_long_value_is_capped():
    m = msg("notifications.missions.stepsNotStarted", title="x" * 1000)
    assert len(m.values["title"]) == notify_text.VALUE_MAX


# ---- the row -------------------------------------------------------------------------------------


def _add(**kw):
    return notifications.add(project="", session_id="", engine="", **kw)


def test_add_stores_the_english_and_the_message_beside_it(monkeypatch):
    title = msg("notifications.missions.stepsNotStarted", title="Ship it")
    reason = msg("notifications.agentUpdates.failedReason")
    rec = _add(title=title, reason=reason, action_id="t:1")
    assert rec["title"] == "Mission steps not started: Ship it"
    assert rec["reason"] == reason.english()
    assert rec["text"] == {"title": title.stored(), "reason": reason.stored()}
    stored = next(r for r in notifications._read(notifications._notifications_path()))
    assert stored["text"] == rec["text"] and stored["title"] == rec["title"]


def test_a_row_of_plain_words_carries_no_message():
    rec = _add(title="A session's own title", reason="a rationale", action_id="t:2")
    assert "text" not in rec


def test_the_stored_english_is_capped_as_before():
    rec = _add(
        title=msg("notifications.missions.stepsNotStarted", title="y" * 300), action_id="t:3"
    )
    assert rec["title"] == ("Mission steps not started: " + "y" * 300)[: notifications.TITLE_MAX]


# ---- the bell ------------------------------------------------------------------------------------


def _row(**text) -> dict:
    return {"title": "stored title", "reason": "stored reason", "text": text}


def test_the_bell_renders_a_message_in_the_readers_language():
    row = _row(title=msg("notifications.missions.stepsNotStarted", title="Ship it").stored())
    de = notifications.localized_listing({"notifications": [row], "settled": [row]}, "de")
    for got in (de["notifications"][0], de["settled"][0]):
        assert got["title"] == i18n.t(
            "de", "notifications.missions.stepsNotStarted", {"title": "Ship it"}
        )
        assert got["title"] != "Mission steps not started: Ship it"
        assert got["reason"] == "stored reason"  # no message: as written
        assert "text" not in got  # the message never leaves the server


def test_english_reads_exactly_the_stored_words():
    row = _row(title=msg("notifications.missions.stepsNotStarted", title="Ship it").stored())
    got = notifications.localized_listing({"notifications": [row]}, "en")["notifications"][0]
    assert got["title"] == "stored title"


@pytest.mark.parametrize(
    "entry",
    [
        {"id": "notifications.gone.fromTheCatalog", "values": {}},
        {"id": "errors.upload.abandoned", "values": {}},
        {"id": "notifications.missions.stepsNotStarted"},
        {"id": "notifications.missions.stepsNotStarted", "values": {"title": {"x": 1}}},
        {"id": "notifications.missions.stepsNotStarted", "values": {}, "extra": 1},
        "notifications.missions.stepsNotStarted",
    ],
)
def test_a_message_the_server_cannot_render_shows_the_stored_words(entry):
    got = notify_text.localized(_row(title=entry), "de", title_max=120, reason_max=240)
    assert got["title"] == "stored title"


def test_old_rows_read_as_written():
    row = {"title": "old", "reason": "row"}
    assert notify_text.localized(row, "de", title_max=120, reason_max=240) == row


def test_the_rendered_words_are_capped():
    row = _row(
        title={"id": "notifications.missions.stepsNotStarted", "values": {"title": "z" * 240}}
    )
    got = notify_text.localized(row, "de", title_max=notifications.TITLE_MAX, reason_max=240)
    assert len(got["title"]) == notifications.TITLE_MAX


def test_the_bell_route_speaks_the_operators_language_and_english_in_process(auth_cfg, monkeypatch):
    from fastapi.testclient import TestClient

    from agent_sessions import asgi_call
    from agent_sessions.main import create_app

    _add(title=msg("notifications.missions.stepsNotStarted", title="Ship it"), action_id="t:4")
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    app = create_app(auth_cfg)
    c = TestClient(app, base_url="https://testserver")
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        follow_redirects=False,
        headers={"Origin": auth_cfg.origin},
    )
    assert r.status_code == 303
    german = i18n.t("de", "notifications.missions.stepsNotStarted", {"title": "Ship it"})
    rows = c.get("/api/pulse/notifications").json()["notifications"]
    assert [r["title"] for r in rows] == [german]
    assert all("text" not in r for r in rows)

    async def marked(scope, receive, send):
        if scope["type"] == "http":
            scope = {**scope, asgi_call.IN_PROCESS: True}
        await app(scope, receive, send)

    inner = TestClient(marked, base_url="https://testserver", cookies=c.cookies)
    rows = inner.get("/api/pulse/notifications").json()["notifications"]
    assert [r["title"] for r in rows] == ["Mission steps not started: Ship it"]


# ---- the push ------------------------------------------------------------------------------------


@pytest.fixture
def sent(monkeypatch):
    payloads: list[dict] = []
    monkeypatch.setattr(notifications, "_read_strict", lambda path: [{"id": "d"}])

    def send_all(payload, path, *, rows=None):
        payloads.append(json.loads(payload))
        return {"sent": 1, "pruned": 0, "failed": 0}

    monkeypatch.setattr(notifications, "_send_all", send_all)
    return payloads


def test_a_push_is_rendered_from_the_rows_message_not_its_stored_words(sent, monkeypatch):
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    row = {
        "title": "stored title",
        "project": "proj",
        "source": {"kind": "session", "id": "", "name": ""},
        "text": {"title": msg("notifications.missions.stepsNotStarted", title="Ship it").stored()},
    }
    notifications.fanout(row)
    want = i18n.t("de", "notifications.missions.stepsNotStarted", {"title": "Ship it"})
    assert sent[-1]["title"] == want
    assert sent[-1]["body"] == f"{i18n.t('de', 'notifications.source.session')} · proj"


def test_an_english_push_is_the_stored_words(sent, monkeypatch):
    monkeypatch.setattr(i18n, "effective_language", lambda: "en")
    row = {"title": "stored title", "project": "proj", "text": {}}
    notifications.fanout(row)
    assert sent[-1]["title"] == "stored title" and sent[-1]["body"] == "proj"


def test_an_unreadable_language_still_pushes_in_english(sent, monkeypatch):
    def broken():
        raise OSError("prefs")

    monkeypatch.setattr(i18n, "effective_language", broken)
    notifications.fanout({"title": "stored title", "project": ""})
    assert sent[-1]["title"] == "stored title"


def test_a_mission_push_is_fitted_to_the_words_it_sends(monkeypatch):
    # `push` budgets the retractions for the rendered title and hands `fanout` that same title.
    monkeypatch.setattr(i18n, "effective_language", lambda: "de")
    monkeypatch.setattr(notifications, "list_subscriptions", lambda path=None: [{"id": "d"}])
    fitted, shown = [], []
    monkeypatch.setattr(webpush, "fit_close", lambda pending, **f: fitted.append(f) or [])
    monkeypatch.setattr(
        notifications,
        "fanout",
        lambda rec, base_url="", path=None, close=(): shown.append(rec) or {"failed": 0},
    )
    row = {
        "title": "stored title",
        "project": "",
        "text": {"title": msg("notifications.missions.stepsNotStarted", title="Ship it").stored()},
    }
    notifications.push(row)
    want = i18n.t("de", "notifications.missions.stepsNotStarted", {"title": "Ship it"})
    assert fitted[-1]["title"] == want == shown[-1]["title"]
    assert "text" not in shown[-1]


# ---- needs-you rows --------------------------------------------------------------------------


def _needs_you(tmp_path, monkeypatch, sid: str, title: str, kind: str) -> dict:
    monkeypatch.setenv("AGENT_SESSIONS_NEEDS_YOU_DISMISSED", str(tmp_path / "dismissed.json"))
    fact = {
        "title": title,
        "project": "Alpha",
        "engine": "claude",
        "kind": kind,
        "action_id": "",
        "last_activity": 1000.0,
        "report_id": "",
    }
    notifications.sync_needs_you({sid: fact}, now=2000.0)
    return next(r for r in notifications.listing()["notifications"] if r.get("session_id") == sid)


@pytest.mark.parametrize("kind", sorted(notifications.KIND_REASON))
def test_a_needs_you_reason_reads_in_the_operators_language(tmp_path, monkeypatch, kind):
    # Hermes 10669: every needs-you episode's reason is a message, named or unnamed session alike.
    n = sorted(notifications.KIND_REASON).index(kind)
    sid = f"claude:aaaaaaaa-0000-0000-0000-0000000000{n:02d}"
    row = _needs_you(tmp_path, monkeypatch, sid, "Fix the login", kind)
    assert row["reason"] == notifications.KIND_REASON[kind]  # the stored English is unchanged
    assert "text" not in row  # and the row's shape too (test_hq_dispatch pins its keys)
    [shown] = notifications.localized_listing({"notifications": [row]}, "de")["notifications"]
    assert shown["reason"] == i18n.t("de", notifications.KIND_REASON_ID[kind])
    assert shown["reason"] != row["reason"]
    assert shown["title"] == "Fix the login"  # a session's own title is data
    [english] = notifications.localized_listing({"notifications": [row]}, "en")["notifications"]
    assert english["reason"] == row["reason"] and english["title"] == row["title"]


def test_an_unnamed_needs_you_session_reads_its_title_and_reason_in_german(tmp_path, monkeypatch):
    sid = "claude:aaaaaaaa-0000-0000-0000-0000000000ff"
    row = _needs_you(tmp_path, monkeypatch, sid, "", "approval")
    assert row["title"] == "A session needs you" and row["reason"] == "Waiting for your approval"
    [shown] = notifications.localized_listing({"notifications": [row]}, "de")["notifications"]
    assert shown["title"] == i18n.t("de", "notifications.sessions.needsYou")
    assert shown["reason"] == i18n.t("de", "notifications.needsYou.approval")
    assert notifications.push_title(row, "de") == shown["title"]
    assert notifications.push_title(row, "en") == "A session needs you"


def test_a_named_needs_you_push_keeps_the_sessions_title(tmp_path, monkeypatch):
    row = _needs_you(
        tmp_path, monkeypatch, "claude:aaaaaaaa-0000-0000-0000-0000000000fe", "Ship it", "choice"
    )
    assert notifications.push_title(row, "de") == "Ship it"


def test_rows_that_are_not_needs_you_rows_are_not_read_as_one():
    # The control: an old row with the same English but no needs-you mark, and a needs-you row
    # whose words are not the fixed ones, read as written.
    old = {"id": "o", "title": "A session needs you", "reason": "Waiting for your approval"}
    odd = {"id": "x", "needs_you": True, "title": "t", "reason": "something the agent said"}
    out = notifications.localized_listing({"notifications": [old, odd]}, "de")["notifications"]
    assert [(r["title"], r["reason"]) for r in out] == [
        ("A session needs you", "Waiting for your approval"),
        ("t", "something the agent said"),
    ]
    assert notifications.push_title(old, "de") == "A session needs you"


def test_every_needs_you_reason_has_its_message_word_for_word():
    assert set(notifications.KIND_REASON_ID) == set(notifications.KIND_REASON)
    for kind, english in notifications.KIND_REASON.items():
        assert _catalog("en")[notifications.KIND_REASON_ID[kind].split(".", 1)[1]] == english


def test_the_kind_words_are_translated_and_the_product_keeps_its_name():
    for kind, word in notify_source.LABEL.items():
        assert notify_source.kind_word(kind, "en") == brand.named(word)
        if kind != "battlelab":
            assert notify_source.kind_word(kind, "de") == _catalog("de")[f"source.{kind}"]
    assert notify_source.kind_word("battlelab", "de") == brand.named(
        notify_source.LABEL["battlelab"]
    )


# ---- the catalogs and the producers --------------------------------------------------------------


def test_english_and_german_hold_the_same_messages():
    en, de = _catalog("en"), _catalog("de")
    assert set(en) == set(de)
    assert list(en) == sorted(en) and list(de) == sorted(de)


def _sources() -> list[tuple[Path, ast.Module]]:
    return [(p, ast.parse(p.read_text("utf-8"))) for p in sorted(SRC.rglob("*.py"))]


def test_every_literal_message_id_is_in_the_catalog():
    en = _catalog("en")
    pattern = re.compile(r"notifications\.[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*")
    missing = []
    for path, tree in _sources():
        # A piece of an f-string is a prefix, not an id: the producer's tests render those.
        pieces = {id(v) for j in ast.walk(tree) if isinstance(j, ast.JoinedStr) for v in j.values}
        for node in ast.walk(tree):
            if id(node) in pieces:
                continue
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                if pattern.fullmatch(node.value) and node.value.split(".", 1)[1] not in en:
                    missing.append(f"{path.relative_to(SRC)}: {node.value}")
    assert missing == []


def _is_msg_call(node: ast.AST) -> bool:
    if not isinstance(node, ast.Call):
        return False
    f = node.func
    return (isinstance(f, ast.Name) and f.id in ("msg", "Msg")) or (
        isinstance(f, ast.Attribute) and f.attr == "msg"
    )


def test_no_producer_slices_joins_or_formats_a_message():
    # A str subclass makes losing the message silent: `m[:200]`, `m + "…"` and `f"{m}"` are plain
    # words, and the bell would show them in English for ever.
    lost = []
    for path, tree in _sources():
        for parent in ast.walk(tree):
            kids: list[ast.AST] = []
            if isinstance(parent, ast.Subscript):
                kids = [parent.value]
            elif isinstance(parent, ast.BinOp):
                kids = [parent.left, parent.right]
            elif isinstance(parent, ast.FormattedValue):
                kids = [parent.value]
            elif (
                isinstance(parent, ast.Call)
                and isinstance(parent.func, ast.Name)
                and parent.func.id == "str"
            ):
                kids = list(parent.args)
            for kid in kids:
                if _is_msg_call(kid):
                    lost.append(f"{path.relative_to(SRC)}:{kid.lineno}")
    assert lost == []


def test_the_german_catalog_fits_the_server_budget():
    import gzip

    raw = (LOCALES / "de" / "notifications.json").read_bytes()
    assert len(gzip.compress(raw, 9)) < 12_000


def test_msg_is_the_class_add_recognises():
    assert isinstance(msg("notifications.source.session"), Msg)
