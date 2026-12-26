"""The pages the server renders itself in the UI's language (#2614 L2): sign-in, the second factor,
the password change, the device-link approval and the attribution. Their words come from the
`server` catalogs through the templates' `t` / `t_markup`. The page speaks the operator's explicit
choice, else the visitor's browser (`page_lang`), and English reads as it did before."""

from __future__ import annotations

import json
import re
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from agent_sessions import i18n, main, prefs
from agent_sessions.main import create_app

REPO = Path(__file__).resolve().parent.parent
TEMPLATES = REPO / "src" / "agent_sessions" / "templates"
EN = json.loads((REPO / "web" / "src" / "locales" / "en" / "server.json").read_text("utf-8"))
DE = json.loads((REPO / "web" / "src" / "locales" / "de" / "server.json").read_text("utf-8"))


@pytest.fixture
def prefs_path(tmp_home, monkeypatch):
    p = tmp_home / ".config" / "as" / "prefs.json"
    monkeypatch.setenv("AGENT_SESSIONS_PREFS", str(p))
    return p


def _render(name: str, accept: str | None = None, **ctx) -> str:
    request = SimpleNamespace(headers={"accept-language": accept} if accept else {})
    return main._TEMPLATES.env.get_template(f"{name}.html").render(request=request, **ctx)


def _text(page: str) -> str:
    """What a reader sees: no tags, no head, entities decoded, spaces folded."""
    import html as _html

    body = re.sub(r"<(head|svg|script)\b.*?</\1>", " ", page, flags=re.S)
    return re.sub(r"\s+", " ", _html.unescape(re.sub(r"<[^>]+>", " ", body))).strip()


def test_every_key_a_page_names_is_in_the_catalog():
    """A template or route naming a missing key would show its bare id: caught here, not live."""
    named: set[str] = set()
    for f in [*TEMPLATES.glob("*.html"), REPO / "src/agent_sessions/routes/auth.py"]:
        src = f.read_text("utf-8")
        named |= set(re.findall(r'"server\.([A-Za-z0-9_.]+)"', src))
        named |= set(re.findall(r'_page_t\(request, "([A-Za-z0-9_.]+)"\)', src))
    assert named, "no page names a server key"
    assert sorted(named - set(EN)) == []
    assert set(DE) <= set(EN)


def test_the_pages_speak_the_visitors_language_when_the_operator_chose_auto(prefs_path):
    prefs.set_ui_language("auto")
    login = _render("login", "de-DE,de;q=0.9", error=None, next="/")
    assert '<html lang="de">' in login
    for key in ("page.secure", "login.callsign", "login.title", "login.username", "login.submit"):
        assert DE[key] in login, key
    assert "Authenticate, Commander" not in login and ">Sign in<" not in login
    # the QR panel's words ride on the panel for /static/link.js, the time left a placeholder
    assert 'data-msg-waiting="Warte auf Freigabe… {time}"' in login
    assert f"<title>BattleLab — {DE['login.pageTitle'].split(' — ')[1]}</title>" in login

    assert DE["totp.title"] in _render("login_totp", "de", error=None, next="/")
    assert DE["password.title"] in _render("change_password", "de", error=None)
    for mode, key in (("approved", "link.approved.title"), ("denied", "link.denied.title"),
                      ("gone", "link.gone.title")):  # fmt: skip
        assert DE[key] in _render("link_approve", "de", mode=mode), mode


def test_an_explicit_choice_wins_over_the_browser(prefs_path):
    prefs.set_ui_language("en")
    login = _render("login", "de-DE", error=None, next="/")
    assert '<html lang="en">' in login and "Authenticate, Commander" in login


def test_english_reads_as_before(prefs_path):
    """Every English string is the one the template held before (the catalog's English is it)."""
    login = _text(_render("login", None, error="invalid credentials", next="/"))
    for words in ("Secure terminal // Access", "Authenticate, Commander", "Username", "Password",
                  "invalid credentials", "Sign in", "or", "Sign in with your phone",
                  "Open BattleLab on your already-signed-in phone and scan this code — no password"
                  " needed."):  # fmt: skip
        assert words in login, words
    confirm = _text(_render("link_approve", None, mode="confirm", requester_ip="1.2.3.4"))
    assert (
        "Security // Device link Approve sign-in on a new device? A new client is asking to sign"
        " in to your BattleLab account using this phone's session. Device unknown Address"
        " 1.2.3.4 ⚠ Approving grants the new device full access to your sessions and terminals."
        " Only approve a device you just opened. Deny Approve"
    ) in confirm


def test_the_warning_keeps_its_emphasis_and_nothing_else_is_markup(prefs_path):
    prefs.set_ui_language("auto")
    page = _render("link_approve", "de", mode="confirm", requester_ua="<script>x</script>")
    assert "<b>vollen Zugriff</b>" in page
    assert "<script>x" not in page and "&lt;script&gt;x&lt;/script&gt;" in page


def test_t_markup_escapes_all_but_the_named_tags(monkeypatch, tmp_path):
    root = tmp_path / "locales"
    (root / "en").mkdir(parents=True)
    (root / "en" / "demo.json").write_text(
        json.dumps({"warn": "Give <0>full</0> & <1>more</1> <b>raw</b>"}), "utf-8"
    )
    monkeypatch.setattr(i18n, "_default", lambda: i18n.Catalogs(root))
    assert i18n.t_markup("en", "demo.warn", ("b",)) == (
        "Give <b>full</b> &amp; more &lt;b&gt;raw&lt;/b&gt;"
    )
    with pytest.raises(ValueError):
        i18n.t_markup("en", "demo.warn", ("a",))


def test_the_neutral_wording_drops_the_commander(prefs_path, monkeypatch):
    monkeypatch.setattr(i18n, "neutral_style", lambda: True)
    login = _render("login", None, error=None, next="/")
    assert "Commander" not in login
    assert f'<h2 class="page-title">{EN["login.title_neutral"]}<span' in login


def test_the_sign_in_errors_follow_the_page(prefs_path, auth_cfg):
    prefs.set_ui_language("auto")
    c = TestClient(create_app(auth_cfg), base_url="https://testserver")
    headers = {"Origin": "https://your-domain.example", "Accept-Language": "de"}
    r = c.post("/login", data={"username": "nobody", "password": "x"}, headers=headers)
    assert r.status_code == 401
    assert DE["login.error.invalid"] in r.text and "invalid credentials" not in r.text
    headers["Accept-Language"] = "fr"
    r = c.post("/login", data={"username": "nobody", "password": "x"}, headers=headers)
    assert "invalid credentials" in r.text
