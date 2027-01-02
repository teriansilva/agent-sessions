"""Validate a bundle snapshot into a normalized playbook (#1190).

**Unknown-field policy: reject, at every level.** An unknown key anywhere — manifest, flow, step,
checklist item, runbook frontmatter, template — makes the whole bundle invalid. A key added by a
later format may be a restriction, and a reader that skips it grants what the author meant to
withhold (the plugin manifest's rule, and its strict reader, `manifest._Reader`).

**Format policy.** `format` is an integer. Higher than this build's `schema.FORMAT` is refused as
"needs a newer BattleLab". Supported versions retain their own rules; no automatic upgrade.

**Symbolic checks at load, concrete checks at binding** (#1190 round 1). Here a probe argument is a
reference to a declared variable or to an ancestor step's declared output, and it is checked for
key presence (required keys present, no unknown key, optional keys may be absent — exactly as
`missions.validate_probe_args` treats them) and for type fit. The resolved VALUE is checked at
binding (#1191) by `missions.validate_probe_args`, the one authoritative function. A literal is
admitted only in an argument that chooses no target (`schema.LITERAL_ARGS`), and there it IS a
concrete value, so it goes through that argument's own contract from `missions.PROBE_ARG_SCHEMA`.

Nothing here opens a file, a socket or a process: it reads the in-memory `tree.Tree`.
"""

from __future__ import annotations

import contextlib
import copy
import tomllib
from collections.abc import Iterator
from typing import Any

from .. import brand, error_text, missions, templates
from ..error_text import said
from ..plugins.manifest import (
    ManifestError,
    _Reader,
    anchored_path,
    compile_id_pattern,
    relative_path,
)
from ..variable_names import VARIABLE_NAME_MAX
from . import schema, step_prompts
from .errors import PlaybookFormatError
from .tree import Tree, check_segment

# --- small readers -------------------------------------------------------------------------------


@contextlib.contextmanager
def _in(where: str) -> Iterator[None]:
    """Prefix every error raised inside with the file it concerns."""
    try:
        yield
    except ManifestError as e:
        field = f"{where}: {e.field}" if e.field else where
        raise PlaybookFormatError(field, e.reason) from None


def _fail(where: str, reason: str) -> PlaybookFormatError:
    return PlaybookFormatError(where, reason)


def _prose(r: _Reader, key: str, *, max_len: int, required: bool = False) -> str:
    """Free text that may span lines: bounded, and free of control characters other than tab and
    newline (the template store's own rule, `templates._CONTROL_RE`)."""
    v = r.raw(key, ... if required else "")
    where = r._f(key)
    if not isinstance(v, str) or len(v) > max_len:
        raise _fail(
            where,
            said(
                f"must be a string of at most {max_len} characters",
                "errorsPlaybookFormat.validate.stringMostCharacters",
                maxLen=str(max_len),
            ),
        )
    if templates._CONTROL_RE.search(v) or templates._SURROGATE_RE.search(v) or "\r" in v:
        raise _fail(
            where,
            said(
                "must not contain control characters",
                "errorsPlaybookFormat.validate.containControlCharacters",
            ),
        )
    if required and not v.strip():
        raise _fail(where, said("is required", "errorsPlaybookFormat.validate.required"))
    return v


def _records(r: _Reader, key: str, *, max_items: int) -> list[_Reader]:
    """An array of tables, each wrapped in its own strict reader."""
    v = r.raw(key, [])
    where = r._f(key)
    if not isinstance(v, list):
        raise _fail(
            where, said("must be a list of tables", "errorsPlaybookFormat.validate.listTables")
        )
    if len(v) > max_items:
        raise _fail(
            where,
            said(
                f"has more than {max_items} entries",
                "errorsPlaybookFormat.validate.moreEntries",
                maxItems=str(max_items),
            ),
        )
    return [_Reader(item, f"{where}[{i}]") for i, item in enumerate(v)]


def _toml(tree: Tree, rel: str, *, max_bytes: int) -> dict:
    data = tree.files.get(rel)
    if data is None:
        raise _fail(rel, said("is missing", "errorsPlaybookFormat.validate.missing"))
    if len(data) > max_bytes:
        raise _fail(
            rel,
            said(
                f"is larger than {max_bytes} bytes",
                "errorsPlaybookFormat.validate.largerBytes",
                maxBytes=str(max_bytes),
            ),
        )
    try:
        return tomllib.loads(data.decode("utf-8"))
    except UnicodeDecodeError:
        raise _fail(rel, said("is not UTF-8", "errorsPlaybookFormat.validate.utf")) from None
    except tomllib.TOMLDecodeError as e:
        raise _fail(
            rel, said(f"does not parse: {e}", "errorsPlaybookFormat.validate.doesParse", e=str(e))
        ) from None
    except RecursionError:
        raise _fail(
            rel, said("is nested too deeply", "errorsPlaybookFormat.validate.nestedTooDeeply")
        ) from None


def _format(doc: dict, where: str) -> dict:
    v = doc.get("format")
    if isinstance(v, bool) or not isinstance(v, int):
        raise _fail(
            f"{where}: format",
            said(
                f"must be the integer {schema.FORMAT}",
                "errorsPlaybookFormat.validate.integer",
                format=str(schema.FORMAT),
            ),
        )
    if v > schema.FORMAT:
        raise _fail(
            f"{where}: format",
            said(
                f"format {v} needs a newer {brand.current().name}",
                "errorsPlaybookFormat.validate.formatNeedsNewer",
                v=str(v),
                product=brand.current().name,
            ),
        )
    while v not in schema.SUPPORTED_FORMATS:
        migrate = schema.MIGRATIONS.get(v)
        if migrate is None:
            raise _fail(
                f"{where}: format",
                said(
                    f"format {v} is not supported",
                    "errorsPlaybookFormat.validate.formatSupported",
                    v=str(v),
                ),
            )
        doc = migrate(doc)
        v += 1
    return doc


def _text_tokens(
    text: str,
    where: str,
    variables: dict[str, dict],
    *,
    strict_unknown: bool = True,
    secret_paths: bool = False,
) -> list[str]:
    """The declared, non-secret variables `text` interpolates, in order.

    A `secret` variable is REFUSED (#1096 §3: a secret is never substituted into anything a
    bundle renders — materials, runbooks, briefs, templates). `{{steps.…}}` is refused too: an
    observed output may only narrow a probe target, never become prose. With `strict_unknown`
    an undeclared `{{name}}` is an error; without it (a verbatim material) it is literal text.
    `{{secret_path:<name>}}` is refused unless `secret_paths` (a format-3 template material), and
    there it must name a declared secret variable.
    """
    if schema.STEP_TOKEN_RE.search(text):
        raise _fail(
            where,
            said(
                "a step output may only be referenced from a probe argument",
                "errorsPlaybookFormat.validate.stepOutputMayReferenced",
            ),
        )
    for m in schema.SECRET_PATH_RE.finditer(text):
        if not secret_paths:
            raise _fail(
                where,
                said(
                    "a secret file path may only be referenced from a template material "
                    f"(format {schema.SECRET_PATH_FORMAT} or later)",
                    "errorsPlaybookFormat.validate.secretFilePathMay",
                    secretPathFormat=str(schema.SECRET_PATH_FORMAT),
                ),
            )
        var = variables.get(m.group(1))
        if var is None or var["kind"] != "secret":
            raise _fail(
                where,
                said(
                    f"{m.group(0)} must name a declared secret variable",
                    "errorsPlaybookFormat.validate.nameDeclaredSecretVariable",
                    ref=str(m.group(0)),
                ),
            )
    names: list[str] = []
    for m in schema.VAR_TOKEN_RE.finditer(text):
        name = m.group(1)
        var = variables.get(name)
        if var is None:
            if strict_unknown:
                raise _fail(
                    where,
                    said(
                        f"references an undeclared variable {{{{{name}}}}}",
                        "errorsPlaybookFormat.validate.referencesUndeclaredVariable",
                        var=str(name),
                    ),
                )
            continue
        if var["kind"] == "secret":
            raise _fail(
                where,
                said(
                    f"interpolates the secret variable {{{{{name}}}}} — a secret is never rendered "
                    "into bundle text; reference it through a connection's credential instead",
                    "errorsPlaybookFormat.validate.interpolatesSecretVariableSecret",
                    name=str(name),
                ),
            )
        if name not in names:
            names.append(name)
    return names


# --- manifest blocks -----------------------------------------------------------------------------


def _identity(r: _Reader) -> dict:
    t = r.table("identity")
    out = {
        "id": t.str("id", pattern=schema.PLAYBOOK_ID_RE),
        "name": t.str("name", max_len=schema.NAME_MAX),
        "publisher": t.str("publisher", max_len=schema.LABEL_MAX),
        "version": t.str("version", pattern=schema.VERSION_RE),
        "domain": t.str("domain", pattern=schema.DOMAIN_RE),
        "summary": t.str("summary", "", max_len=schema.SUMMARY_MAX),
    }
    t.done()
    return out


def _variable_default(
    v: dict, raw: Any, where: str, *, max_len: int = schema.DEFAULT_MAX, multiline: bool = False
) -> Any:
    """Validate a typed value. Bundle defaults keep their original bounds; a binding may use
    the existing variable library's larger text bound and multiline text policy."""
    vtype = v["type"]
    if vtype == "int":
        if isinstance(raw, bool) or not isinstance(raw, int) or abs(raw) > schema.INT_ABS_MAX:
            raise _fail(
                where,
                said(
                    "must be an integer (not a boolean)",
                    "errorsPlaybookFormat.validate.integerBoolean",
                ),
            )
        return raw
    if vtype == "bool":
        if not isinstance(raw, bool):
            raise _fail(
                where, said("must be true or false", "errorsPlaybookFormat.validate.trueFalse")
            )
        return raw
    if not isinstance(raw, str) or len(raw) > max_len:
        raise _fail(
            where,
            said(
                f"must be a string of at most {max_len} characters",
                "errorsPlaybookFormat.validate.stringMostCharacters",
                maxLen=str(max_len),
            ),
        )
    allowed = "\n\t" if multiline else ""
    if any((ord(c) < 0x20 or ord(c) == 0x7F) and c not in allowed for c in raw):
        raise _fail(
            where,
            said(
                "must not contain control characters",
                "errorsPlaybookFormat.validate.containControlCharacters",
            ),
        )
    if vtype == "enum" and raw not in v["choices"]:
        raise _fail(
            where,
            said(
                "must be one of the declared choices",
                "errorsPlaybookFormat.validate.oneDeclaredChoices",
            ),
        )
    if vtype == "url":
        try:
            missions._arg_url("variable", v["name"], raw)
        except missions.MissionError as e:
            raise _fail(where, error_text.of(e)) from None
    if vtype == "path":
        # The manifest's own path rules: relative, or absolute / `~/`-anchored, and in every case
        # segment-safe — no glob character, no `..`, no `.`, no empty segment.
        try:
            (anchored_path if raw.startswith(("/", "~/")) else relative_path)(raw, where)
        except ManifestError:
            raise _fail(
                where,
                said(
                    "must be a path with no glob characters, '..', '.' or empty segments",
                    "errorsPlaybookFormat.validate.pathGlobCharactersEmpty",
                ),
            ) from None
    if v["pattern"] is not None and not compile_id_pattern(v["pattern"], where).match(raw):
        raise _fail(
            where,
            said(
                "does not match the variable's pattern",
                "errorsPlaybookFormat.validate.doesMatchVariablePattern",
            ),
        )
    return raw


def _variables(r: _Reader) -> dict[str, dict]:
    out: dict[str, dict] = {}
    for vr in _records(r, "variables", max_items=schema.MAX_VARIABLES):
        name = vr.str("name", pattern=schema.VARIABLE_NAME_RE, max_len=VARIABLE_NAME_MAX)
        if name in out:
            raise _fail(
                vr._f("name"),
                said(
                    f"duplicate variable {name!r}",
                    "errorsPlaybookFormat.validate.duplicateVariable",
                    name=repr(name),
                ),
            )
        kind = vr.str("kind", "text", one_of=frozenset(schema.VARIABLE_KINDS))
        vtype = vr.str("type", "text", one_of=schema.VARIABLE_TYPES)
        if kind == "secret" and vtype != "text":
            raise _fail(
                vr._f("type"),
                said(
                    "a secret variable is text; it takes no other type",
                    "errorsPlaybookFormat.validate.secretVariableTextTakes",
                ),
            )
        v = {
            "name": name,
            "kind": kind,
            "type": vtype,
            "label": vr.str("label", name, max_len=schema.LABEL_MAX),
            "help": vr.str("help", "", max_len=schema.HELP_MAX),
            "required": vr.bool("required", False),
            "pattern": None,
            "choices": [],
            "default": None,
        }
        if vr.has("pattern"):
            if vtype not in ("text", "path"):
                raise _fail(
                    vr._f("pattern"),
                    said(
                        "only a text or path variable takes a pattern",
                        "errorsPlaybookFormat.validate.textPathVariableTakes",
                    ),
                )
            compile_id_pattern(vr.raw("pattern"), vr._f("pattern"))
            v["pattern"] = vr.raw("pattern")
        if vtype == "enum":
            choices = list(vr.strs("choices", max_items=schema.MAX_CHOICES))
            if not choices:
                raise _fail(
                    vr._f("choices"),
                    said(
                        "an enum variable needs at least one choice",
                        "errorsPlaybookFormat.validate.enumVariableNeedsLeast",
                    ),
                )
            for i, c in enumerate(choices):
                if len(c) > schema.DEFAULT_MAX or any(ord(ch) < 0x20 for ch in c):
                    raise _fail(
                        f"{vr._f('choices')}[{i}]",
                        said("is not a valid choice", "errorsPlaybookFormat.validate.validChoice"),
                    )
            v["choices"] = choices
        elif vr.has("choices"):
            raise _fail(
                vr._f("choices"),
                said(
                    "only an enum variable takes choices",
                    "errorsPlaybookFormat.validate.enumVariableTakesChoices",
                ),
            )
        for key in ("default", "example"):
            if not vr.has(key):
                continue
            if kind == "secret":
                # The whole point of #1090's secret kind: no secret value is ever written into a
                # definition. A bundle is a definition someone else authored.
                raise _fail(
                    vr._f(key),
                    said(
                        f"a secret variable has no {key}",
                        "errorsPlaybookFormat.validate.secretVariable",
                        key=str(key),
                    ),
                )
            v[key] = _variable_default(v, vr.raw(key), vr._f(key))
        vr.done()
        out[name] = v
    return out


def _whole_var_ref(value: Any) -> str | None:
    if isinstance(value, str):
        m = schema.VAR_TOKEN_RE.fullmatch(value)
        if m:
            return m.group(1)
    return None


def _connections(
    r: _Reader, variables: dict[str, dict], targets: dict[str, str]
) -> dict[str, dict]:
    out: dict[str, dict] = {}
    for cr in _records(r, "connections", max_items=schema.MAX_CONNECTIONS):
        name = cr.str("name", pattern=schema.CONNECTION_NAME_RE)
        if name in out:
            raise _fail(
                cr._f("name"),
                said(
                    f"duplicate connection {name!r}",
                    "errorsPlaybookFormat.validate.duplicateConnection",
                    name=repr(name),
                ),
            )
        kind = cr.str("kind", one_of=schema.CONNECTION_KINDS)
        params: dict[str, str] = {}
        for pname, (required, vtype) in schema.CONNECTION_PARAMS[kind].items():
            if not cr.has(pname):
                if required:
                    raise _fail(
                        cr._f(pname),
                        said(
                            f"a {kind} connection requires {pname}",
                            "errorsPlaybookFormat.validate.connectionRequires",
                            kind=str(kind),
                            pname=str(pname),
                        ),
                    )
                continue
            raw = cr.raw(pname)
            ref = _whole_var_ref(raw)
            if ref is None:
                raise _fail(
                    cr._f(pname),
                    said(
                        "must be exactly one {{variable}} reference — a bundle never supplies a "
                        "literal endpoint",
                        "errorsPlaybookFormat.validate.exactlyOneVariableReference",
                    ),
                )
            var = variables.get(ref)
            if var is None:
                raise _fail(
                    cr._f(pname),
                    said(
                        f"references an undeclared variable {{{{{ref}}}}}",
                        "errorsPlaybookFormat.validate.referencesUndeclaredVariable",
                        var=str(ref),
                    ),
                )
            if var["kind"] == "secret" or var["type"] != vtype:
                raise _fail(
                    cr._f(pname),
                    said(
                        f"must reference a {vtype} text variable",
                        "errorsPlaybookFormat.validate.referenceTextVariable",
                        vtype=str(vtype),
                    ),
                )
            params[pname] = ref
            targets.setdefault(ref, f"connection {name!r} {pname}")
        credential = None
        if cr.has("credential"):
            credential = cr.str(
                "credential", pattern=schema.VARIABLE_NAME_RE, max_len=VARIABLE_NAME_MAX
            )
            var = variables.get(credential)
            if var is None or var["kind"] != "secret":
                raise _fail(
                    cr._f("credential"),
                    said(
                        "must name a declared secret variable",
                        "errorsPlaybookFormat.validate.mustNameDeclaredSecret",
                    ),
                )
        label = cr.str("label", name, max_len=schema.LABEL_MAX)
        _text_tokens(label, cr._f("label"), variables)
        conn = {
            "name": name,
            "kind": kind,
            "label": label,
            "params": params,
            "credential": credential,
            "verify": cr.str("verify", "none", one_of=schema.CONNECTION_VERIFY[kind]),
        }
        cr.done()
        out[name] = conn
    return out


def _material_path(value: Any, where: str) -> str:
    path = relative_path(value, where)
    if len(path) > schema.PATH_MAX:
        raise _fail(
            where,
            said(
                f"is longer than {schema.PATH_MAX}",
                "errorsPlaybookFormat.validate.longer",
                pathMax=str(schema.PATH_MAX),
            ),
        )
    for seg in path.split("/"):
        check_segment(seg, where)
    return path


def _materials(r: _Reader) -> dict[str, dict]:
    out: dict[str, dict] = {}
    for mr in _records(r, "materials", max_items=schema.MAX_MATERIALS):
        path = _material_path(mr.raw("path"), mr._f("path"))
        if path in out:
            raise _fail(
                mr._f("path"),
                said(
                    f"duplicate material {path!r}",
                    "errorsPlaybookFormat.validate.duplicateMaterial",
                    path=repr(path),
                ),
            )
        kind = mr.str("kind", schema.MATERIAL_FILE, one_of=schema.MATERIAL_KINDS)
        disposition = mr.str("disposition", "managed", one_of=schema.DISPOSITIONS)
        m: dict[str, Any] = {"path": path, "kind": kind, "disposition": disposition}
        if kind == schema.MATERIAL_ALIAS:
            # §11: an alias is a DECLARATION that deploy turns into a link. Its target is one path
            # component naming another declared file material in the same directory, and the
            # instruction files an engine reads sit at the workspace root — so both are single
            # segments. Never absolute, never `..`, never a file the bundle does not ship.
            if "/" in path:
                raise _fail(
                    mr._f("path"),
                    said(
                        "an instruction alias sits at the bundle's root",
                        "errorsPlaybookFormat.validate.instructionAliasSitsBundle",
                    ),
                )
            target = mr.raw("target")
            if not isinstance(target, str) or "/" in target or target in ("", ".", ".."):
                raise _fail(
                    mr._f("target"),
                    said(
                        "must be one path component naming a declared material in the same "
                        "directory",
                        "errorsPlaybookFormat.validate.onePathComponentNaming",
                    ),
                )
            check_segment(target, mr._f("target"))
            if disposition != "managed":
                raise _fail(
                    mr._f("disposition"),
                    said(
                        "an instruction alias is always managed",
                        "errorsPlaybookFormat.validate.instructionAliasAlwaysManaged",
                    ),
                )
            if not (path.endswith(".md") and target.endswith(".md")):
                raise _fail(
                    mr._f("path"),
                    said(
                        "an instruction alias and its target are .md files",
                        "errorsPlaybookFormat.validate.instructionAliasTargetMd",
                    ),
                )
            m["target"] = target
        else:
            m["template"] = mr.bool("template", False)
        mr.done()
        out[path] = m
    return out


def _cross_check_materials(
    tree: Tree, materials: dict[str, dict], variables: dict, fmt: int
) -> None:
    prefix = f"{schema.MATERIALS_DIR}/"
    on_disk = {p[len(prefix) :] for p in tree.files if p.startswith(prefix)}
    dirs = {p[len(prefix) :] for p in tree.dirs if p.startswith(prefix)}
    for path, m in materials.items():
        where = f"{schema.MANIFEST_NAME}: materials[{path}]"
        if m["kind"] == schema.MATERIAL_ALIAS:
            if path in on_disk or path in dirs:
                raise _fail(
                    where,
                    said(
                        "an instruction alias is declared, never shipped as a file",
                        "errorsPlaybookFormat.validate.instructionAliasDeclaredNever",
                    ),
                )
            target = materials.get(m["target"])
            if target is None:
                raise _fail(
                    where,
                    said(
                        f"alias target {m['target']!r} is not a declared material",
                        "errorsPlaybookFormat.validate.aliasTargetDeclaredMaterial",
                        target=repr(m["target"]),
                    ),
                )
            if target["kind"] != schema.MATERIAL_FILE:
                raise _fail(
                    where,
                    said(
                        "an instruction alias may not target another alias",
                        "errorsPlaybookFormat.validate.instructionAliasMayTarget",
                    ),
                )
            continue
        if path not in on_disk:
            raise _fail(
                where,
                said(
                    f"is not a file under {prefix}",
                    "errorsPlaybookFormat.validate.fileUnder",
                    prefix=str(prefix),
                ),
            )
    for path in sorted(on_disk):
        m = materials.get(path)
        if m is None or m["kind"] != schema.MATERIAL_FILE:
            raise _fail(
                f"{prefix}{path}",
                said(
                    "is not declared in playbook.toml materials",
                    "errorsPlaybookFormat.validate.declaredPlaybookTomlMaterials",
                ),
            )
        data = tree.files[f"{prefix}{path}"]
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            if m["template"]:
                raise _fail(
                    f"{prefix}{path}",
                    said(
                        "a template material must be UTF-8 text",
                        "errorsPlaybookFormat.validate.templateMaterialUtfText",
                    ),
                ) from None
            continue
        # A rendered material may name only declared, non-secret variables. A verbatim one is never
        # rendered, but a secret's token in it is refused all the same: nothing about a verbatim
        # file should ever look like a place a secret goes.
        _text_tokens(
            text,
            f"{prefix}{path}",
            variables,
            strict_unknown=m["template"],
            secret_paths=m["template"] and fmt >= schema.SECRET_PATH_FORMAT,
        )


def _capabilities(r: _Reader) -> dict[str, bool]:
    t = r.table("capabilities", required=False)
    if t is None:
        return {}
    out: dict[str, bool] = {}
    for key in sorted(str(k) for k in t.t):
        if key not in schema.REQUESTABLE_CAPABILITIES:
            continue  # reported by done() as an unknown field
        out[key] = t.bool(key)
    t.done()
    return out


def _requires(r: _Reader) -> dict:
    t = r.table("requires", required=False)
    if t is None:
        return {"binaries": [], "capabilities": [], "connections": []}
    out = {
        "binaries": list(
            t.strs("binaries", pattern=schema.BINARY_NAME_RE, max_items=schema.MAX_BINARIES)
        ),
        "capabilities": list(t.strs("capabilities", one_of=schema.ENGINE_CAPABILITIES)),
        "connections": list(t.strs("connections", pattern=schema.CONNECTION_NAME_RE)),
    }
    t.done()
    return out


def _rituals(r: _Reader) -> list[dict]:
    out: list[dict] = []
    for rr in _records(r, "rituals", max_items=schema.MAX_RITUALS):
        ritual = {
            "name": rr.str("name", pattern=schema.FILE_ID_RE),
            "runbook": rr.str("runbook", pattern=schema.FILE_ID_RE),
            "schedule": rr.str("schedule", one_of=schema.RITUAL_SCHEDULES),
        }
        rr.done()
        if any(x["name"] == ritual["name"] for x in out):
            raise _fail(
                rr._f("name"),
                said(
                    f"duplicate ritual {ritual['name']!r}",
                    "errorsPlaybookFormat.validate.duplicateRitual",
                    name=repr(ritual["name"]),
                ),
            )
        out.append(ritual)
    return out


# --- runbooks and templates ----------------------------------------------------------------------


def _dir_files(tree: Tree, dirname: str, suffix: str, max_items: int) -> list[tuple[str, str]]:
    """`(id, relpath)` for every file in a flat bundle directory; anything else refuses."""
    if dirname not in tree.dirs:
        return []
    out: list[tuple[str, str]] = []
    for name in tree.listdir(dirname):
        rel = f"{dirname}/{name}"
        if rel not in tree.files:
            raise _fail(
                rel,
                said(
                    f"{dirname}/ holds only {suffix} files",
                    "errorsPlaybookFormat.validate.holdsFiles",
                    dirname=str(dirname),
                    suffix=str(suffix),
                ),
            )
        stem = name[: -len(suffix)] if name.endswith(suffix) else ""
        if not schema.FILE_ID_RE.fullmatch(stem):
            raise _fail(
                rel,
                said(
                    f"must be named <id>{suffix} with a lowercase id",
                    "errorsPlaybookFormat.validate.namedIdLowercaseId",
                    suffix=str(suffix),
                ),
            )
        out.append((stem, rel))
    if len(out) > max_items:
        raise _fail(
            dirname,
            said(
                f"has more than {max_items} files",
                "errorsPlaybookFormat.validate.moreFiles",
                maxItems=str(max_items),
            ),
        )
    return out


def _runbook(tree: Tree, rid: str, rel: str, variables: dict, connections: dict) -> dict:
    data = tree.files[rel]
    if len(data) > schema.MAX_RUNBOOK_BYTES:
        raise _fail(
            rel,
            said(
                f"is larger than {schema.MAX_RUNBOOK_BYTES} bytes",
                "errorsPlaybookFormat.validate.runbookLargerBytes",
                maxRunbookBytes=str(schema.MAX_RUNBOOK_BYTES),
            ),
        )
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise _fail(rel, said("is not UTF-8", "errorsPlaybookFormat.validate.utf")) from None
    # Typed frontmatter (#863 §3) in TOML between `+++` fences: the one parser the standard
    # library has, so the frontmatter is exactly as strict as the manifest.
    if not text.startswith("+++\n"):
        raise _fail(
            rel,
            said(
                "must start with a +++ frontmatter block",
                "errorsPlaybookFormat.validate.startFrontmatterBlock",
            ),
        )
    end = text.find("\n+++\n", 3)
    if end < 0:
        raise _fail(
            rel,
            said(
                "frontmatter block is not closed with +++",
                "errorsPlaybookFormat.validate.frontmatterBlockClosed",
            ),
        )
    try:
        front = tomllib.loads(text[4 : end + 1])
    except tomllib.TOMLDecodeError as e:
        raise _fail(
            rel,
            said(
                f"frontmatter does not parse: {e}",
                "errorsPlaybookFormat.validate.frontmatterDoesParse",
                e=str(e),
            ),
        ) from None
    except RecursionError:
        raise _fail(
            rel,
            said(
                "frontmatter is nested too deeply",
                "errorsPlaybookFormat.validate.frontmatterNestedTooDeeply",
            ),
        ) from None
    body = text[end + 5 :]
    with _in(rel):
        fr = _Reader(front, "")
        if fr.has("id") and fr.str("id", pattern=schema.FILE_ID_RE) != rid:
            raise _fail(
                "id",
                said("must equal the file name", "errorsPlaybookFormat.validate.equalFileName"),
            )
        fr.raw("id", None)
        out: dict[str, Any] = {
            "id": rid,
            "title": fr.str("title", max_len=schema.NAME_MAX),
            "trigger": fr.str("trigger", one_of=schema.RUNBOOK_TRIGGERS),
            "caps": {},
            "bail": [],
            "requires": {"connections": [], "capabilities": []},
        }
        caps = fr.table("caps", required=False)
        if caps is not None:
            for key, (lo, hi) in schema.RUNBOOK_CAPS.items():
                if caps.has(key):
                    out["caps"][key] = caps.int(key, lo=lo, hi=hi)
            caps.done()
        bail = fr.strs("bail", max_items=schema.MAX_BAIL)
        for i, b in enumerate(bail):
            if len(b) > schema.BAIL_MAX:
                raise _fail(
                    f"bail[{i}]",
                    said(
                        f"is longer than {schema.BAIL_MAX} characters",
                        "errorsPlaybookFormat.validate.longerCharacters",
                        bailMax=str(schema.BAIL_MAX),
                    ),
                )
        out["bail"] = list(bail)
        _text_tokens(out["title"], "title", variables)
        for i, b in enumerate(bail):
            _text_tokens(b, f"bail[{i}]", variables)
        req = fr.table("requires", required=False)
        if req is not None:
            conns = list(req.strs("connections", pattern=schema.CONNECTION_NAME_RE))
            for c in conns:
                if c not in connections:
                    raise _fail(
                        "requires.connections",
                        said(
                            f"{c!r} is not a declared connection",
                            "errorsPlaybookFormat.validate.declaredConnection",
                            c=repr(c),
                        ),
                    )
            out["requires"] = {
                "connections": conns,
                "capabilities": list(req.strs("capabilities", one_of=schema.ENGINE_CAPABILITIES)),
            }
            req.done()
        fr.done()
    out["variables"] = _text_tokens(body, rel, variables)
    out["body"] = body
    return out


def _template(tree: Tree, tid: str, rel: str, variables: dict) -> dict:
    """A bundle template, adapted to `templates.validate`'s editable shape (#1190 round 1).

    Variable metadata (type, help, pattern, choices) lives only in `playbook.toml`; the template
    file carries name, description, tags and body. The adapter derives the field records from
    the body's references — name, label, default, `source`, `kind` — and hands the result to
    `templates.validate` unchanged, so the template store's validator is the one that decides.
    Bundled template IMAGES are refused: `templates.validate` accepts only host-local
    upload paths, and a portable image reference is a later decision.
    """
    doc = _toml(tree, rel, max_bytes=schema.MAX_TOML_BYTES)
    with _in(rel):
        tr = _Reader(doc, "")
        if tr.has("images"):
            raise _fail(
                "images",
                said(
                    "bundled template images are not supported",
                    "errorsPlaybookFormat.validate.bundledTemplateImagesSupported",
                ),
            )
        body = tr.raw("body")
        name = tr.raw("name")
        description = tr.raw("description", "")
        tags = tr.raw("tags", [])
        tr.done()
    if not isinstance(body, str):
        raise _fail(
            f"{rel}: body", said("must be a string", "errorsPlaybookFormat.validate.string")
        )
    refs = _text_tokens(body, f"{rel}: body", variables)
    for key, value in (("name", name), ("description", description)):
        if isinstance(value, str):
            _text_tokens(value, f"{rel}: {key}", variables)
    fields = []
    for ref in refs:
        var = variables[ref]
        default = var["default"]
        if isinstance(default, bool):
            default = "true" if default else "false"
        fields.append(
            {
                "name": ref,
                "label": var["label"],
                "default": "" if default is None else str(default),
                "required": var["required"],
                "source": "template",
                "kind": "text",  # a secret was refused above
            }
        )
    editable = {
        "name": name,
        "description": description,
        "tags": tags,
        "body": body,
        "fields": fields,
        "images": [],
    }
    try:
        validated = templates.validate(editable, check_files=False)
    except templates.TemplateError as e:
        raise _fail(rel, error_text.of(e)) from None
    return {"id": tid, **validated}


# --- flows ---------------------------------------------------------------------------------------


def _item_key(r: _Reader, *, format: int) -> str:
    key = r.str("key", pattern=schema.ITEM_KEY_RE, max_len=schema.ITEM_KEY_MAX)
    if (
        (format >= schema.VALUES_FORMAT and key.startswith(schema.GIVES_KEY_PREFIX))
        or key.startswith(schema.ITEM_KEY_RESERVED_PREFIXES)
        or key in schema.ITEM_KEY_RESERVED
        or schema.ITEM_KEY_FORBIDDEN_SUBSTRING in key
    ):
        raise _fail(
            r._f("key"),
            said(
                f"{key!r} is reserved for keys the mission store mints",
                "errorsPlaybookFormat.validate.reservedKeysMissionStore",
                key=repr(key),
            ),
        )
    return key


def _actor(r: _Reader, *, format: int) -> dict:
    t = r.table("actor")
    kind = t.str("kind", one_of=schema.ACTOR_KINDS)
    out: dict[str, Any] = {"kind": kind}
    if kind == schema.ACTOR_AGENT and format >= schema.ROLE_FORMAT:
        for name in ("engine", "model"):
            if t.has(name):
                raise _fail(
                    t._f(name),
                    said(
                        "a format 5 step names a role, not an engine or model",
                        "errorsPlaybookFormat.validate.formatStepNamesRole",
                    ),
                )
    elif kind == schema.ACTOR_AGENT:
        out["engine"] = t.str("engine", pattern=schema.ENGINE_REF_RE)
        model = t.str("model", schema.MODEL_DEFAULT, max_len=96)
        if model != schema.MODEL_DEFAULT and not schema.MODEL_REF_RE.fullmatch(model):
            raise _fail(
                t._f("model"),
                said(
                    f"has an invalid shape: {model!r}",
                    "errorsPlaybookFormat.validate.invalidModelShape",
                    model=repr(model),
                ),
            )
        out["model"] = model
    elif kind == schema.ACTOR_EXTERNAL:
        out["label"] = t.str("label", "external", max_len=schema.LABEL_MAX)
    t.done()
    return out


def _step(sr: _Reader, *, format: int, variables: dict) -> dict:
    step: dict[str, Any] = {
        "id": sr.str("id", pattern=schema.STEP_ID_RE),
        "title": sr.str("title", max_len=schema.ITEM_TITLE_MAX),
        "brief": _prose(sr, "brief", max_len=schema.BRIEF_MAX),
        "actor": _actor(sr, format=format),
        "after": list(sr.strs("after", pattern=schema.STEP_ID_RE, max_items=schema.MAX_AFTER)),
        "memory": sr.str("memory", "none", one_of=schema.MEMORY_MODES),
        "outputs": list(sr.strs("outputs", one_of=frozenset(schema.SLOT_TYPES))),
        "checklist": [],
        "rework": None,
        "distinct_from": [],
        "skills": [],
        "role": None,
    }
    if sr.has("prompts"):
        if format < schema.DIRECT_PROMPT_FORMAT:
            raise _fail(
                sr._f("prompts"),
                said(
                    "direct prompts require flow format 4",
                    "errorsPlaybookFormat.validate.directPromptsRequireFlow",
                ),
            )
        prompts = [
            step_prompts.read(pr, variables)
            for pr in _records(sr, "prompts", max_items=schema.MAX_PROMPTS_PER_STEP)
        ]
        ids = [prompt["id"] for prompt in prompts]
        if len(ids) != len(set(ids)):
            raise _fail(
                sr._f("prompts"),
                said(
                    "prompt IDs must be distinct within a step",
                    "errorsPlaybookFormat.validate.promptIdsDistinctWithin",
                ),
            )
        parts = [step["brief"], *(prompt["body"] for prompt in prompts)]
        if (
            len("\n\n".join(part for part in parts if part.strip()))
            > schema.MAX_INITIAL_INSTRUCTION
        ):
            raise _fail(
                sr._f("prompts"),
                said(
                    "composed initial instruction exceeds the runtime bound",
                    "errorsPlaybookFormat.validate.composedInitialInstructionExceeds",
                ),
            )
        step["prompts"] = prompts
    for ir in _records(sr, "checklist", max_items=schema.MAX_ITEMS_PER_STEP):
        probe = missions.canonical_probe(ir.raw("probe"))
        if not isinstance(probe, str) or probe not in schema.AUTHOR_PROBES:
            raise _fail(
                ir._f("probe"),
                said(
                    f"unknown probe kind {probe!r}",
                    "errorsPlaybookFormat.validate.unknownProbeKind",
                    probe=repr(probe),
                ),
            )
        args = ir.raw("probe_args", {})
        if not isinstance(args, dict):
            raise _fail(
                ir._f("probe_args"), said("must be a table", "errorsPlaybookFormat.validate.table")
            )
        item = {
            "key": _item_key(ir, format=format),
            "title": ir.str("title", max_len=schema.ITEM_TITLE_MAX),
            "probe": probe,
            "required": ir.bool("required", True),
            "probe_args": dict(args),
            "_where": ir.where,
        }
        ir.done()
        step["checklist"].append(item)
    rw = sr.table("rework", required=False)
    if rw is not None:
        step["rework"] = {
            "to": rw.str("to", pattern=schema.STEP_ID_RE),
            "when": rw.str("when", pattern=schema.ITEM_KEY_RE, max_len=schema.ITEM_KEY_MAX),
            "max_rounds": rw.int(
                "max_rounds", lo=schema.REWORK_ROUNDS_MIN, hi=schema.REWORK_ROUNDS_MAX
            ),
        }
        rw.done()
    roles = format >= schema.ROLE_FORMAT
    for dr in _records(sr, "distinct_from", max_items=schema.MAX_DISTINCT_FROM):
        d = {
            "step": dr.str("step", pattern=schema.STEP_ID_RE),
            "constraint": dr.str(
                "constraint",
                one_of=schema.DISTINCT_CONSTRAINTS_ROLE if roles else schema.DISTINCT_CONSTRAINTS,
            ),
        }
        dr.done()
        if d in step["distinct_from"]:
            raise _fail(
                dr.where,
                said(
                    "duplicate distinct_from entry",
                    "errorsPlaybookFormat.validate.duplicateDistinctEntry",
                ),
            )
        step["distinct_from"].append(d)
    if roles:
        if sr.has("skills"):
            raise _fail(
                sr._f("skills"),
                said(
                    "format 5 lists a step's skills in role.skills",
                    "errorsPlaybookFormat.validate.formatListsStepSkills",
                ),
            )
        rt = sr.table("role", required=False)
        if rt is not None and step["actor"]["kind"] != schema.ACTOR_AGENT:
            raise _fail(
                sr._f("role"),
                said(
                    "only an agent step has a role", "errorsPlaybookFormat.validate.agentStepRole"
                ),
            )
        if step["actor"]["kind"] == schema.ACTOR_AGENT:
            skills: list[str] = []
            grade = None
            if rt is not None:
                skills = list(
                    rt.strs("skills", pattern=schema.SKILL_REF_RE, max_items=schema.MAX_SKILLS)
                )
                grade = rt.str("min_grade", None, one_of=frozenset(schema.GRADES))
                rt.done()
            step["role"] = {"skills": skills, "min_grade": grade}
    elif step["actor"]["kind"] == schema.ACTOR_AGENT:
        # The pure read normaliser (#1654): a format ≤4 agent step is PRESENTED as a role with no
        # skills (its references stay advisory in `skills`, never promoted) and its recorded
        # engine/model as a non-binding `legacy_hint`. Nothing is written back; every consumer
        # that binds asks `schema.binding_role`, which ignores this view.
        step["role"] = {
            "skills": [],
            "min_grade": None,
            "legacy_hint": {"engine": step["actor"]["engine"], "model": step["actor"]["model"]},
        }
    for kr in _records(sr, "skills", max_items=schema.MAX_SKILLS):
        skill = {
            "id": kr.str("id", pattern=schema.SKILL_ID_RE),
            "revision": kr.str("revision", None, pattern=schema.VERSION_RE),
            "required": kr.bool("required", False),
        }
        kr.done()
        step["skills"].append(skill)
    step["_where"] = sr.where
    if format >= schema.VALUES_FORMAT:
        _values(sr, step)
    sr.done()
    return step


def _values(sr: _Reader, step: dict) -> None:
    """What the step hands over and gets (format 6, #3054), plus the one check it gets for handing
    something over. An earlier format has neither key, so its normalized form (and every digest
    over it) is byte for byte what it was."""
    gives: list[dict] = []
    for gr in _records(sr, "gives", max_items=schema.MAX_GIVES):
        name = gr.str("name", pattern=schema.VALUE_NAME_RE)
        if name in schema.SLOT_TYPES:
            raise _fail(
                gr._f("name"),
                said(
                    f"{name!r} is the name of a fact the server checks itself; choose another",
                    "errorsPlaybookFormat.validate.valueNameReserved",
                    name=repr(name),
                ),
            )
        if any(g["name"] == name for g in gives):
            raise _fail(
                gr._f("name"),
                said(
                    f"this step already hands over {name!r}",
                    "errorsPlaybookFormat.validate.valueNameTwice",
                    name=repr(name),
                ),
            )
        typ = gr.str("type", "text", one_of=frozenset(schema.VALUE_TYPES))
        choices = gr.raw("choices", [])
        if typ == "choice":
            if (
                not isinstance(choices, list)
                or not schema.VALUE_CHOICES_MIN <= len(choices) <= schema.VALUE_CHOICES_MAX
                or any(
                    not isinstance(c, str)
                    or not c.strip()
                    or c != c.strip()
                    or len(c) > schema.VALUE_CHOICE_MAX
                    or not c.isprintable()
                    for c in choices
                )
                or len(set(choices)) != len(choices)
            ):
                raise _fail(
                    gr._f("choices"),
                    said(
                        f"must be {schema.VALUE_CHOICES_MIN} to {schema.VALUE_CHOICES_MAX} "
                        "different one-line entries of at most "
                        f"{schema.VALUE_CHOICE_MAX} characters",
                        "errorsPlaybookFormat.validate.valueChoices",
                        lo=str(schema.VALUE_CHOICES_MIN),
                        hi=str(schema.VALUE_CHOICES_MAX),
                        max=str(schema.VALUE_CHOICE_MAX),
                    ),
                )
        elif gr.has("choices"):
            raise _fail(
                gr._f("choices"),
                said(
                    "only a value of type choice has choices",
                    "errorsPlaybookFormat.validate.valueChoicesOnly",
                ),
            )
        about = gr.str("about", "", max_len=schema.VALUE_ABOUT_MAX)
        if about and not about.isprintable():
            raise _fail(
                gr._f("about"),
                said("must be one line of text", "errorsPlaybookFormat.validate.valueAbout"),
            )
        # Shown to the agent and the operator as it stands: nothing in it is ever filled in.
        for text, key in [(about, "about"), *((c, "choices") for c in choices)]:
            _text_tokens(text, gr._f(key), {})
        gives.append(
            {
                "name": name,
                "type": typ,
                "about": about,
                "optional": gr.bool("optional", False),
                "choices": list(choices) if typ == "choice" else [],
            }
        )
        gr.done()
    if gives and step["actor"]["kind"] != schema.ACTOR_AGENT:
        raise _fail(
            sr._f("gives"),
            said(
                "only an agent step hands values over",
                "errorsPlaybookFormat.validate.valuesAgentOnly",
            ),
        )
    takes: list[dict] = []
    for tr in _records(sr, "takes", max_items=schema.MAX_TAKES):
        ref = tr.str("from", pattern=schema.VALUE_REF_RE, max_len=65)
        alias = tr.str("as", ref.partition(".")[2], pattern=schema.VALUE_NAME_RE)
        tr.done()
        if any(t["from"] == ref for t in takes):
            raise _fail(
                tr._f("from"),
                said(
                    f"this step already gets {ref!r}",
                    "errorsPlaybookFormat.validate.takesTwice",
                    ref=repr(ref),
                ),
            )
        if any(t["as"] == alias for t in takes):
            raise _fail(
                tr._f("as"),
                said(
                    f"this step already gets a value called {alias!r}; give this one another name "
                    "with `as`",
                    "errorsPlaybookFormat.validate.takesNameTwice",
                    name=repr(alias),
                ),
            )
        takes.append({"from": ref, "as": alias})
    if takes and step["actor"]["kind"] != schema.ACTOR_AGENT:
        raise _fail(
            sr._f("takes"),
            said(
                "only an agent step gets values",
                "errorsPlaybookFormat.validate.valuesTakesAgentOnly",
            ),
        )
    step["gives"], step["takes"] = gives, takes
    if gives:
        step["checklist"].append(
            {
                "key": schema.gives_key(step["id"]),
                "title": _gives_title(gives),
                "probe": schema.GIVES_PROBE,
                "required": True,
                "probe_args": {},
                "_where": sr._f("gives"),
            }
        )


def _gives_title(gives: list[dict]) -> str:
    """The minted check's title. The names are the author's, in a closed alphabet; eight of 32
    characters would pass `ITEM_TITLE_MAX`, so the tail is counted rather than cut mid-name."""
    names = [g["name"] for g in gives]
    text = "Handed over: " + ", ".join(names)
    while len(text) > schema.ITEM_TITLE_MAX:
        names.pop()
        text = f"Handed over: {', '.join(names)} and {len(gives) - len(names)} more"
    return text


def is_note(step: dict) -> bool:
    """A note: `actor: none` with no checklist. It gates nothing and nothing may wait on it."""
    return step["actor"]["kind"] == schema.ACTOR_NONE and not step["checklist"]


def _order(steps: dict[str, dict]) -> list[str]:
    """A topological order over `after`, or the refusal naming a step on a cycle. Rework is NOT an
    edge here: it is the one back-reference, and it is checked against this order's ancestors."""
    indeg = {sid: len(s["after"]) for sid, s in steps.items()}
    children: dict[str, list[str]] = {sid: [] for sid in steps}
    for sid, s in steps.items():
        for parent in s["after"]:
            children[parent].append(sid)
    ready = [sid for sid, n in indeg.items() if n == 0]
    order: list[str] = []
    while ready:
        sid = ready.pop()
        order.append(sid)
        for child in children[sid]:
            indeg[child] -= 1
            if indeg[child] == 0:
                ready.append(child)
    if len(order) != len(steps):
        stuck = sorted(sid for sid in steps if sid not in order)
        raise _fail(
            steps[stuck[0]]["_where"],
            said(
                f"`after` forms a cycle through {stuck}",
                "errorsPlaybookFormat.validate.afterFormsCycleThrough",
                stuck=str(stuck),
            ),
        )
    return order


def _check_arg(
    item: dict,
    name: str,
    value: Any,
    step: dict,
    steps: dict[str, dict],
    ancestors: set[str],
    variables: dict[str, dict],
    targets: dict[str, str],
) -> None:
    kind = item["probe"]
    where = f"{item['_where']}.probe_args.{name}"
    if name in missions.SERVER_BOUND_ARGS:
        raise _fail(
            where,
            said(
                "is bound by the server from a chosen pull request; a playbook never names one",
                "errorsPlaybookFormat.validate.boundServerChosenPull",
            ),
        )
    _req, contract = missions.PROBE_ARG_SCHEMA[kind][name]
    arg_type = schema.ARG_TYPE_BY_CONTRACT[contract]
    var = _whole_var_ref(value)
    if var is not None:
        v = variables.get(var)
        if v is None:
            raise _fail(
                where,
                said(
                    f"references an undeclared variable {{{{{var}}}}}",
                    "errorsPlaybookFormat.validate.referencesUndeclaredVariable",
                    var=str(var),
                ),
            )
        if v["kind"] == "secret":
            raise _fail(
                where,
                said(
                    "a secret variable may never be a probe argument",
                    "errorsPlaybookFormat.validate.secretVariableMayNever",
                ),
            )
        if v["type"] not in schema.VAR_TYPES_FOR_ARG[arg_type]:
            raise _fail(
                where,
                said(
                    f"takes a {arg_type} value; {{{{{var}}}}} is a {v['type']} variable",
                    "errorsPlaybookFormat.validate.takesValueVariable",
                    argType=str(arg_type),
                    var=str(var),
                    type=str(v["type"]),
                ),
            )
        if name not in schema.LITERAL_ARGS:
            targets.setdefault(var, f"{where}")
        return
    m = schema.STEP_TOKEN_RE.fullmatch(value) if isinstance(value, str) else None
    if m is not None:
        producer_id, slot = m.group(1), m.group(2)
        producer = steps.get(producer_id)
        if producer is None:
            raise _fail(
                where,
                said(
                    f"references an unknown step {producer_id!r}",
                    "errorsPlaybookFormat.validate.referencesUnknownStep",
                    producerId=repr(producer_id),
                ),
            )
        if producer_id not in ancestors:
            raise _fail(
                where,
                said(
                    f"step {producer_id!r} is not an ancestor of {step['id']!r}",
                    "errorsPlaybookFormat.validate.stepAncestor",
                    producerId=repr(producer_id),
                    id=repr(step["id"]),
                ),
            )
        if slot not in producer["outputs"]:
            raise _fail(
                where,
                said(
                    f"step {producer_id!r} does not declare the output {slot!r}",
                    "errorsPlaybookFormat.validate.stepDoesDeclareOutput",
                    producerId=repr(producer_id),
                    slot=repr(slot),
                ),
            )
        if schema.SLOT_TYPES[slot] not in schema.ARG_SLOT_TYPES.get(name, frozenset()):
            raise _fail(
                where,
                said(
                    f"{name} does not take a {schema.SLOT_TYPES[slot]} output",
                    "errorsPlaybookFormat.validate.doesTakeOutput",
                    name=str(name),
                    value=str(schema.SLOT_TYPES[slot]),
                ),
            )
        return
    if isinstance(value, str) and "{{" in value:
        raise _fail(
            where,
            said(
                "must be exactly one reference, not text around one",
                "errorsPlaybookFormat.validate.exactlyOneReferenceText",
            ),
        )
    if name not in schema.LITERAL_ARGS:
        raise _fail(
            where,
            said(
                "is target-bearing and takes only a {{variable}} or {{steps.<id>.<slot>}} "
                "reference — a bundle never supplies a literal probe target",
                "errorsPlaybookFormat.validate.targetBearingTakesVariable",
            ),
        )
    try:
        contract(kind, name, value)
    except missions.MissionError as e:
        raise _fail(where, error_text.of(e)) from None


def _check_take(
    take: dict, where: str, sid: str, steps: dict[str, dict], ancestors: set[str]
) -> None:
    """A value is taken only from a step that is over before this one starts, and only when that
    step declares it: one it hands over, or one of the facts it exposes in `outputs`."""
    producer_id, _, name = take["from"].partition(".")
    producer = steps.get(producer_id)
    if producer is None:
        raise _fail(
            where,
            said(
                f"references an unknown step {producer_id!r}",
                "errorsPlaybookFormat.validate.referencesUnknownStep",
                producerId=repr(producer_id),
            ),
        )
    if producer_id not in ancestors:
        raise _fail(
            where,
            said(
                f"step {producer_id!r} is not an ancestor of {sid!r}",
                "errorsPlaybookFormat.validate.stepAncestor",
                producerId=repr(producer_id),
                id=repr(sid),
            ),
        )
    if name not in producer["outputs"] and all(
        g["name"] != name for g in producer.get("gives") or []
    ):
        raise _fail(
            where,
            said(
                f"step {producer_id!r} does not hand over {name!r}",
                "errorsPlaybookFormat.validate.stepDoesNotGive",
                producerId=repr(producer_id),
                name=repr(name),
            ),
        )


def _check_graph(
    steps: dict[str, dict], variables: dict[str, dict], targets: dict[str, str]
) -> None:
    for sid, s in steps.items():
        for parent in s["after"]:
            if parent == sid:
                raise _fail(
                    s["_where"],
                    said(
                        "a step cannot come after itself",
                        "errorsPlaybookFormat.validate.stepCannotComeAfter",
                    ),
                )
            if parent not in steps:
                raise _fail(
                    s["_where"],
                    said(
                        f"`after` names an unknown step {parent!r}",
                        "errorsPlaybookFormat.validate.afterNamesUnknownStep",
                        parent=repr(parent),
                    ),
                )
            if is_note(steps[parent]):
                raise _fail(
                    s["_where"],
                    said(
                        f"{parent!r} is a note and cannot be a prerequisite",
                        "errorsPlaybookFormat.validate.noteCannotPrerequisite",
                        parent=repr(parent),
                    ),
                )
    order = _order(steps)
    ancestors: dict[str, set[str]] = {}
    for sid in order:
        acc: set[str] = set()
        for parent in steps[sid]["after"]:
            acc |= {parent} | ancestors[parent]
        ancestors[sid] = acc
    for sid in order:
        s = steps[sid]
        where = s["_where"]
        kinds = {item["probe"] for item in s["checklist"]}
        producible = set().union(*(schema.OUTPUT_SLOTS.get(k, frozenset()) for k in kinds))
        for slot in s["outputs"]:
            if slot not in producible:
                raise _fail(
                    f"{where}.outputs",
                    said(
                        f"{slot!r} is not produced by any probe kind in this step's checklist",
                        "errorsPlaybookFormat.validate.producedAnyProbeKind",
                        slot=repr(slot),
                    ),
                )
        rw = s["rework"]
        if rw is not None:
            target = steps.get(rw["to"])
            if target is None:
                raise _fail(
                    f"{where}.rework.to",
                    said(
                        f"names an unknown step {rw['to']!r}",
                        "errorsPlaybookFormat.validate.namesUnknownStep",
                        to=repr(rw["to"]),
                    ),
                )
            if is_note(target):
                raise _fail(
                    f"{where}.rework.to",
                    said(
                        f"{rw['to']!r} is a note",
                        "errorsPlaybookFormat.validate.note",
                        to=repr(rw["to"]),
                    ),
                )
            if rw["to"] not in ancestors[sid]:
                raise _fail(
                    f"{where}.rework.to",
                    said(
                        f"{rw['to']!r} is not an ancestor of {sid!r}",
                        "errorsPlaybookFormat.validate.ancestor",
                        to=repr(rw["to"]),
                        sid=repr(sid),
                    ),
                )
            when = next((i for i in s["checklist"] if i["key"] == rw["when"]), None)
            if when is None:
                raise _fail(
                    f"{where}.rework.when",
                    said(
                        "must name an item of this step's checklist",
                        "errorsPlaybookFormat.validate.nameItemStepChecklist",
                    ),
                )
            if when["probe"] not in missions.REWORK_DRIVING_PROBES:
                # A row that can never say "changes requested" can never drive the edge (#2035).
                raise _fail(
                    f"{where}.rework.when",
                    said(
                        f"{rw['when']!r} is checked by {when['probe']!r}, which can never ask for "
                        "changes; a rework edge needs a supervisor_judged or forge_review item",
                        "errorsPlaybookFormat.validate.checkedWhichNeverAsk",
                        when=repr(rw["when"]),
                        probe=repr(when["probe"]),
                    ),
                )
        for d in s["distinct_from"]:
            if d["step"] == sid:
                raise _fail(
                    f"{where}.distinct_from",
                    said(
                        "a step cannot be distinct from itself",
                        "errorsPlaybookFormat.validate.stepCannotDistinctItself",
                    ),
                )
            if d["step"] not in steps:
                raise _fail(
                    f"{where}.distinct_from",
                    said(
                        f"names an unknown step {d['step']!r}",
                        "errorsPlaybookFormat.validate.namesUnknownStepDistinct",
                        step=repr(d["step"]),
                    ),
                )
        _text_tokens(s["brief"], f"{where}.brief", variables)
        _text_tokens(s["title"], f"{where}.title", variables)
        if "label" in s["actor"]:
            _text_tokens(s["actor"]["label"], f"{where}.actor.label", variables)
        for item in s["checklist"]:
            _text_tokens(item["title"], f"{item['_where']}.title", variables)
        for i, take in enumerate(s.get("takes") or []):
            _check_take(take, f"{where}.takes[{i}].from", sid, steps, ancestors[sid])
        for item in s["checklist"]:
            spec = missions.PROBE_ARG_SCHEMA[item["probe"]]
            args = item["probe_args"]
            missing = sorted(n for n, (req, _fn) in spec.items() if req and n not in args)
            if missing:
                raise _fail(
                    f"{item['_where']}.probe_args",
                    said(
                        f"probe {item['probe']} requires {', '.join(missing)}",
                        "errorsPlaybookFormat.validate.probeRequires",
                        probe=str(item["probe"]),
                        list=str(", ".join(missing)),
                    ),
                )
            unknown = sorted(set(args) - set(spec))
            if unknown:
                raise _fail(
                    f"{item['_where']}.probe_args",
                    said(
                        f"probe {item['probe']} does not take {', '.join(unknown)}",
                        "errorsPlaybookFormat.validate.probeDoesTake",
                        probe=str(item["probe"]),
                        list=str(", ".join(unknown)),
                    ),
                )
            for name, value in args.items():
                _check_arg(item, name, value, s, steps, ancestors[sid], variables, targets)


def _flow(tree: Tree, fid: str, rel: str, variables: dict, targets: dict[str, str]) -> dict:
    doc = _format(_toml(tree, rel, max_bytes=schema.MAX_TOML_BYTES), rel)
    return _flow_doc(doc, fid, rel, variables, targets)


def flow_document(doc: object, fid: str, variables: list[dict] | None = None) -> dict:
    """ONE flow, validated outside a bundle: a mission-local procedure (#1777, #1613 §3).

    The same function the bundle loader runs on every `flows/*.toml` (`_flow_doc`), so a
    mission-local procedure passes exactly the rules a deployed playbook's flows pass — the closed
    value space, no literal target, step references only from strict ancestors, the bounds — and
    is never a bypass. `variables` are the normalized declarations it may reference (the project's
    deployed playbook's, or none). It must be flow format 5: a mission step names a role.
    """
    return flow_snapshot(doc, fid, variables or [], roles_only=True)


def flow_snapshot(
    doc: object,
    fid: str,
    variables: object,
    *,
    roles_only: bool,
    manifest_format: int | None = None,
) -> dict:
    """Re-validate a flow AS AUTHORED, at a trust boundary that holds only stored data (#1777).

    A mission plan snapshots each procedure as its authored document plus the variable
    declarations it may reference. Whoever writes a plan revision, the store re-runs this — the
    bundle loader's own `_flow_doc` over the document, after re-reading the declarations through
    the bundle's own `_variables` reader — so a stored snapshot is VALID by the shared rules, not
    because a caller said so. Where the document and declarations came FROM (the deployed
    revision, or the operator's own mission-local procedure) is the writer's responsibility
    (`mission_procedures`); this proves validity, not provenance. `roles_only` refuses flow
    formats below 5 (a mission-local procedure); a deployed procedure keeps the format its
    playbook was reviewed at.
    """
    if not isinstance(doc, dict):
        raise _fail("flow", said("must be a table", "errorsPlaybookFormat.validate.table"))
    if not isinstance(fid, str) or not schema.FILE_ID_RE.fullmatch(fid):
        raise _fail(
            "flow: id",
            said(
                f"has an invalid shape: {fid!r}",
                "errorsPlaybookFormat.validate.invalidShape",
                fid=repr(fid),
            ),
        )
    declared = declarations(variables)
    doc = _format(copy.deepcopy(doc), "flow")
    if roles_only and doc["format"] < schema.ROLE_FORMAT:
        raise _fail(
            "flow: format",
            said(
                f"a mission-local procedure is flow format {schema.ROLE_FORMAT}",
                "errorsPlaybookFormat.validate.missionLocalProcedureFlow",
                roleFormat=str(schema.ROLE_FORMAT),
            ),
        )
    targets: dict[str, str] = {}
    flow = _flow_doc(doc, fid, "flow", declared, targets)
    # THE TARGET-VARIABLE RULE, which a bundle applies after its flows (Hermes on #1781). A
    # mission-local procedure has no deployment review that could confirm a bundle default
    # individually, so ANY target-bearing variable it references must be typed by the operator —
    # no default, no choices — whatever format declared it. A deployed procedure keeps its
    # bundle's rule: format 1 refuses such defaults outright; format 2+ defaults were confirmed
    # target by target in the deployment review its targets come from. The bundle loader keys
    # that rule on the MANIFEST's format, not the flow file's (a format 2 manifest may nest a
    # format 1 flow, and the reverse), so a deployed snapshot carries its manifest format and is
    # held to the same key (the independent review on #1781).
    if not roles_only and (
        isinstance(manifest_format, bool)
        or not isinstance(manifest_format, int)
        or manifest_format not in schema.SUPPORTED_FORMATS
    ):
        raise _fail(
            "flow: manifest_format",
            said(
                "a deployed snapshot names its playbook's format",
                "errorsPlaybookFormat.validate.deployedSnapshotNamesPlaybook",
            ),
        )
    if roles_only or manifest_format == 1:
        _check_target_variables(declared, targets)
    return flow


#: Normalized declaration fields whose "absent" spelling is this value; the reader re-derives them.
_DECLARATION_ABSENT = {"pattern": None, "choices": [], "default": None}


def declarations(variables: object) -> dict[str, dict]:
    """Normalized variable declarations, re-read through `_variables` and required to round-trip.

    A declaration decides what a flow may reference and which type fits which argument, so a
    stored one is never trusted as given: it must be exactly what the bundle reader produces."""
    if not isinstance(variables, list):
        raise _fail(
            "variables",
            said(
                "must be a list of declarations", "errorsPlaybookFormat.validate.listDeclarations"
            ),
        )
    raw = []
    for i, v in enumerate(variables):
        if not isinstance(v, dict):
            raise _fail(
                f"variables[{i}]", said("must be a table", "errorsPlaybookFormat.validate.table")
            )
        raw.append(
            {
                k: copy.deepcopy(val)
                for k, val in v.items()
                if not (k in _DECLARATION_ABSENT and val == _DECLARATION_ABSENT[k])
            }
        )
    with _in("variables"):
        out = _variables(_Reader({"variables": raw}, ""))
    if list(out.values()) != variables:
        raise _fail(
            "variables",
            said(
                "are not normalized declarations",
                "errorsPlaybookFormat.validate.normalizedDeclarations",
            ),
        )
    return out


def _flow_doc(doc: dict, fid: str, rel: str, variables: dict, targets: dict[str, str]) -> dict:
    with _in(rel):
        fr = _Reader(doc, "")
        fr.raw("format")
        flow: dict[str, Any] = {
            "id": fid,
            "format": doc["format"],
            "title": fr.str("title", max_len=schema.NAME_MAX),
            "description": fr.str("description", "", max_len=schema.SUMMARY_MAX),
        }
        records = _records(fr, "steps", max_items=schema.MAX_STEPS)
        if not records:
            raise _fail(
                "steps",
                said(
                    "a flow needs at least one step",
                    "errorsPlaybookFormat.validate.flowNeedsLeastOne",
                ),
            )
        steps: dict[str, dict] = {}
        keys: set[str] = set()
        for sr in records:
            s = _step(sr, format=doc["format"], variables=variables)
            if s["id"] in steps:
                raise _fail(
                    sr._f("id"),
                    said(
                        f"duplicate step id {s['id']!r}",
                        "errorsPlaybookFormat.validate.duplicateStepId",
                        id=repr(s["id"]),
                    ),
                )
            for item in s["checklist"]:
                if item["key"] in keys:
                    raise _fail(
                        f"{item['_where']}.key",
                        said(
                            f"duplicate item key {item['key']!r}",
                            "errorsPlaybookFormat.validate.duplicateItemKey",
                            key=repr(item["key"]),
                        ),
                    )
                keys.add(item["key"])
            steps[s["id"]] = s
        fr.done()
        _text_tokens(flow["title"], "title", variables)
        _text_tokens(flow["description"], "description", variables)
        _check_graph(steps, variables, targets)
    for s in steps.values():
        s.pop("_where")
        for item in s["checklist"]:
            item.pop("_where")
    flow["steps"] = list(steps.values())
    return flow


def _check_target_variables(variables: dict[str, dict], targets: dict[str, str]) -> None:
    """A variable that chooses a target is TYPED BY THE OPERATOR, never supplied by the bundle.

    A `default` (or an enum's `choices`) on such a variable would let the bundle pick the
    repository, host or path a probe or connection addresses — the literal target the closed
    value space refuses, one indirection away. `example` stays: it is shown, never used. P2's
    per-target confirmation in REVIEW (#1191) may relax this deliberately; this format does not.
    """
    for i, (name, v) in enumerate(variables.items()):
        used = targets.get(name)
        if used is None:
            continue
        for key, present in (
            ("default", v["default"] is not None),
            ("choices", bool(v["choices"])),
        ):
            if present:
                raise _fail(
                    f"{schema.MANIFEST_NAME}: variables[{i}].{key}",
                    said(
                        f"{{{{{name}}}}} chooses a target ({used}), so its value must be typed by "
                        f"the operator — a target variable takes no {key} (use example to show "
                        "one)",
                        "errorsPlaybookFormat.validate.choosesTargetSoValue",
                        name=str(name),
                        used=str(used),
                        key=str(key),
                    ),
                )


# --- the bundle ----------------------------------------------------------------------------------


def _check_root(tree: Tree) -> None:
    for name in tree.listdir(""):
        if name not in schema.ROOT_ENTRIES:
            raise _fail(
                name,
                said(
                    "is not part of the bundle format",
                    "errorsPlaybookFormat.validate.partBundleFormat",
                ),
            )
        is_file = name in tree.files
        wants_file = name in (schema.MANIFEST_NAME, schema.README_NAME)
        if is_file != wants_file:
            raise _fail(
                name,
                said("must be a file", "errorsPlaybookFormat.validate.file")
                if wants_file
                else said("must be a directory", "errorsPlaybookFormat.validate.directory"),
            )


def validate_tree(tree: Tree) -> dict:
    """The normalized playbook for a bundle snapshot, or `PlaybookFormatError`."""
    _check_root(tree)
    doc = _format(
        _toml(tree, schema.MANIFEST_NAME, max_bytes=schema.MAX_TOML_BYTES), schema.MANIFEST_NAME
    )
    with _in(schema.MANIFEST_NAME):
        r = _Reader(doc, "")
        r.raw("format")
        identity = _identity(r)
        variables = _variables(r)
        # Every variable that ends up choosing a TARGET — a connection parameter or a target-bearing
        # probe argument — mapped to the first place it does so.
        targets: dict[str, str] = {}
        connections = _connections(r, variables, targets)
        materials = _materials(r)
        capabilities = _capabilities(r)
        rituals = _rituals(r)
        requires = _requires(r)
        verify = list(r.strs("verify", one_of=schema.VERIFY_CHECKS))
        ft = r.table("flows", required=False)
        default_flow = None
        if ft is not None:
            default_flow = ft.str("default", None, pattern=schema.FILE_ID_RE)
            ft.done()
        r.done()
        for c in requires["connections"]:
            if c not in connections:
                raise _fail(
                    "requires.connections",
                    said(
                        f"{c!r} is not a declared connection",
                        "errorsPlaybookFormat.validate.declaredConnection",
                        c=repr(c),
                    ),
                )
        _text_tokens(identity["name"], "identity.name", variables)
        _text_tokens(identity["publisher"], "identity.publisher", variables)
        _text_tokens(identity["summary"], "identity.summary", variables)
        for i, v in enumerate(variables.values()):
            _text_tokens(v["label"], f"variables[{i}].label", variables)
            _text_tokens(v["help"], f"variables[{i}].help", variables)

    _cross_check_materials(tree, materials, variables, doc["format"])

    readme = ""
    if schema.README_NAME in tree.files:
        data = tree.files[schema.README_NAME]
        if len(data) > schema.MAX_README_BYTES:
            raise _fail(
                schema.README_NAME,
                said(
                    f"is larger than {schema.MAX_README_BYTES} bytes",
                    "errorsPlaybookFormat.validate.readmeLargerBytes",
                    maxReadmeBytes=str(schema.MAX_README_BYTES),
                ),
            )
        try:
            readme = data.decode("utf-8")
        except UnicodeDecodeError:
            raise _fail(
                schema.README_NAME, said("is not UTF-8", "errorsPlaybookFormat.validate.utf")
            ) from None
        _text_tokens(readme, schema.README_NAME, variables, strict_unknown=False)

    runbooks = {
        rid: _runbook(tree, rid, rel, variables, connections)
        for rid, rel in _dir_files(tree, schema.RUNBOOKS_DIR, ".md", schema.MAX_RUNBOOKS)
    }
    for i, ritual in enumerate(rituals):
        if ritual["runbook"] not in runbooks:
            raise _fail(
                f"{schema.MANIFEST_NAME}: rituals[{i}].runbook",
                said(
                    f"{ritual['runbook']!r} is not a runbook in runbooks/",
                    "errorsPlaybookFormat.validate.runbookRunbooks",
                    runbook=repr(ritual["runbook"]),
                ),
            )
    bundle_templates = {
        tid: _template(tree, tid, rel, variables)
        for tid, rel in _dir_files(tree, schema.TEMPLATES_DIR, ".toml", schema.MAX_TEMPLATES)
    }
    flows = {
        fid: _flow(tree, fid, rel, variables, targets)
        for fid, rel in _dir_files(tree, schema.FLOWS_DIR, ".toml", schema.MAX_FLOWS)
    }
    if doc["format"] < schema.DIRECT_PROMPT_FORMAT and any(
        "prompts" in step for flow in flows.values() for step in flow["steps"]
    ):
        raise _fail(
            "playbook.toml: format",
            said(
                "direct prompts require bundle format 4",
                "errorsPlaybookFormat.validate.directPromptsRequireBundle",
            ),
        )
    if doc["format"] < schema.ROLE_FORMAT and any(
        flow["format"] >= schema.ROLE_FORMAT for flow in flows.values()
    ):
        raise _fail(
            "playbook.toml: format",
            said(
                "role steps (flow format 5) require bundle format 5",
                "errorsPlaybookFormat.validate.roleStepsFlowFormat",
            ),
        )
    if doc["format"] < schema.VALUES_FORMAT and any(
        flow["format"] >= schema.VALUES_FORMAT for flow in flows.values()
    ):
        raise _fail(
            "playbook.toml: format",
            said(
                "steps that hand values over (flow format 6) require bundle format 6",
                "errorsPlaybookFormat.validate.valuesFlowFormat",
            ),
        )
    if doc["format"] == 1:
        _check_target_variables(variables, targets)
    if default_flow is not None and default_flow not in flows:
        raise _fail(
            f"{schema.MANIFEST_NAME}: flows.default",
            said(
                f"{default_flow!r} is not a flow in flows/",
                "errorsPlaybookFormat.validate.flowFlows",
                defaultFlow=repr(default_flow),
            ),
        )
    return {
        "format": doc["format"],
        "identity": identity,
        "variables": list(variables.values()),
        "connections": list(connections.values()),
        "materials": list(materials.values()),
        "capabilities": capabilities,
        "rituals": rituals,
        "requires": requires,
        "verify": verify,
        "default_flow": default_flow,
        "flows": flows,
        "runbooks": runbooks,
        "templates": bundle_templates,
        "readme": readme,
    }
