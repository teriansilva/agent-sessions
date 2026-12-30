"""Library sharing of templates and variables (#2128 P4b): grant, mirror, update, revoke.

A template travels with every library variable its fields use, through #1714 P3's share-bundle
file: under a slug of its current name (its local id never travels), its images as files, each
variable as its definition plus a text variable's value. A secret variable arrives as a
definition only; the receiver may set its OWN value, which never travels, is never journalled and
is cleared when an accepted update changes the definition's contract.

Two `paired` instances in one process, as in `test_federation_library`: they share this process's
Library stores, so the owner's `deploy-note` and the receiver's `peer-<alpha>-…` mirror live side
by side in one template library, and the owner's `api_url` beside `peer_<alpha>_api_url`.
"""

# ruff: noqa: F811 — fixtures imported from the other test modules
from __future__ import annotations

import asyncio
import json
import sqlite3
import threading
from pathlib import Path

import pytest
from fastapi import HTTPException

from agent_sessions import (
    automation_runner,
    session_input,
    template_send,
    template_vars,
    templates,
    variables,
)
from agent_sessions.federation import library, library_gate, library_ids, library_sync
from agent_sessions.routes import templates as template_routes
from agent_sessions.routes.upload import store_upload
from agent_sessions.sharebundle import format as fmt
from agent_sessions.sharebundle import kinds as bundle_kinds
from agent_sessions.sharebundle import service as bundle_service
from agent_sessions.sharebundle import template_kinds
from test_federation_library import (  # noqa: F401
    SECRET,
    Crash,
    accept,
    anyio_backend,
    catch_up,
    lib,
    mirror,
    quiet,
    share,
    staged,
)
from test_federation_sharing import paired
from test_template_secrets import KEY, live_session  # noqa: F401

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 24 + b"one picture"
PNG_2 = b"\x89PNG\r\n\x1a\n" + b"\x00" * 24 + b"another picture"
OWN = "receiver-own-Value-77xq"


def image(data: bytes = PNG, name: str = "shot.png") -> dict:
    path, _ = store_upload([data], name)
    return {"name": name, "path": str(path)}


def var(name: str, kind: str = "text", value=None, **definition) -> dict:
    payload: dict = {"name": name, "kind": kind, "definition": definition}
    if value is not None:
        payload["value"] = value
    return variables.create(payload)


def library_of_owner() -> None:
    var("api_url", value="https://api.example.test", label="API URL")
    var("deploy_token", kind="secret", value=SECRET, label="Deploy token")


def payload(name: str = "Deploy note", **over) -> dict:
    return {
        "name": name,
        "description": "Tell the agent where to deploy.",
        "tags": ["deploy"],
        "body": "Deploy to {{api_url}} with {{deploy_token}}. Ticket {{ticket}}.",
        "fields": [
            {"name": "api_url", "label": "API URL", "source": "library"},
            {"name": "deploy_token", "label": "Token", "source": "library", "kind": "secret"},
            {"name": "ticket", "label": "Ticket", "default": "OPS-1"},
        ],
        "images": [image()],
        **over,
    }


def owner_edit(tid: str, **over) -> dict:
    rec = templates.get_template(tid)
    fields = {k: rec[k] for k in ("name", "description", "tags", "body", "fields", "images")}
    return templates.update_template(tid, {**fields, **over}, rec["updated_at"])


def by_name(name: str) -> dict:
    return next(v for v in variables.library()["variables"] if v["name"] == name)


def mvar(p, name: str) -> str:
    return library_ids.mirror_id("variable", p.a.peer_id, name)


def review(p, made) -> dict:
    return library_sync.review(p.b.store, p.a.peer_id, made.grant_id)


async def ready(p, monkeypatch) -> None:
    await quiet(p, monkeypatch)
    p.pause_owner_rounds(monkeypatch)
    monkeypatch.setenv("AGENT_SESSIONS_FEDERATION_DIR", str(p.b.store.directory))


async def shared_template(p, monkeypatch, **over):
    """The owner shares its template (with `api_url` and the secret `deploy_token`); beta
    stages and accepts the first update. Returns the owner's id, the grant and the mirror id."""
    await ready(p, monkeypatch)
    library_of_owner()
    tid = templates.create_template(payload(**over))["id"]
    made = await share(p, "template", tid)
    await catch_up(p)
    await accept(p, made)
    return tid, made, mirror(p, made).local_id


async def update(p, made) -> dict:
    library.forget_builds()
    await catch_up(p)
    assert staged(p, made) is not None
    return await accept(p, made)


# ── reserved ids ──────────────────────────────────────────────────────


def test_a_mirrored_variable_takes_the_underscore_shape_within_the_name_limit():
    peer = "ABCDEFGH" + "Z" * 44
    assert library_ids.mirror_id("variable", peer, "api_url") == "peer_abcdefgh_api_url"
    long = library_ids.mirror_id("variable", peer, "x" * 64)
    assert len(long) == 64 and long.startswith("peer_abcdefgh_x")
    assert template_vars.tstore.FIELD_NAME_RE.fullmatch(long)
    assert library_ids.is_mirror_shape(long, "variable")
    assert not library_ids.is_mirror_shape(long) and not library_ids.is_mirror_shape(
        "peer-abcdefgh-x", "variable"
    )
    assert library_ids.local_base("peer_abcdefgh_api_url", "variable") == "api_url"
    tpl = library_ids.mirror_id("template", peer, "t" * 64)
    assert len(tpl) == 64 and templates.ID_RE.fullmatch(tpl)
    assert bundle_kinds.RENAME["variable"] == ("_", 64)


def test_no_local_template_or_variable_takes_the_reserved_shape(lib):
    assert not library_ids.is_mirror_shape(templates._mint_id("Peer ABCDEFGH notes", set()))
    plain = {"body": "Hi.", "fields": [], "images": []}
    tid = templates.create_template(payload("peer abcdefgh notes", **plain))["id"]
    assert not library_ids.is_mirror_shape(tid)
    with pytest.raises(templates.TemplateError, match="reserved"):
        templates.create_template(payload("x", **plain), tid="peer-abcdefgh-x")
    with pytest.raises(template_vars.VariableError, match="reserved"):
        var("peer_abcdefgh_token")
    with pytest.raises(template_vars.VariableError, match="reserved"):
        template_vars.create_variable({"name": "peer_abcdefgh_x", "kind": "text", "value": "v"})
    # A share-bundle file carrying the shape imports under the owner's own name.
    assert bundle_kinds.reserved("variable", "peer_abcdefgh_x")
    assert bundle_service._fresh_id("variable", "peer_abcdefgh_x", set()) == "x"
    assert bundle_service._fresh_id("template", "peer-abcdefgh-note", set()) == "note"


# ── grant and first sync ──────────────────────────────────────────────


@pytest.mark.anyio
async def test_a_template_is_mirrored_with_its_variables_and_its_fields_name_the_mirrors(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await ready(p, monkeypatch)
        library_of_owner()
        tid = templates.create_template(payload())["id"]
        owner_edit(tid, name="Ship note")  # its id stays `deploy-note`; the slug moves
        made = await share(p, "template", tid)
        page = await p.call("library.list", {})
        assert page["grants"][0]["id"] == "ship-note"  # the local id never travels
        await catch_up(p)
        got = review(p, made)
        assert [(i["kind"], i["change"]) for i in got["items"]] == [
            ("variable", "new"),
            ("variable", "new"),
            ("template", "new"),
        ]
        secret_row = next(i for i in got["items"] if i["owner_id"] == "deploy_token")
        assert secret_row["variable"]["arrives_empty"] is True
        await accept(p, made)
        local = mirror(p, made).local_id
        assert local == library_ids.mirror_id("template", p.a.peer_id, "ship-note")
        url, token = mvar(p, "api_url"), mvar(p, "deploy_token")
        rec = templates.get_template(local)
        library_fields = sorted(f["name"] for f in rec["fields"] if f["source"] == "library")
        assert library_fields == sorted([url, token])
        slots = f"Deploy to {{{{{url}}}}} with {{{{{token}}}}}."
        assert rec["body"] == slots + " Ticket {{ticket}}."
        assert Path(rec["images"][0]["path"]).read_bytes() == PNG
        assert by_name(url)["value"] == "https://api.example.test"
        assert by_name(token)["set"] is False  # a secret arrives without a value
        # The mirror is changed by its owner only.
        with pytest.raises(templates.TemplateMirrored):
            templates.update_template(local, payload("Mine"), rec["updated_at"])
        with pytest.raises(templates.TemplateMirrored):
            templates.delete_template(local, rec["updated_at"])
        text = by_name(url)
        with pytest.raises(template_vars.VariableMirrored):
            variables.update(text["id"], {"value": "https://mine.test"}, text["updated_at"])
        with pytest.raises(template_vars.VariableMirrored):
            template_vars.update_variable(url, {"value": "x"}, text["updated_at"])
        with pytest.raises(template_vars.VariableMirrored):
            variables.delete(text["id"], text["updated_at"])
        # ... except a secret's OWN value and agent access here; its definition stays the owner's.
        secret = by_name(token)
        with pytest.raises(template_vars.VariableMirrored):
            variables.update(secret["id"], {"definition": {"label": "Mine"}}, secret["updated_at"])
        secret = variables.update(secret["id"], {"value": OWN}, secret["updated_at"])
        secret = variables.update(secret["id"], {"agent_access": True}, secret["updated_at"])
        assert secret["set"] and secret["agent_access"]
        assert template_vars.global_secret(token) == OWN
        # A mirror is shared onward only as a local copy.
        with pytest.raises(library.LibraryError, match="local copy"):
            await share(p, "template", local)


@pytest.mark.anyio
async def test_a_file_carrying_a_value_for_a_secret_is_refused(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        await ready(p, monkeypatch)
        var("deploy_token", kind="secret", value=SECRET, label="Deploy token")
        made = await share(p, "variable", "deploy_token")
        await catch_up(p)
        data = await asyncio.to_thread(library_sync._read_staged, p.b.store, staged(p, made))
        bundle = fmt.read(data)
        item = bundle.items[0]
        doc = json.loads(item.files[template_kinds.VARIABLE_FILE])
        doc["value"] = "smuggled-value-123456"
        tampered = fmt.read(
            fmt.write(
                [
                    {
                        "kind": "variable",
                        "id": item.id,
                        "title": item.title,
                        "files": {template_kinds.VARIABLE_FILE: json.dumps(doc).encode()},
                        "depends_on": [],
                    }
                ],
                created_at="2026-12-08T00:00:00Z",
                app_version="test",
            )
        )
        with pytest.raises(library_sync.Refused, match="without its value"):
            library_sync.plan(p.b.store, p.a.peer_id, mirror(p, made), tampered)


@pytest.mark.anyio
async def test_a_stored_secret_in_a_value_a_default_or_a_body_is_refused_by_place(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await ready(p, monkeypatch)
        var("deploy_token", kind="secret", value=SECRET, label="Deploy token")
        var("leaky_value", value=f"use {SECRET}")
        var("leaky_default", label="Region", default=f"x {SECRET}")
        body = templates.create_template(
            payload("Leaky body", body=f"Deploy with {SECRET}.", fields=[], images=[])
        )["id"]
        default = templates.create_template(
            payload(
                "Leaky default",
                body="Ticket {{ticket}}.",
                fields=[{"name": "ticket", "label": "Ticket", "default": SECRET}],
                images=[],
            )
        )["id"]
        for kind, item_id, place in (
            ("variable", "leaky_value", "value"),
            ("variable", "leaky_default", "default"),
            ("template", body, "body"),
            ("template", default, "default"),
        ):
            with pytest.raises(library.LibraryError) as err:
                await share(p, kind, item_id)
            assert err.value.code == "refused", (item_id, err.value.detail)
            assert place in err.value.detail and "stored secrets" in err.value.detail
            assert SECRET not in err.value.detail


@pytest.mark.anyio
async def test_a_templates_images_never_look_like_a_credential(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        await ready(p, monkeypatch)
        noisy = PNG + b"Zq8Lm3Rt7Vx2Bn5Kp9Wd4Hs6Jf1Gc0Ya8Ue3Io7Pl2Mk5Nj9Bh4Vg6Cf1Dx0Sz8Aq"
        assert variables.label_value_shaped(noisy.decode("utf-8", "replace"))
        tid = templates.create_template(
            payload("Pictures", body="Look.", fields=[], images=[image(noisy)])
        )["id"]
        made = await share(p, "template", tid)
        assert made.item_kind == "template"
        await catch_up(p)
        await accept(p, made)
        local = mirror(p, made).local_id
        assert Path(templates.get_template(local)["images"][0]["path"]).read_bytes() == noisy


# ── updates ───────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_an_owner_rename_keeps_the_same_mirror(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        tid, made, local = await shared_template(p, monkeypatch)
        owner_edit(tid, name="Release note", body="Ship {{api_url}} now. {{deploy_token}}")
        await update(p, made)
        assert mirror(p, made).local_id == local
        assert mirror(p, made).owner_item_id == "release-note"
        rec = templates.get_template(local)
        assert rec["name"] == "Release note" and rec["body"].startswith("Ship {{peer_")
        rows = [m for m in p.b.store.library_mirror_items() if m["item_kind"] == "template"]
        assert [(m["local_id"], m["owner_item_id"]) for m in rows] == [
            (local, f"grant:{made.grant_id}")
        ]
        assert [t["id"] for t in templates.list_templates() if t["id"].startswith("peer-")] == [
            local
        ]


@pytest.mark.anyio
async def test_a_contract_change_used_here_waits_and_a_kind_change_is_refused(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await ready(p, monkeypatch)
        var("region", value="eu-west", label="Region")
        made = await share(p, "variable", "region")
        await catch_up(p)
        await accept(p, made)
        local = mvar(p, "region")
        # A LOCAL template here uses the mirrored variable.
        mine = templates.create_template(
            payload(
                "Mine",
                body="Deploy to {{" + local + "}}.",
                fields=[{"name": local, "label": "Region", "source": "library"}],
                images=[],
            )
        )["id"]
        owner = by_name("region")
        variables.update(
            owner["id"],
            {"definition": {"label": "Region", "required": True}},
            owner["updated_at"],
        )
        library.forget_builds()
        await catch_up(p)
        with pytest.raises(library_sync.Held) as held:
            await accept(p, made)  # an accept waits too: the library's in-use rule holds
        assert held.value.code == "in_use"
        assert [(d["kind"], d["id"]) for d in held.value.in_use] == [("template", mine)]
        assert review(p, made)["in_use"] == held.value.in_use
        assert by_name(local)["definition"]["required"] is False
        # Once nothing local uses it, the accept goes through.
        rec = templates.get_template(mine)
        templates.delete_template(mine, rec["updated_at"])
        await accept(p, made)
        assert by_name(local)["definition"]["required"] is True
        # The owner makes it a secret under the same name: a kind never changes here.
        owner = by_name("region")
        variables.delete(owner["id"], owner["updated_at"])
        var("region", kind="secret", value=SECRET, label="Region")
        library.forget_builds()
        await catch_up(p)
        assert "Stop syncing" in review(p, made)["refused"]
        with pytest.raises(library_sync.SyncError) as err:
            await accept(p, made)
        assert err.value.code == "kind_changed" and "Stop syncing" in err.value.detail
        assert by_name(local)["kind"] == "text"
        assert staged(p, made) is not None  # kept: Stop syncing is the remedy


@pytest.mark.anyio
async def test_the_receivers_own_secret_value_is_kept_cleared_on_a_contract_change_never_journalled(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await ready(p, monkeypatch)
        var("deploy_token", kind="secret", value=SECRET, label="Deploy token")
        made = await share(p, "variable", "deploy_token")
        await catch_up(p)
        await accept(p, made)
        local = mvar(p, "deploy_token")
        mine = by_name(local)
        variables.update(mine["id"], {"value": OWN}, mine["updated_at"])
        journals: list[dict] = []
        library_sync._after_write = lambda kind, local_id: journals.extend(
            p.b.store.open_library_applies()
        )
        # A label is not the contract: this instance's value stays.
        owner = by_name("deploy_token")
        variables.update(
            owner["id"], {"definition": {"label": "The deploy token"}}, owner["updated_at"]
        )
        await update(p, made)
        assert by_name(local)["definition"]["label"] == "The deploy token"
        assert template_vars.global_secret(local) == OWN
        # A contract change clears it, and an automatic apply never does that by itself.
        owner = by_name("deploy_token")
        variables.update(
            owner["id"],
            {"definition": {"label": "The deploy token", "required": True}, "value": SECRET},
            owner["updated_at"],
        )
        library.forget_builds()
        await asyncio.to_thread(
            p.b.store.set_library_apply_mode, p.a.peer_id, made.grant_id, "auto"
        )
        await catch_up(p)
        row = next(i for i in review(p, made)["items"] if i["kind"] == "variable")
        assert row["variable"]["contract_changed"] and row["variable"]["clears_value"]
        with pytest.raises(library_sync.Held) as held:
            await library_sync.apply(
                p.b, p.a.peer_id, made.grant_id, staged(p, made).digest, reviewed=False
            )
        assert held.value.code == "contract"
        assert template_vars.global_secret(local) == OWN
        await accept(p, made)
        assert by_name(local)["set"] is False and by_name(local)["definition"]["required"]
        library_sync._after_write = None
        assert journals and all(j["journal"] for j in journals)
        for applied in journals:
            for row in applied["journal"]:
                blob = row["previous"] or b""
                assert OWN.encode() not in blob and SECRET.encode() not in blob
        for path in Path(p.b.store.directory).iterdir():
            if path.is_file():
                data = path.read_bytes()
                assert OWN.encode() not in data and SECRET.encode() not in data, path.name


@pytest.mark.anyio
async def test_a_failure_part_way_rolls_the_variable_and_the_template_back_uploads_intact(
    lib, tmp_path, monkeypatch
):
    async with paired(tmp_path, monkeypatch) as p:
        await ready(p, monkeypatch)
        library_of_owner()
        tid = templates.create_template(payload())["id"]
        made = await share(p, "template", tid)
        await catch_up(p)
        url = mvar(p, "api_url")

        # A first sync that fails after the variables and before the template creates nothing.
        def after_the_variables(kind, local_id):
            if local_id == url:
                raise RuntimeError("the disk went away")

        library_sync._after_write = after_the_variables
        with pytest.raises(RuntimeError):
            await accept(p, made)
        names = {v["name"] for v in variables.library()["variables"]}
        assert url not in names and mvar(p, "deploy_token") not in names
        assert p.b.store.open_library_applies() == []
        library_sync._after_write = None
        await accept(p, made)
        local = mirror(p, made).local_id
        old = templates.get_template(local)
        old_path = old["images"][0]["path"]

        # An update of both the variable and the template that fails after its last write.
        owner = by_name("api_url")
        variables.update(owner["id"], {"value": "https://new.example.test"}, owner["updated_at"])
        owner_edit(tid, body="New {{api_url}} and {{deploy_token}}.", images=[image(PNG_2)])
        library.forget_builds()
        await catch_up(p)
        restored: list[str] = []
        real = library_sync._restore

        def logged(st, kind, local_id, expect, previous):
            restored.append(kind)
            return real(st, kind, local_id, expect, previous)

        monkeypatch.setattr(library_sync, "_restore", logged)

        def after_the_template(kind, local_id):
            if kind == "template":
                raise RuntimeError("the disk went away")

        library_sync._after_write = after_the_template
        with pytest.raises(RuntimeError):
            await accept(p, made)
        library_sync._after_write = None
        assert restored == ["template", "variable"]  # newest first
        now = templates.get_template(local)
        assert now["body"] == old["body"] and now["images"][0]["path"] == old_path
        assert Path(old_path).read_bytes() == PNG  # the upload it used is intact
        assert by_name(url)["value"] == "https://api.example.test"
        assert staged(p, made) is not None
        monkeypatch.setattr(library_sync, "_restore", real)
        await accept(p, made)
        now = templates.get_template(local)
        assert Path(now["images"][0]["path"]).read_bytes() == PNG_2
        assert by_name(url)["value"] == "https://new.example.test"


@pytest.mark.anyio
async def test_a_refused_template_fails_the_apply_with_a_reason(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        await ready(p, monkeypatch)
        tid = templates.create_template(payload("Solo", body="Hi.", fields=[], images=[]))["id"]
        made = await share(p, "template", tid)
        await catch_up(p)

        def refuse(*_args, **_kw):
            raise templates.TemplateError("not this one")

        monkeypatch.setattr(templates, "create_template", refuse)
        with pytest.raises(library_sync.SyncError) as err:
            await accept(p, made)
        assert err.value.code == "refused" and "not this one" in err.value.detail
        assert staged(p, made) is not None and p.b.store.open_library_applies() == []


# ── levels, endings and the #2500 boundary ────────────────────────────


@pytest.mark.anyio
async def test_edit_is_not_granted_for_a_template_or_a_variable(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        await ready(p, monkeypatch)
        var("region", value="eu-west")
        tid = templates.create_template(payload("Solo", body="Hi.", fields=[], images=[]))["id"]
        for kind, item_id in (("template", tid), ("variable", "region")):
            with pytest.raises(library.LibraryError) as err:
                await share(p, kind, item_id, level="edit")
            assert err.value.code == "invalid" and "only skills and playbooks" in err.value.detail


@pytest.mark.anyio
async def test_a_revoke_and_an_unpairing_leave_detached_usable_copies(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        tid, made, local = await shared_template(p, monkeypatch)
        var("region", value="eu-west")
        solo = await share(p, "variable", "region")
        await catch_up(p)
        await accept(p, solo)
        await asyncio.to_thread(library.revoke_grant, p.a.store, made.grant_id)
        await catch_up(p)
        assert (mirror(p, made).state, mirror(p, made).end_reason) == ("detached", "ended")
        rec = templates.get_template(local)
        assert templates.update_template(
            local, payload("Mine now", images=rec["images"]), rec["updated_at"]
        )["name"] == ("Mine now")
        url = by_name(mvar(p, "api_url"))
        assert variables.update(url["id"], {"value": "https://mine.test"}, url["updated_at"])
        await asyncio.to_thread(p.b.store.revoke, p.a.peer_id)
        assert (mirror(p, solo).state, mirror(p, solo).end_reason) == ("detached", "peer_revoked")
        assert p.b.store.library_mirror_items() == []
        region = by_name(mvar(p, "region"))
        variables.delete(region["id"], region["updated_at"])


@pytest.mark.anyio
async def test_nothing_goes_through_the_secret_delivery_verbs(lib, tmp_path, monkeypatch):
    async with paired(tmp_path, monkeypatch) as p:
        called: list[str] = []
        channel = p.b.channel_for(p.a.peer_id)
        real = channel.call

        async def recording(verb, args, **kwargs):
            called.append(verb)
            return await real(verb, args, **kwargs)

        monkeypatch.setattr(channel, "call", recording)
        tid, made, local = await shared_template(p, monkeypatch)
        assert called and all(v.startswith("library.") for v in called)
        for st, table in (
            (p.a.store, "variable_grants"),
            (p.b.store, "variable_mirrors"),
            (p.b.store, "variable_bindings"),
        ):
            with sqlite3.connect(st.db_path) as con:
                assert con.execute(f"SELECT COUNT(*) FROM {table}").fetchone() == (0,)
        # The mirrored secret is a definition with no value: nothing fills it from elsewhere.
        assert by_name(mvar(p, "deploy_token"))["set"] is False


# ── readers never see a closure half applied (review 9548) ────────────


async def shared_pair(p, monkeypatch) -> tuple[str, object, str]:
    """A template naming TWO library variables, shared and accepted: an update changing both
    writes them one at a time, the state between the two writes was never committed."""
    await ready(p, monkeypatch)
    var("api_url", value="https://old.example.test", label="API URL")
    var("api_user", value="old-user", label="User")
    tid = templates.create_template(
        payload(
            body="Deploy to {{api_url}} as {{api_user}}.",
            fields=[
                {"name": "api_url", "label": "API URL", "source": "library"},
                {"name": "api_user", "label": "User", "source": "library"},
            ],
            images=[],
        )
    )["id"]
    made = await share(p, "template", tid)
    await catch_up(p)
    await accept(p, made)
    for name, value in (("api_url", "https://new.example.test"), ("api_user", "new-user")):
        rec = by_name(name)
        variables.update(rec["id"], {"value": value}, rec["updated_at"])
    library.forget_builds()
    await catch_up(p)
    assert staged(p, made) is not None
    return tid, made, mirror(p, made).local_id


def _typed(monkeypatch) -> list[bytes]:
    """Every payload typed into the live session (the clear, the paste, the Enter)."""
    writes: list[bytes] = []
    real = session_input.send_input

    def recording(key, data, **kw):
        writes.append(data)
        return real(key, data, **kw)

    monkeypatch.setattr(template_send.session_input, "send_input", recording)
    return writes


def _send(local: str):
    rec = templates.get_template(local)
    return template_send.send(
        local, {"session": KEY, "values": {}, "expected_updated_at": rec["updated_at"]}
    )


def _pasted(writes: list[bytes]) -> str:
    [paste] = [w for w in writes if w.startswith(b"\x1b[200~")]
    return paste.removeprefix(b"\x1b[200~").removesuffix(b"\x1b[201~").decode()


@pytest.mark.anyio
@pytest.mark.parametrize("outcome", ["commit", "rollback"])
async def test_a_send_waits_for_a_parked_apply_and_types_only_what_was_committed(
    lib, tmp_path, monkeypatch, live_session, outcome
):
    async with paired(tmp_path, monkeypatch) as p:
        _tid, made, local = await shared_pair(p, monkeypatch)
        monkeypatch.setattr(library_gate, "WAIT_S", 15.0)
        writes = _typed(monkeypatch)
        parked, release = threading.Event(), threading.Event()

        def park(kind, _local_id):
            if kind == "variable" and not parked.is_set():
                parked.set()  # one variable written, the other not: never committed
                assert release.wait(30)
                if outcome == "rollback":
                    raise RuntimeError("the disk went away")

        library_sync._after_write = park
        try:
            applying = asyncio.ensure_future(accept(p, made))
            assert await asyncio.to_thread(parked.wait, 30)
            sending = asyncio.ensure_future(asyncio.to_thread(_send, local))
            await asyncio.sleep(0.5)
            assert not sending.done() and writes == []  # waiting at the gate, nothing typed
            release.set()
            if outcome == "rollback":
                with pytest.raises(RuntimeError):
                    await applying
            else:
                await applying
            await sending
        finally:
            library_sync._after_write = None
            release.set()
        want = (
            "Deploy to https://new.example.test as new-user."
            if outcome == "commit"
            else "Deploy to https://old.example.test as old-user."
        )
        assert _pasted(writes) == want


@pytest.mark.anyio
async def test_an_interrupted_apply_refuses_every_send_and_read_until_it_is_recovered(
    lib, tmp_path, monkeypatch, live_session
):
    async with paired(tmp_path, monkeypatch) as p:
        _tid, made, local = await shared_pair(p, monkeypatch)
        writes = _typed(monkeypatch)

        def crash(kind, _local_id):
            if kind == "variable":
                raise Crash()

        library_sync._after_write = crash
        try:
            with pytest.raises(Crash):
                await asyncio.to_thread(
                    library_sync._apply_blocking,
                    p.b.store,
                    p.a.peer_id,
                    made.grant_id,
                    staged(p, made).digest,
                    reviewed=True,
                )
        finally:
            library_sync._after_write = None
        assert library_gate.marked()  # half applied, as a crash leaves it
        with pytest.raises(template_send.SendRefused) as err:
            await asyncio.to_thread(_send, local)
        assert err.value.status == 503 and "updating" in err.value.detail
        # An automation's recorded (masked) message is read under the same gate.
        with pytest.raises(template_send.SendRefused) as err:
            await asyncio.to_thread(automation_runner._masked_template, local, {})
        assert err.value.status == 503
        assert writes == []
        # The picker's reads (`GET /api/templates`, `/api/template-variables`) refuse too: the
        # browser would render the half-applied pair and type it as plain text.
        for read, mirrored in PICKER_READS:
            with pytest.raises(HTTPException) as refused:
                await asyncio.to_thread(template_routes._settled_read, read, mirrored)
            assert refused.value.status_code == 503 and "updating" in refused.value.detail
        assert await asyncio.to_thread(library_sync.recover, p.b.store)
        await asyncio.to_thread(_send, local)
        assert _pasted(writes) == "Deploy to https://old.example.test as old-user."
        urls = {v["name"]: v.get("value") for v in template_vars.list_variables()}
        assert urls[mvar(p, "api_url")] == "https://old.example.test"
        for read, mirrored in PICKER_READS:
            await asyncio.to_thread(template_routes._settled_read, read, mirrored)


PICKER_READS = (
    (templates.list_templates, template_routes._mirrored_templates),
    (template_vars.list_variables, template_routes._mirrored_variables),
)


def test_a_template_reading_no_mirror_never_takes_the_gate(lib, monkeypatch):
    var("plain", value="v")
    rec = templates.create_template(
        payload(
            body="Use {{plain}}.",
            fields=[{"name": "plain", "label": "P", "source": "library"}],
            images=[],
        )
    )
    assert not template_send.names_mirrors(rec["id"], rec)
    library_gate.mark()  # an interrupted apply elsewhere does not stop a local template
    try:
        with template_send.mirrors_settled(False, template_send.SendRefused):
            pass
    finally:
        library_gate.unmark()


@pytest.mark.anyio
async def test_a_commit_between_the_pickers_two_reads_answers_two_generations(
    lib, tmp_path, monkeypatch
):
    """Review 9550: the picker reads templates and variables in two requests. A shared update
    committing between them must show as two generations, so the browser reads both again
    instead of pairing the old template with the new values."""
    async with paired(tmp_path, monkeypatch) as p:
        _tid, made, local = await shared_pair(p, monkeypatch)
        settled = template_routes._settled_read
        rows, before = await asyncio.to_thread(
            settled, templates.list_templates, template_routes._mirrored_templates
        )
        await accept(p, made)  # commits between the two answers
        found, after = await asyncio.to_thread(
            settled, template_vars.list_variables, template_routes._mirrored_variables
        )
        assert before and after and before != after
        again, now = await asyncio.to_thread(
            settled, templates.list_templates, template_routes._mirrored_templates
        )
        assert now == after  # read again, the pair agrees: one committed state
        tpl = next(t for t in again if t["id"] == local)
        values = {v["name"]: v["value"] for v in found if v.get("kind", "text") == "text"}
        text = template_send.render(tpl, {}, library=values, secrets={}, secret_state={}).text
        assert text == "Deploy to https://new.example.test as new-user."
        # A template library holding no shared item answers no generation: nothing to compare.
        assert template_routes._settled_read(lambda: [], template_routes._mirrored_templates) == (
            [],
            None,
        )
