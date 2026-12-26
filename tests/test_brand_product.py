"""The product's name in what the server writes for models, agents and the operator (#2551 W1)."""

from __future__ import annotations

import ast
import os
import subprocess
import sys
from pathlib import Path

import pytest

from agent_sessions import brand, prompts

SRC = Path(brand.__file__).parent
SOURCE = "https://git.northwind.example/ops"


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "state"))
    brand.reset()
    yield
    brand.reset()


@pytest.fixture
def renamed(tmp_path, monkeypatch):
    pack = tmp_path / "pack"
    pack.mkdir(mode=0o700)
    (pack / "brand.toml").write_text(
        f'id = "northwind"\nname = "Northwind Ops"\n[links]\nsource_url = "{SOURCE}"\n',
        encoding="utf-8",
    )
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
    return brand.init()


@pytest.fixture
def prefs_path(tmp_path):
    return tmp_path / "prefs.json"


NAMED = [p.id for p in prompts.REGISTRY if prompts.PRODUCT in p.default]


# --- prompts --------------------------------------------------------------------------------


def test_no_shipped_default_names_battlelab_literally():
    assert NAMED, "the product-naming prompts carry the placeholder"
    for p in prompts.REGISTRY:
        assert "BattleLab" not in p.default, p.id


@pytest.mark.parametrize("pid", NAMED)
def test_the_stock_wire_text_is_unchanged(pid, prefs_path):
    sent = prompts.effective(pid, prefs_path)
    assert prompts.PRODUCT not in sent and "BattleLab" in sent
    assert sent in prompts.effective_set(prefs_path)


@pytest.mark.parametrize("pid", NAMED)
def test_a_renamed_brand_names_itself_on_the_wire(pid, prefs_path, renamed):
    sent = prompts.effective(pid, prefs_path)
    assert "Northwind Ops" in sent and "BattleLab" not in sent and prompts.PRODUCT not in sent
    assert sent in prompts.effective_set(prefs_path)


@pytest.mark.parametrize("pid", NAMED)
def test_a_stored_copy_of_the_old_default_is_still_the_default(pid, prefs_path, renamed):
    old = prompts.get(pid).default.replace(prompts.PRODUCT, "BattleLab")
    prompts.set_value(pid, old, prefs_path)
    assert prompts.is_default(pid, prefs_path)
    assert "Northwind Ops" in prompts.effective(pid, prefs_path)


def test_the_operator_may_write_the_placeholder(prefs_path, renamed):
    prompts.set_value("chat_agent", 'Help with {product}. Reply as JSON: {"a": 1}', prefs_path)
    assert (
        prompts.effective("chat_agent", prefs_path)
        == 'Help with Northwind Ops. Reply as JSON: {"a": 1}'
    )


def test_the_gateway_accepts_a_rendered_prompt(prefs_path, renamed, monkeypatch):
    from agent_sessions import prefs, review

    monkeypatch.setattr(prefs, "_default_path", lambda: prefs_path)
    msg = {"role": "system", "content": prompts.effective("chat_agent", prefs_path)}
    review._assert_registered_system_prompts([msg])
    raw = {"role": "system", "content": prompts.get("chat_agent").default}  # unrendered
    with pytest.raises(Exception):  # noqa: B017 - whatever the gateway raises, it never sends
        review._assert_registered_system_prompts([raw])


# --- MCP servers --------------------------------------------------------------------------------


def test_a_stock_servers_env_is_unchanged():
    from agent_sessions import agent_tools, memory_mcp

    assert memory_mcp.PRODUCT_ENV not in agent_tools._with_base_env({})


def test_a_renamed_brands_servers_get_its_name(renamed):
    from agent_sessions import agent_tools, memory_mcp

    assert agent_tools._with_base_env({})[memory_mcp.PRODUCT_ENV] == "Northwind Ops"


@pytest.mark.parametrize(
    "module",
    ["artifacts_mcp", "secrets_mcp", "memory_mcp", "hq_report_mcp", "skills_mcp", "shelf_mcp"],
)
def test_each_mcp_server_names_the_product_it_is_given(module):
    """Started the way the CLIs start them (``-I``, the env the app passes)."""
    code = (
        f"import json, agent_sessions.{module} as m\n"
        "texts = [v for k, v in vars(m).items() if k.isupper() and isinstance(v, str)]\n"
        "texts += [v for k, v in vars(m).items() if k.isupper() and isinstance(v, dict)\n"
        "          for v in v.values() if isinstance(v, str)]\n"
        "for t in getattr(m, 'TOOLS', []):\n"
        "    texts.append(t.get('description', ''))\n"
        "print(json.dumps(texts))\n"
    )
    env = {
        "PATH": os.environ["PATH"],
        "HOME": os.environ.get("HOME", "/"),
        "AGENT_SESSIONS_PRODUCT": "Northwind Ops",
    }
    out = subprocess.run(
        [sys.executable, "-I", "-c", code], env=env, capture_output=True, text=True, check=True
    ).stdout
    assert "Northwind Ops" in out
    assert "BattleLab" not in out


# --- the operator's copy of a notification bundle -------------------------------------------------


def test_a_copied_bundle_is_headed_by_the_product(renamed):
    from agent_sessions import notify_routes

    text = notify_routes.compose([], set(), [], "https://ops.example")
    assert text.splitlines()[0] == "Northwind Ops · 0 events"


def test_a_stock_copy_is_unchanged():
    from agent_sessions import notify_routes

    assert notify_routes.compose([], set(), [], "https://x").startswith("BattleLab · 0 events")


# --- the ratchet: "BattleLab" in server strings may only go down ----------------------------------

#: Non-docstring string literals naming "BattleLab" outside :data:`PROTOCOL`: none (#2551 W1). Name
#: the product with ``brand.current().name``, ``brand.named()`` or ``{product}`` in model text.
#: Protocol identifiers in lowercase (``battlelab-shared``, ``battlelab_artifacts``) are not
#: counted.
ALLOWED = {"brand.py"}  # the built-in brand itself

#: The exact literals that keep the stock name on purpose, per module, and why. Each one is a wire
#: or file identifier a peer, a tool or an older install matches, or BattleLab's own service by
#: name (#2551, comment 171984). Renaming one breaks that match, so it stays; a new entry needs
#: the same kind of reason.
PROTOCOL: dict[str, dict[str, str]] = {
    "actions/call_webhook.py": {
        "X-BattleLab-Signature": "webhook header receivers verify",
        "X-BattleLab-Event": "webhook header receivers route on",
        "X-BattleLab-Delivery": "webhook header receivers dedupe on",
        "BattleLab-Automation": "the webhook User-Agent receivers filter on",
    },
    "analytics.py": {"BattleLab": "the stock edition's own Umami recipient and User-Agent"},
    "artifact_relay.py": {"the BattleLab relay": "BattleLab's relay service, by name"},
    "handoff.py": {
        "# Record from a session on another BattleLab instance": "the handoff record marker",
        "# Record from a session on another BattleLab": "the older handoff record marker",
    },
    "homefree/__main__.py": {
        "BattleLab's relay is not available in this edition: set endpoints.relay in the brand's "
        "brand.toml (or AGENT_SESSIONS_RELAY_URL)": "BattleLab's relay service, by name",
    },
    "homefree/appproxy.py": {"X-BattleLab-Home-Free": "the relay's header"},
    "mcp_check.py": {"BattleLab check": "the MCP clientInfo name servers see"},
    "mcp_egress.py": {
        " Refused by BattleLab\r\nContent-Length: 0\r\nConnection: close\r\n\r\n": (
            "an HTTP status line: ASCII bytes a brand name may not be"
        ),
    },
    "memory_mcp.py": {"BattleLab": "the stock name when the app passed none"},
    "native_protocol.py": {
        "BattleLab": "the app-server clientInfo title",
        "expected BattleLab's own opencode agent": "pinned by test_native_safety_table",
    },
    "opencode_lineage.py": {
        "// battlelab-lineage v1 — written by BattleLab (#2718). Regenerated; do not edit.": (
            "the generated plugin's marker line"
        ),
        "export const BattleLabLineage": "the generated plugin's export name",
    },
    "playbooks/materials.py": {"<!-- BattleLab playbook ": "the managed-region marker in files"},
}


def _literals(path: Path) -> list[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    docs = set()
    for node in ast.walk(tree):
        body = getattr(node, "body", None)
        if (
            isinstance(node, ast.Module | ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef)
            and body
            and isinstance(body[0], ast.Expr)
            and isinstance(body[0].value, ast.Constant)
        ):
            docs.add(id(body[0].value))
    return [
        node.value
        for node in ast.walk(tree)
        if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in docs
    ]


def _counts() -> dict[str, int]:
    out: dict[str, int] = {}
    for path in sorted(SRC.rglob("*.py")):
        rel = path.relative_to(SRC).as_posix()
        if rel in ALLOWED:
            continue
        kept = PROTOCOL.get(rel, {})
        n = 0
        for text in _literals(path):
            for literal in kept:
                if literal in text:
                    text = text.replace(literal, "")
            n += text.count("BattleLab")
        if n:
            out[rel] = n
    return out


def test_no_battlelab_literals_in_server_strings():
    assert _counts() == {}, (
        "new 'BattleLab' literals in server strings: name the product with brand.current().name, "
        "brand.named() or {product} in model text instead (#2551 W1). A wire or file identifier "
        "goes in PROTOCOL with its reason."
    )


def test_every_kept_literal_still_exists():
    stale = {
        rel: [literal for literal in kept if not any(literal in t for t in _literals(SRC / rel))]
        for rel, kept in PROTOCOL.items()
    }
    assert not {
        rel: gone for rel, gone in stale.items() if gone
    }, f"drop these from PROTOCOL, the code no longer has them: {stale}"


def test_a_rename_keeps_the_projects_folders_already_configured(tmp_path, monkeypatch):
    # First-run setup offers `~/<product>` only while no projects folder is configured (#2915);
    # an install that is later renamed or switches edition keeps the folders it has.
    from agent_sessions import prefs, project_dirs

    monkeypatch.setenv("AGENT_SESSIONS_PREFS", str(tmp_path / "prefs.json"))
    monkeypatch.delenv("AGENT_SESSIONS_PROJECT_ROOTS", raising=False)
    root = tmp_path / "home" / "BattleLab"
    root.mkdir(parents=True)
    prefs.set_project_roots([str(root)])
    assert brand.init().name == "BattleLab" and project_dirs.project_roots() == [str(root)]
    pack = tmp_path / "pack"
    pack.mkdir(mode=0o700)
    (pack / "brand.toml").write_text(
        f'id = "northwind"\nname = "Northwind Ops"\n[links]\nsource_url = "{SOURCE}"\n', "utf-8"
    )
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(pack))
    brand.reset()
    assert brand.init().name == "Northwind Ops"
    assert project_dirs.project_roots() == [str(root)]
