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

#: Non-docstring string literals naming "BattleLab", per module, today. #2614 L2 and the rest of
#: #2551 W1 drive these to zero; a module may only go DOWN, and a new module may not start. Lower
#: a count when you remove one (the test says so). Protocol identifiers are lowercase
#: (``battlelab-shared``, ``battlelab_artifacts``) and are not counted.
ALLOWED = {"brand.py"}  # the built-in brand itself


def _counts() -> dict[str, int]:
    out: dict[str, int] = {}
    for path in sorted(SRC.rglob("*.py")):
        rel = path.relative_to(SRC).as_posix()
        if rel in ALLOWED:
            continue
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
        n = 0
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Constant)
                and isinstance(node.value, str)
                and id(node) not in docs
            ):
                n += node.value.count("BattleLab")
        if n:
            out[rel] = n
    return out


BASELINE_FILE = Path(__file__).with_name("brand_literal_baseline.json")


def test_battlelab_literals_in_server_strings_only_go_down():
    import json

    baseline = json.loads(BASELINE_FILE.read_text(encoding="utf-8"))
    now = _counts()
    grew = {m: (baseline.get(m, 0), n) for m, n in now.items() if n > baseline.get(m, 0)}
    assert not grew, (
        f"new 'BattleLab' literals in server strings (baseline, now): {grew}. Name the product "
        "with brand.current().name (or {product} in a prompt) instead (#2551 W1)."
    )
    shrank = {m: (n, now.get(m, 0)) for m, n in baseline.items() if now.get(m, 0) < n}
    assert not shrank, f"lower the baseline in {BASELINE_FILE.name} to: {shrank}"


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
