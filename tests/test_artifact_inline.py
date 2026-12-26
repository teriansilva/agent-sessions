"""Artifacts on a relay-only (Home Free) box (#2508): the operator's link opens through the connect
page, and the preview is one self-contained document fetched over ``/api``."""

from __future__ import annotations

import base64
import re
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from agent_sessions import artifact_inline, artifact_store, files, prefs

SESSION = "claude:aaaaaaaa-0000-4000-8000-000000000001"
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)


@pytest.fixture(autouse=True)
def _fresh(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("AGENT_SESSIONS_FS_ROOT", str(home))
    monkeypatch.setenv("AGENT_SESSIONS_PREFS", str(tmp_path / "prefs.json"))
    monkeypatch.setenv("AGENT_SESSIONS_PROJECTS", str(tmp_path / "projects.json"))
    monkeypatch.setenv("AGENT_SESSIONS_HOME", str(tmp_path / "app"))
    monkeypatch.delenv("AGENT_SESSIONS_CONNECT_URL", raising=False)
    files.reset_capabilities_for_test()
    prefs.set_artifacts_enabled(True)
    yield


@pytest.fixture
def proj(tmp_path) -> Path:
    p = tmp_path / "home" / "proj"
    p.mkdir()
    return p


@pytest.fixture
def origin(proj) -> artifact_store.Origin:
    return artifact_store.Origin(
        engine="claude", session_key=SESSION, phys_key=SESSION, cwd=str(proj)
    )


def publish(origin, proj, tree: dict[str, bytes | str], name: str = "dist") -> dict:
    root = proj / name
    for rel, body in tree.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(body.encode() if isinstance(body, str) else body)
    return artifact_store.publish(origin, {"path": name, "title": "T", "why": "w"})


def doc(aid: str, rel: str = "", **kw) -> str:
    entry, manifest = artifact_store.revision_manifest(aid)
    return artifact_inline.build(entry, manifest, rel, **kw)


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


# ---- the operator's link ---------------------------------------------------------------------


def _homefree(tmp_path: Path) -> None:
    d = tmp_path / "app" / "homefree"
    d.mkdir(parents=True, exist_ok=True)
    (d / "access_key").write_text("k")


@pytest.mark.parametrize(
    "origin_url", ["http://127.0.0.1:8765", "http://[::1]:8765", "http://localhost:8765"]
)
def test_a_relay_only_box_links_through_the_connect_page(origin_url, tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_ORIGIN", origin_url)
    _homefree(tmp_path)
    assert artifact_store.operator_url("5449-5592-2107-4372") == (
        "https://battlelabos.com/connect/library/artifacts/5449-5592-2107-4372"
    )


def test_the_link_does_not_depend_on_the_agent_socket(tmp_path, monkeypatch):
    """The access key file is the signal: no socket (an agent restarting) changes nothing."""
    monkeypatch.setenv("AGENT_SESSIONS_ORIGIN", "http://127.0.0.1:8765")
    monkeypatch.setenv("AGENT_SESSIONS_HOMEFREE_PEER_SOCKET", str(tmp_path / "gone.sock"))
    _homefree(tmp_path)
    assert artifact_store.operator_url("5449-5592-2107-4372").startswith("https://battlelabos.com/")


def test_the_installer_connect_url_alone_marks_the_box(monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_ORIGIN", "http://127.0.0.1:8765")
    monkeypatch.setenv("AGENT_SESSIONS_CONNECT_URL", "https://connect.example.org/c/")
    assert artifact_store.operator_url("5449-5592-2107-4372") == (
        "https://connect.example.org/c/library/artifacts/5449-5592-2107-4372"
    )


@pytest.mark.parametrize("bad", ["javascript:alert(1)", "http://evil.example/c", "ftp://x/y"])
def test_an_unusable_connect_url_falls_back_to_the_default(bad, monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_ORIGIN", "http://127.0.0.1:8765")
    monkeypatch.setenv("AGENT_SESSIONS_CONNECT_URL", bad)
    assert artifact_store.operator_url("5449-5592-2107-4372").startswith(
        "https://battlelabos.com/connect/"
    )


def test_a_loopback_box_without_home_free_keeps_its_origin(monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_ORIGIN", "http://127.0.0.1:8765")
    assert artifact_store.operator_url("5449-5592-2107-4372") == (
        "http://127.0.0.1:8765/artifacts/5449-5592-2107-4372/"
    )


def test_a_direct_box_with_home_free_keeps_its_origin(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_SESSIONS_ORIGIN", "https://box.example.org")
    monkeypatch.setenv("AGENT_SESSIONS_CONNECT_URL", "https://battlelabos.com/connect")
    _homefree(tmp_path)
    assert artifact_store.operator_url("5449-5592-2107-4372") == (
        "https://box.example.org/artifacts/5449-5592-2107-4372/"
    )


def test_every_producer_hands_out_the_connect_link(origin, proj, tmp_path, monkeypatch):
    """The agent's tool reply, HQ's search and the mission shelf all read `view()["url"]`."""
    from agent_sessions import artifact_broker, artifacts_mcp

    monkeypatch.setenv("AGENT_SESSIONS_ORIGIN", "http://127.0.0.1:8765")
    _homefree(tmp_path)
    a = publish(origin, proj, {"index.html": "<h1>x</h1>"})
    want = f"https://battlelabos.com/connect/library/artifacts/{a['id']}"
    assert a["url"] == want
    assert artifact_store.get(a["id"])["url"] == want
    (listed,) = artifact_store.list_artifacts()["items"]
    assert listed["url"] == want
    agent_view = artifact_broker._agent_view(a)
    assert agent_view["url"] == want
    assert want in artifacts_mcp._line(agent_view)
    assert "127.0.0.1" not in artifacts_mcp._line(agent_view)


# ---- the self-contained document --------------------------------------------------------------


def test_stylesheets_scripts_and_images_are_folded_in(origin, proj):
    a = publish(
        origin,
        proj,
        {
            "index.html": (
                '<!doctype html><html><head><link rel="stylesheet" href="css/site.css">'
                '<script src="js/app.js"></script></head><body>'
                '<img src="img/a.png" alt="a"> &copy; <!-- keep -->'
                '<p style="background:url(img/a.png)">x</p></body></html>'
            ),
            "css/site.css": "@import 'base.css';h1{background:url(../img/a.png)}",
            "css/base.css": "body{color:rgb(1, 2, 3)}",
            "js/app.js": "window.ran = 1; var s = '</script>';",
            "img/a.png": PNG,
        },
    )
    out = doc(a["id"])
    uri = f"data:image/png;base64,{b64(PNG)}"
    assert '<style>body{color:rgb(1, 2, 3)}h1{background:url("' + uri + '")}</style>' in out
    assert "window.ran = 1; var s = '<\\/script>';</script>" in out
    assert f'<img src="{uri}" alt="a">' in out
    assert f'style="background:url(&quot;{uri}&quot;)"' in out
    assert "&copy; <!-- keep -->" in out  # untouched markup is copied byte for byte
    assert 'href="css/site.css"' not in out and 'src="js/app.js"' not in out


def test_import_cycles_and_depth_stop(origin, proj):
    a = publish(
        origin,
        proj,
        {
            "index.html": '<link rel="stylesheet" href="a.css">',
            "a.css": "@import url(b.css);.a{}",
            "b.css": "@import 'a.css' screen;.b{}",
        },
    )
    out = doc(a["id"])
    assert "/* @import cycle */.b{}.a{}" in out


def test_media_imports_keep_their_media(origin, proj):
    a = publish(
        origin,
        proj,
        {
            "index.html": '<link rel="stylesheet" href="a.css">',
            "a.css": "@import 'p.css' print;",
            "p.css": ".p{}",
        },
    )
    assert "@media print{.p{}}" in doc(a["id"])


def test_srcset_poster_and_nested_paths(origin, proj):
    a = publish(
        origin,
        proj,
        {
            "docs/index.html": (
                '<img srcset="../img/a.png 1x, ../img/missing.png 2x" src="../img/a.png">'
                '<video poster="../img/a.png"></video>'
            ),
            "img/a.png": PNG,
        },
    )
    out = doc(a["id"], "docs/")
    uri = f"data:image/png;base64,{b64(PNG)}"
    assert f'srcset="{uri} 1x, ../img/missing.png 2x"' in out
    assert f'poster="{uri}"' in out


def test_defer_scripts_run_last_in_order_and_modules_stay(origin, proj):
    a = publish(
        origin,
        proj,
        {
            "index.html": (
                '<html><body><script defer src="d1.js"></script><script src="c.js"></script>'
                '<script type="module" src="m.js"></script>'
                '<script defer src="d2.js"></script><p>end</p></body></html>'
            ),
            "d1.js": "d1()",
            "d2.js": "d2()",
            "c.js": "c()",
            "m.js": "import './x.js'",
        },
    )
    out = doc(a["id"])
    assert out.index("c()") < out.index("<p>end</p>") < out.index("d1()") < out.index("d2()")
    assert '<script type="module" src="m.js"></script>' in out
    assert out.endswith("</body></html>")


@pytest.mark.parametrize(
    "ref",
    [
        "../outside.css",
        "/root.css",
        "https://cdn.example/x.css",
        "//cdn.example/x.css",
        "data:text/css,h1{}",
        "missing.css",
    ],
)
def test_references_outside_the_revision_are_left_alone(origin, proj, ref):
    a = publish(origin, proj, {"index.html": f'<link rel="stylesheet" href="{ref}">'})
    assert doc(a["id"]) == f'<link rel="stylesheet" href="{ref}">'


def test_the_cap_counts_the_final_document_and_every_repeat(origin, proj):
    blob = bytes(range(256)) * 400  # 100 KiB → ~137 KiB as base64
    a = publish(
        origin,
        proj,
        {"index.html": '<img src="b.bin"><img src="b.bin">', "b.bin": blob},
    )
    one = len(b64(blob))
    with pytest.raises(artifact_inline.TooLarge):
        doc(a["id"], limit=one + one // 2)  # one copy fits, the repeat does not
    assert doc(a["id"], limit=3 * one).count(b64(blob)) == 2


def test_an_oversize_file_is_refused_before_it_is_read(origin, proj, monkeypatch):
    a = publish(origin, proj, {"index.html": '<img src="big.png">', "big.png": PNG * 50})
    reads = []
    real = artifact_inline._Files.read

    def counting(self, f):
        reads.append(f.key)
        return real(self, f)

    monkeypatch.setattr(artifact_inline._Files, "read", counting)
    with pytest.raises(artifact_inline.TooLarge):
        doc(a["id"], limit=200)
    assert "big.png" not in reads


def test_a_file_artifact_becomes_a_page(origin, proj):
    (proj / "pic.png").write_bytes(PNG)
    a = artifact_store.publish(origin, {"path": str(proj / "pic.png"), "title": "P", "why": "w"})
    assert f'<img src="data:image/png;base64,{b64(PNG)}"' in doc(a["id"])


# ---- the route ----------------------------------------------------------------------------------


@pytest.fixture
def client(auth_cfg):
    from agent_sessions.main import create_app

    return TestClient(create_app(auth_cfg), base_url="https://your-domain.example")


def _login(c, cfg) -> None:
    r = c.post(
        "/login",
        data={"username": "marcus", "password": "hunter2"},
        headers={"Origin": cfg.origin},
        follow_redirects=False,
    )
    assert r.status_code == 303


def test_the_route_needs_sign_in_and_answers_inert_text(client, auth_cfg, origin, proj):
    a = publish(
        origin, proj, {"index.html": '<link rel="stylesheet" href="s.css">', "s.css": "h1{}"}
    )
    url = f"/api/artifacts/{a['id']}/inline"
    assert client.get(url).status_code in (401, 403)
    _login(client, auth_cfg)
    r = client.get(url)
    assert r.status_code == 200
    assert r.text == "<style>h1{}</style>"
    assert r.headers["content-type"].startswith("text/plain")
    assert r.headers["x-content-type-options"] == "nosniff"
    assert r.headers["content-security-policy"].startswith("sandbox ")
    missing = client.get(url, params={"path": "nope.html"})
    assert missing.status_code == 404
    assert client.get("/api/artifacts/1234-5678/inline").status_code == 404


def test_the_route_pins_a_revision_and_reports_the_cap(client, auth_cfg, origin, proj, monkeypatch):
    first = publish(origin, proj, {"index.html": "one"})
    (proj / "dist" / "index.html").write_text("two")
    artifact_store.publish(
        origin, {"path": "dist", "title": "T", "why": "w", "artifact_id": first["id"]}
    )
    _login(client, auth_cfg)
    assert client.get(f"/api/artifacts/{first['id']}@1/inline").text == "one"
    assert client.get(f"/api/artifacts/{first['id']}/inline").text == "two"
    monkeypatch.setattr(artifact_inline, "MAX_DOCUMENT", 1)
    real = artifact_inline.build
    monkeypatch.setattr(artifact_inline, "build", lambda *a, **k: real(*a, **{**k, "limit": 1}))
    r = client.get(f"/api/artifacts/{first['id']}/inline")
    assert r.status_code == 413 and "Too large to preview through the relay" in r.json()["detail"]


def test_a_markdown_file_carries_its_renderer_inline(
    client, auth_cfg, origin, proj, tmp_path, monkeypatch
):
    from agent_sessions.routes import artifacts as routes

    assets = tmp_path / "assets"
    assets.mkdir()
    (assets / "artifact-md.js").write_text("window.mdRendered=1")
    (assets / "artifact-md.css").write_text(".md{color:red}")
    monkeypatch.setattr(routes, "_RENDERER_DIR", assets)
    routes._renderer_cache.clear()
    (proj / "README.md").write_text("# Hello")
    a = artifact_store.publish(origin, {"path": str(proj / "README.md"), "title": "R", "why": "w"})
    _login(client, auth_cfg)
    out = client.get(f"/api/artifacts/{a['id']}/inline").text
    assert "window.mdRendered=1" in out and ".md{color:red}" in out
    assert "/assets/artifact-md" not in out and "/static/nightjar/tokens.css" not in out
    assert "--bg-0" in out  # the theme tokens are folded in too
    assert re.search(r'class="md-dl" href="data:[^"]*;base64,', out)
    assert "# Hello" in out


def test_one_pinned_revision_serves_every_dependency(origin, proj):
    """A publish after the manifest is pinned changes nothing in that document: the entry and its
    stylesheet always come from the same revision."""
    a = publish(
        origin, proj, {"index.html": '<link rel="stylesheet" href="s.css">', "s.css": ".v1{}"}
    )
    entry, manifest = artifact_store.revision_manifest(a["id"])
    (proj / "dist" / "s.css").write_text(".v2{}")
    artifact_store.publish(
        origin, {"path": "dist", "title": "T", "why": "w", "artifact_id": a["id"]}
    )
    assert artifact_inline.build(entry, manifest, "") == "<style>.v1{}</style>"
    assert doc(a["id"]) == "<style>.v2{}</style>"


def test_the_file_visit_cap_bounds_the_work(origin, proj, monkeypatch):
    a = publish(
        origin,
        proj,
        {
            "index.html": "".join(f'<img src="{i}.png">' for i in range(5)),
            **{f"{i}.png": PNG for i in range(5)},
        },
    )
    monkeypatch.setattr(artifact_inline, "MAX_VISITS", 3)
    with pytest.raises(artifact_inline.TooLarge):
        doc(a["id"])


def test_an_oversize_markdown_file_is_refused_before_it_is_read(origin, proj, monkeypatch):
    """Markdown carries its text AND a download copy: both are charged before the one read."""
    (proj / "big.md").write_text("# big\n" + "x" * 4000)
    a = artifact_store.publish(origin, {"path": str(proj / "big.md"), "title": "B", "why": "w"})
    reads = []
    real = artifact_inline._Files.read

    def counting(self, f):
        reads.append(f.key)
        return real(self, f)

    monkeypatch.setattr(artifact_inline._Files, "read", counting)
    with pytest.raises(artifact_inline.TooLarge):
        doc(a["id"], limit=2000, markdown=lambda served, data, uri: "<p>x</p>")
    assert reads == []


def test_a_markdown_file_is_read_once(origin, proj, monkeypatch):
    (proj / "r.md").write_text("# r")
    a = artifact_store.publish(origin, {"path": str(proj / "r.md"), "title": "R", "why": "w"})
    reads = []
    real = artifact_inline._Files.read

    def counting(self, f):
        reads.append(f.key)
        return real(self, f)

    monkeypatch.setattr(artifact_inline._Files, "read", counting)
    out = doc(a["id"], markdown=lambda served, data, uri: f'<a href="{uri}">{data.decode()}</a>')
    assert reads == ["r.md"] and "# r" in out and "data:" in out


def test_srcset_keeps_data_urls_whole():
    """A `data:` URL's comma is part of the URL, never a candidate separator."""
    files = artifact_inline._Files(None, {})
    uri = f"data:image/png;base64,{b64(PNG)}"
    assert artifact_inline._srcset(files, "index.html", f"{uri} 1x") == f"{uri} 1x"
    both = f"{uri} 1x, {uri} 2x"
    assert artifact_inline._srcset(files, "index.html", both) == both


def test_srcset_rewrites_only_the_resolved_spans(origin, proj):
    inline_uri = f"data:image/png;base64,{b64(PNG)}"
    a = publish(
        origin,
        proj,
        {
            "index.html": f'<img srcset="{inline_uri} 1x,img/a.png 2x , nope.png 3x">',
            "img/a.png": PNG,
        },
    )
    out = doc(a["id"])
    assert f'srcset="{inline_uri} 1x,{inline_uri} 2x , nope.png 3x"' in out
