"""HQ contacts from the brand (#2634 W3): the Generals package, the brand's own contacts, the one
roster, their personas in the prompt registry, the admitted-turn persona, and the Contacts routes.

The stock edition is pinned elsewhere (``test_hq_contacts.py`` and the HQ tests run unchanged):
here the white-label edition, with a state dir of its own per test.
"""

from __future__ import annotations

import contextlib
import contextvars
import io
import json
import stat
import zipfile
from pathlib import Path

import httpx
import pytest

from agent_sessions import brand, brand_store, hq_contacts, prefs, prompts, review

SOURCE = "https://git.northwind.example/ops"
WEBP = b"RIFF\x24\x00\x00\x00WEBPVP8 " + b"\x00" * 64
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64
WEBM = b"\x1a\x45\xdf\xa3" + b"\x00" * 64
PERSONALITY = "You are {name}. You keep {user} informed, plainly and briefly."


def _contact(cid: str, name: str, **over) -> dict:
    return {"id": cid, "name": name, "personality": PERSONALITY, **over}


def _doc(**over) -> dict:
    doc = {
        "id": "northwind",
        "name": "Northwind Ops",
        "links": {"source_url": SOURCE},
        "hq": {"generals": True, "default_contact": "random"},
    }
    doc.update(over)
    return doc


@pytest.fixture
def state(tmp_path, monkeypatch) -> Path:
    sdir = tmp_path / "state"
    monkeypatch.setenv(brand.EDITION_ENV, "whitelabel")
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(sdir))
    brand.reset()
    yield sdir
    brand.reset()


def _pack(tmp_path: Path, monkeypatch, doc: dict, files: dict[str, bytes] | None = None) -> Path:
    root = tmp_path / "pack"
    root.mkdir(mode=0o700)
    (root / "brand.toml").write_text(brand_store.to_toml(doc), encoding="utf-8")
    for rel, body in (files or {}).items():
        p = root / rel
        p.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        p.write_bytes(body)
    monkeypatch.setenv(brand.BRAND_DIR_ENV, str(root))
    brand.reset()
    return root


# ---- the document and the loader -------------------------------------------------------------


def test_a_brand_brings_its_own_contacts_and_can_switch_the_generals_off(state):
    doc = _doc(hq={"generals": False, "contacts": [_contact("c-ana", "Ana Ruiz", role="Ops lead")]})
    b = brand_store.save(doc).brand
    assert not b.hq_generals
    assert [c.id for c in b.hq_contacts] == ["c-ana"]
    roster = hq_contacts.roster()
    assert [c.id for c in roster] == ["c-ana"]
    ana = roster[0]
    assert not ana.builtin and ana.role == "Ops lead"
    # The fixed frame wraps the operator's text, with {name} and {user} filled in ({user} on the
    # wire, per the wording style: #2551 W4).
    sent = prompts.effective(ana.prompt_id)
    assert sent.startswith("You are Ana Ruiz, the Commander's HQ contact. You are Ana Ruiz.")
    assert "{name}" not in ana.persona and "{user}" not in sent and "{address}" not in sent
    assert "If the Commander sincerely asks whether you are an AI" in sent


def test_the_stock_edition_is_always_the_generals(monkeypatch):
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    brand.reset()
    try:
        assert hq_contacts.roster() == hq_contacts.CONTACTS
        assert hq_contacts.roster_ids() == hq_contacts.IDS
    finally:
        brand.reset()


@pytest.mark.parametrize(
    ("contacts", "field"),
    [
        ([_contact(f"c-n{i}", f"N {i}") for i in range(13)], "hq.contacts"),
        ([_contact("asia-woman", "A")], "hq.contacts.id"),
        ([_contact("c-a", "A"), _contact("c-a", "B")], "hq.contacts"),
        ([_contact("c-a", "A", personality="x" * 2001)], "hq.contacts.c-a.personality"),
        ([_contact("c-a", "A", personality="")], "hq.contacts.c-a.personality"),
        ([_contact("c-a", "A", personality="a\x00b")], "hq.contacts.c-a.personality"),
        ([_contact("c-a", "")], "hq.contacts.c-a.name"),
        ([_contact("c-a", "A", call_speed=3.0)], "hq.contacts.c-a.call_speed"),
        ([_contact("c-a", "A", voice_group="robot")], "hq.contacts.c-a.voice_group"),
        ([_contact("c-a", "A", call_style="Loud!")], "hq.contacts.c-a.call_style"),
        ([_contact("c-a", "A", accent="x")], "hq.contacts.c-a.accent"),
    ],
)
def test_the_loader_holds_the_contact_limits(state, contacts, field):
    with pytest.raises(brand.BrandError) as e:
        brand_store.save(_doc(hq={"contacts": contacts}))
    assert e.value.field == field


def test_twelve_contacts_fit_and_newlines_are_kept(state):
    many = [_contact(f"c-n{i}", f"N {i}") for i in range(12)]
    many[0]["personality"] = "Line one.\nLine two."
    b = brand_store.save(_doc(hq={"contacts": many})).brand
    assert len(b.hq_contacts) == 12
    assert b.hq_contacts[0].personality == "Line one.\nLine two."
    assert brand.load().hash == b.hash  # the TOML round-trips


def test_media_are_sniffed_capped_and_belong_to_a_contact(state):
    doc = _doc(hq={"contacts": [_contact("c-ana", "Ana")]})
    b = brand_store.save(doc, {"hq/c-ana/portrait": WEBP, "hq/c-ana/loop": WEBM}).brand
    assert b.assets["hq/c-ana/portrait"].mime == "image/webp"
    assert b.assets["hq/c-ana/loop"].mime == "video/webm"
    svg = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>'
    with pytest.raises(brand.BrandError) as e:
        brand_store.save(doc, {"hq/c-ana/portrait": svg})
    assert e.value.field == "hq.contacts.c-ana.portrait"
    with pytest.raises(brand.BrandError) as e:
        brand_store.save(doc, {"hq/c-ana/loop": WEBM + b"\x00" * brand.LOOP_MAX_BYTES})
    assert e.value.field == "hq.contacts.c-ana.loop"
    with pytest.raises(brand.BrandError):
        brand_store.save(doc, {"hq/c-ana/loop": JPEG})  # a still where the loop goes


def test_a_png_portrait_must_carry_its_size(state):
    """The same rule as the logo kit (#2618): a PNG cut short inside its IHDR is refused."""
    doc = _doc(hq={"contacts": [_contact("c-ana", "Ana")]})
    head = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR\x00\x00\x02\x00\x00\x00\x02\xab"
    b = brand_store.save(doc, {"hq/c-ana/portrait": head + b"\x00" * 64}).brand
    assert b.assets["hq/c-ana/portrait"].mime == "image/png"
    with pytest.raises(brand.BrandError, match="damaged PNG") as e:
        brand_store.save(doc, {"hq/c-ana/portrait": head[:18]})
    assert e.value.field == "hq.contacts.c-ana.portrait"


def test_a_pack_folder_for_a_contact_the_brand_lacks_is_refused(tmp_path, monkeypatch, state):
    _pack(tmp_path, monkeypatch, _doc(), {"hq/c-ghost/portrait.jpg": JPEG})
    with pytest.raises(brand.BrandError) as e:
        brand.load()
    assert e.value.field == "hq/c-ghost"


def test_contact_media_count_against_the_one_whole_brand_cap(tmp_path, monkeypatch, state):
    """Each layer fits on its own; together their files don't: the cap is the WHOLE brand's."""
    portrait = JPEG + b"\x00" * 600
    monkeypatch.setattr(brand, "BRAND_MAX_BYTES", 1000)
    _pack(
        tmp_path,
        monkeypatch,
        _doc(hq={"contacts": [_contact("c-a", "A")]}),
        {"hq/c-a/portrait.jpg": portrait},
    )
    assert brand.load().assets["hq/c-a/portrait"].data == portrait
    with pytest.raises(brand.BrandError) as e:
        hq_contacts.create({"name": "B", "personality": "Brief."}, {"portrait": portrait})
    assert e.value.field == "brand"


def test_a_pack_contact_is_overridden_by_id_and_the_order_is_the_states(
    tmp_path, monkeypatch, state
):
    pack = _doc(
        hq={"contacts": [_contact("c-pack", "Pack One", role="from the pack")]},
    )
    _pack(tmp_path, monkeypatch, pack)
    hq_contacts.create({"name": "Own One", "personality": PERSONALITY})
    assert dict(brand.current().hq_sources) == {"c-pack": "pack", "c-own-one": "state"}
    hq_contacts.patch("c-pack", {"role": "edited here"})
    b = brand.current()
    assert dict(b.hq_sources) == {"c-pack": "override", "c-own-one": "state"}
    assert [(c.id, c.role) for c in b.hq_contacts] == [
        ("c-pack", "edited here"),
        ("c-own-one", ""),
    ]
    hq_contacts.reorder(["c-own-one", "c-pack"])
    assert [c.id for c in brand.current().hq_contacts] == ["c-own-one", "c-pack"]
    # Reset to pack: the override goes, the pack's contact stays.
    hq_contacts.delete("c-pack")
    assert [(c.id, c.role) for c in brand.current().hq_contacts] == [
        ("c-own-one", ""),
        ("c-pack", "from the pack"),
    ]
    assert dict(brand.current().hq_sources) == {"c-own-one": "state", "c-pack": "pack"}
    with pytest.raises(hq_contacts.ContactError) as e:
        hq_contacts.delete("c-pack")
    assert e.value.status == 409
    assert brand.load().hash == brand.current().hash  # the next start agrees
    assert brand.load().hq_sources == brand.current().hq_sources


# ---- the mutation service --------------------------------------------------------------------


def _snapshots(sdir: Path) -> list[str]:
    return sorted(p.name for p in (sdir / brand.SNAPSHOTS).iterdir())


def test_create_patch_delete_keep_one_snapshot_and_take_the_media_along(state):
    saved, cid = hq_contacts.create(
        {"name": "Ana Ruiz", "role": "Ops", "personality": PERSONALITY},
        {"portrait": JPEG},
    )
    assert cid == "c-ana-ruiz"
    root = state / brand.SNAPSHOTS / _snapshots(state)[0]
    assert (root / "hq" / "c-ana-ruiz" / "portrait.jpg").read_bytes() == JPEG
    _, again = hq_contacts.create({"name": "Ana Ruiz", "personality": PERSONALITY})
    assert again == "c-ana-ruiz-2"
    hq_contacts.patch(cid, {"call_speed": 1.2}, {"portrait": WEBP})
    assert len(_snapshots(state)) == 1
    root = state / brand.SNAPSHOTS / _snapshots(state)[0]
    assert sorted(p.name for p in (root / "hq" / cid).iterdir()) == ["portrait.webp"]
    assert brand.current().hq_contacts[0].call_speed == 1.2
    hq_contacts.patch(cid, {}, {"portrait": None})
    assert "hq/c-ana-ruiz/portrait" not in brand.current().assets
    hq_contacts.delete(cid)
    root = state / brand.SNAPSHOTS / _snapshots(state)[0]
    assert [c.id for c in brand.current().hq_contacts] == ["c-ana-ruiz-2"]
    assert not (root / "hq" / cid).exists()


def test_unknown_fields_ids_and_a_full_roster_are_refused(state):
    with pytest.raises(hq_contacts.ContactError) as e:
        hq_contacts.create({"name": "A", "personality": PERSONALITY, "id": "c-mine"})
    assert e.value.field == "id"
    with pytest.raises(hq_contacts.ContactError) as e:
        hq_contacts.patch("c-nobody", {"name": "B"})
    assert e.value.status == 404
    for i in range(brand.CONTACTS_MAX):
        hq_contacts.create({"name": f"N{i}", "personality": PERSONALITY})
    with pytest.raises(hq_contacts.ContactError) as e:
        hq_contacts.create({"name": "One more", "personality": PERSONALITY})
    assert e.value.field == "hq.contacts"
    with pytest.raises(hq_contacts.ContactError):
        hq_contacts.reorder(["c-n0"])  # not every contact


def test_the_generals_switch_deletes_nothing(state):
    hq_contacts.create({"name": "Ana", "personality": PERSONALITY})
    hq_contacts.set_generals(False)
    assert hq_contacts.roster_ids() == ("c-ana",)
    hq_contacts.set_generals(True)
    assert hq_contacts.roster_ids() == (*hq_contacts.IDS, "c-ana")


def test_a_brand_page_save_keeps_the_contacts_and_their_media(state):
    hq_contacts.create({"name": "Ana", "personality": PERSONALITY}, {"portrait": JPEG})
    doc = brand_store.document(brand.current())
    assert "contacts" not in doc["hq"]  # Settings → Brand never carries them
    b = brand_store.save({**doc, "tagline": "Now with a tagline"}).brand
    assert [c.id for c in b.hq_contacts] == ["c-ana"]
    assert "hq/c-ana/portrait" in b.assets


def test_export_and_import_carry_the_contacts(state):
    hq_contacts.create({"name": "Ana", "personality": PERSONALITY}, {"portrait": JPEG})
    hq_contacts.set_generals(False)
    pack = brand_store.export(brand.current())
    names = zipfile.ZipFile(io.BytesIO(pack)).namelist()
    assert "hq/c-ana/portrait.jpg" in names
    hq_contacts.delete("c-ana")
    doc, files = brand_store.read_pack(pack)
    b = brand_store.save(doc, files, replace=True).brand
    assert [c.id for c in b.hq_contacts] == ["c-ana"] and not b.hq_generals
    assert b.assets["hq/c-ana/portrait"].data == JPEG


def test_an_import_refuses_media_outside_a_contact_folder(state):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, body in (
            ("brand.toml", brand_store.to_toml(_doc()).encode()),
            ("hq/portrait.jpg", JPEG),
            ("hq/c-a/portrait.svg", b"<svg/>"),
        ):
            info = zipfile.ZipInfo(name)
            info.external_attr = (stat.S_IFREG | 0o644) << 16
            zf.writestr(info, body)
    with pytest.raises(brand_store.Refused) as e:
        brand_store.read_pack(buf.getvalue())
    assert len(e.value.reasons) == 2


def test_a_managed_pack_locks_the_contacts(tmp_path, monkeypatch, state):
    _pack(tmp_path, monkeypatch, {**_doc(), "managed": True})
    for write in (
        lambda: hq_contacts.create({"name": "A", "personality": PERSONALITY}),
        lambda: hq_contacts.set_generals(False),
    ):
        with pytest.raises(brand_store.Managed):
            write()


def test_the_toml_writer_escapes_every_character_toml_accepts(state):
    name = 'Zoë "Z" \\ 🚀'
    b = brand_store.save(_doc(hq={"contacts": [_contact("c-z", name)]})).brand
    assert b.hq_contacts[0].name == name
    assert brand.load().hq_contacts[0].name == name


# ---- the roster's rules ----------------------------------------------------------------------


def test_a_removed_or_hidden_contact_reads_as_off_never_as_another(state):
    hq_contacts.create({"name": "Ana", "personality": PERSONALITY})
    hq_contacts.create({"name": "Ben", "personality": PERSONALITY})
    assert hq_contacts.coerce_pref("c-ana") == "c-ana"
    hq_contacts.delete("c-ana")
    assert hq_contacts.coerce_pref("c-ana") == hq_contacts.OFF
    assert hq_contacts.resolve("c-ana") == hq_contacts.OFF
    hq_contacts.set_generals(False)
    assert hq_contacts.coerce_pref("asia-woman") == hq_contacts.OFF
    assert hq_contacts.coerce_pref("not a contact") == hq_contacts.DEFAULT_PREF
    with pytest.raises(KeyError):
        hq_contacts.prompt_id("asia-woman")


def test_a_packs_default_contact_is_the_choice_until_the_operator_makes_one(
    tmp_path, monkeypatch, state
):
    pack = {
        "hq": {
            "generals": False,
            "default_contact": "c-ana",
            "contacts": [_contact("c-ana", "Ana"), _contact("c-ben", "Ben")],
        }
    }
    _pack(tmp_path, monkeypatch, _doc(**pack))
    path = tmp_path / "prefs.json"
    assert prefs.get_hq_contact(path) == "c-ana"  # nothing stored: the pack's default
    assert prefs.get_hq_contact_state(path)[0] == "c-ana"
    prefs.set_hq_contact_versioned("c-ben", path)
    assert prefs.get_hq_contact(path) == "c-ben"  # the operator's choice wins
    prefs.set_hq_contact_versioned("random", path)
    assert prefs.get_hq_contact(path) == "random"


def test_a_default_naming_no_one_in_the_roster_is_off(tmp_path, monkeypatch, state):
    _pack(tmp_path, monkeypatch, _doc(hq={"generals": False, "default_contact": "c-gone"}))
    assert hq_contacts.default_pref() == hq_contacts.OFF
    assert prefs.get_hq_contact(tmp_path / "prefs.json") == hq_contacts.OFF


#: Random over a roster (#2634): a shared vector, the client's `contactForDay` pins the same.
RANDOM_VECTOR = [(0, "c-a"), (1, "c-b"), (2, "c-c"), (3, "c-a"), (20437, "c-b")]


def test_random_keeps_the_generals_permutation_and_cycles_any_other_roster(state):
    assert [hq_contacts.contact_for_day(d) for d in range(13)] == list(hq_contacts.PERM)
    roster = ("c-a", "c-b", "c-c")
    assert [(d, hq_contacts.contact_for_day(d, roster)) for d, _ in RANDOM_VECTOR] == RANDOM_VECTOR
    assert hq_contacts.contact_for_day(5, ()) == hq_contacts.OFF
    hq_contacts.set_generals(False)
    assert hq_contacts.speaker(hq_contacts.RANDOM, 0) == hq_contacts.OFF  # nobody: HQ is Off


# ---- the prompt registry ---------------------------------------------------------------------


def test_a_brand_contacts_persona_is_a_runtime_registry_prompt(state):
    hq_contacts.create({"name": "Ana", "personality": PERSONALITY})
    pid = hq_contacts.prompt_id("c-ana")
    assert pid == "hq_persona_c_ana" and prompts.is_contact_owned(pid)
    text = prompts.effective(pid)
    persona = hq_contacts.get("c-ana").persona
    assert text == prompts._render(persona, prompts.RenderContext.of(brand.current()))
    assert text in prompts.effective_set()
    row = next(r for r in prompts.catalog() if r["id"] == pid)
    assert row["read_only"] and row["group"] == "HQ contacts"
    assert "read_only" not in next(r for r in prompts.catalog() if r["id"] != pid)
    with pytest.raises(prompts.ContactOwnedError):
        prompts.set_value(pid, "You are someone else.")
    with pytest.raises(prompts.ContactOwnedError):
        prompts.reset(pid)
    hq_contacts.delete("c-ana")
    assert text not in prompts.effective_set()
    with pytest.raises(prompts.UnknownPromptError):
        prompts.get(pid)


def test_a_turn_keeps_the_persona_it_was_admitted_with(state):
    """Edit or remove a contact between admission and send: the running turn's request still
    passes the outbound check; a request outside the turn's context does not."""
    hq_contacts.create({"name": "Ana", "personality": PERSONALITY})
    admitted = prompts.effective(hq_contacts.prompt_id("c-ana"))
    ctx = contextvars.copy_context()
    ctx.run(review.admit, admitted)
    hq_contacts.delete("c-ana")
    msgs = [{"role": "system", "content": admitted}, {"role": "user", "content": "hi"}]
    ctx.run(review._assert_registered_system_prompts, msgs)  # the admitted turn: accepted
    with pytest.raises(review.ReviewError):
        review._assert_registered_system_prompts(msgs)  # anything else: refused


@pytest.mark.anyio
async def test_new_turn_admits_the_persona_once(state, monkeypatch):
    from agent_sessions import ask_orchestrator

    hq_contacts.create({"name": "Ana", "personality": PERSONALITY})
    monkeypatch.setattr(ask_orchestrator, "_history_tainted", lambda cid, tid: False)
    turn = await ask_orchestrator._new_turn(
        "c1",
        "t1",
        "hello",
        working_keys=set(),
        busy_keys=None,
        answering=None,
        contact="c-ana",
        via=None,
        call_answers="brief",
        replying_to=None,
        descriptors=[],
        operator=None,
        app=None,
    )
    admitted = ask_orchestrator._persona(turn)
    hq_contacts.patch("c-ana", {"personality": "You are a different person now."})
    assert ask_orchestrator._persona(turn) == admitted  # unchanged mid-turn
    assert "different person" not in admitted[0]["content"]


@pytest.fixture
def anyio_backend():
    return "asyncio"


# ---- the routes ------------------------------------------------------------------------------


def _client(app, cfg) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="https://testserver",
        headers={"Origin": cfg.origin},
    )


async def _operator(app, cfg) -> httpx.AsyncClient:
    op = _client(app, cfg)
    r = await op.post("/login", data={"username": "marcus", "password": "hunter2"})
    assert r.status_code in (200, 303), r.text
    op.headers["X-CSRF-Token"] = (await op.get("/api/config")).json()["csrf"]
    return op


def _form(fields: dict, **media: bytes) -> dict:
    parts = {"document": (None, json.dumps(fields))}
    parts |= {k: (k, v, "application/octet-stream") for k, v in media.items()}
    return parts


@pytest.mark.anyio
async def test_the_contacts_routes(auth_cfg, state):
    from agent_sessions.main import create_app

    app = create_app(auth_cfg)
    op = await _operator(app, auth_cfg)
    async with contextlib.aclosing(op):
        r = await op.get("/api/hq/contacts")
        assert r.status_code == 200
        assert [c["id"] for c in r.json()["contacts"]] == list(hq_contacts.IDS)
        assert r.json()["contacts"][0]["media"]["poster"] == "hq/asia-woman.jpg"
        assert r.json()["contacts"][0]["role"] == "Asia"  # a General's line is their region
        assert r.json()["cycle"] == list(hq_contacts.PERM)  # Random's order, sent to the client
        before = r.json()["brand_hash"]
        assert before == brand.current().hash
        r = await op.post(
            "/api/hq/contacts",
            files=_form({"name": "Ana Ruiz", "personality": PERSONALITY}, portrait=WEBP),
        )
        assert r.status_code == 200, r.text
        cid = r.json()["id"]
        # Every roster names the brand it was read from: the write's answer the new one, as does a
        # read after it (#2660: a page files an answer under that brand, never under another).
        assert r.json()["roster"]["brand_hash"] == brand.current().hash != before
        roster = (await op.get("/api/hq/contacts")).json()
        assert roster["brand_hash"] == brand.current().hash
        ana = roster["contacts"][-1]
        assert ana["id"] == cid and not ana["builtin"] and "personality" not in ana
        poster = ana["media"]["poster"]
        assert poster.startswith("/brand/") and poster.endswith("/hq/c-ana-ruiz/portrait.webp")
        f = await op.get(poster)
        assert f.status_code == 200 and f.headers["content-type"] == "image/webp"
        assert f.headers["x-content-type-options"] == "nosniff"
        ed = (await op.get("/api/hq/contacts/editor")).json()
        assert ed["contacts"][0]["personality"] == PERSONALITY
        assert ed["contacts"][0]["source"] == "state" and ed["editable"]
        assert ed["default_personality"] == hq_contacts.DEFAULT_PERSONALITY
        assert ed["limits"]["contacts_max"] == brand.CONTACTS_MAX
        r = await op.patch(f"/api/hq/contacts/{cid}", files=_form({"call_speed": 9}))
        assert r.status_code == 422
        assert r.json()["detail"]["field"] == f"hq.contacts.{cid}.call_speed"
        r = await op.patch(
            f"/api/hq/contacts/{cid}", files=_form({"role": "Ops", "remove": ["portrait"]})
        )
        assert r.status_code == 200 and r.json()["editor"]["contacts"][0]["role"] == "Ops"
        assert r.json()["editor"]["contacts"][0]["media"]["poster"] is None
        r = await op.put("/api/hq/contacts/generals", json={"enabled": False})
        assert r.status_code == 200
        assert [c["id"] for c in r.json()["roster"]["contacts"]] == [cid]
        assert r.json()["roster"]["cycle"] == [cid]
        r = await op.post("/api/hq/contacts/order", json={"ids": ["c-x"]})
        assert r.status_code == 422
        # The pref names the contact; removing it reads as Off, and the roster says why.
        r = await op.post("/api/prefs", json={"hq_contact": cid})
        assert r.status_code == 200, r.text
        r = await op.delete(f"/api/hq/contacts/{cid}")
        assert r.status_code == 200 and r.json()["roster"]["contacts"] == []
        assert r.json()["roster"]["chosen_removed"]
        assert prefs.get_hq_contact() == hq_contacts.OFF
        r = await op.delete(f"/api/hq/contacts/{cid}")
        assert r.status_code == 404
        # Settings → Brand can't write the contacts: HQ → Contacts is their only editor.
        doc = {**_doc(), "hq": {"contacts": []}}
        r = await op.put("/api/brand", files={"document": (None, json.dumps(doc))})
        assert r.status_code == 422 and r.json()["detail"]["field"] == "hq.contacts"


@pytest.mark.anyio
async def test_a_contact_persona_cannot_be_edited_on_the_prompts_page(
    auth_cfg, state, tmp_path, monkeypatch
):
    from agent_sessions.main import create_app

    hq_contacts.create({"name": "Ana", "personality": PERSONALITY})
    app = create_app(auth_cfg)
    op = await _operator(app, auth_cfg)
    async with contextlib.aclosing(op):
        rows = (await op.get("/api/prompts")).json()["prompts"]
        assert any(r["id"] == "hq_persona_c_ana" and r["read_only"] for r in rows)
        for body in ({"value": "You are someone else."}, {"reset": True}):
            r = await op.patch("/api/prompts/hq_persona_c_ana", json=body)
            assert r.status_code == 409, r.text
    # Managed or not: still 409, never a write through this route.
    _pack(tmp_path, monkeypatch, {**_doc(), "managed": True,
                                  "hq": {"contacts": [_contact("c-ana", "Ana")]}})  # fmt: skip
    app = create_app(auth_cfg)
    op = await _operator(app, auth_cfg)
    async with contextlib.aclosing(op):
        r = await op.patch("/api/prompts/hq_persona_c_ana", json={"value": "x"})
        assert r.status_code == 409
        r = await op.post("/api/hq/contacts", files=_form({"name": "B"}))
        assert r.status_code == 409


@pytest.mark.anyio
async def test_the_stock_edition_has_no_contact_writes(auth_cfg, monkeypatch):
    from agent_sessions.main import create_app

    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    brand.reset()
    app = create_app(auth_cfg)
    op = await _operator(app, auth_cfg)
    async with contextlib.aclosing(op):
        r = await op.get("/api/hq/contacts")
        assert r.status_code == 200 and not r.json()["editable"]
        r = await op.put("/api/hq/contacts/generals", json={"enabled": False})
        assert r.status_code == 404
        r = await op.post("/api/hq/contacts", files=_form({"name": "B"}))
        assert r.status_code == 404
    brand.reset()


@contextlib.contextmanager
def _reads_under(base: Path, *roots: Path):
    """Every file or directory under one of ``roots`` opened or listed while the block runs, as
    paths relative to ``base``."""
    import builtins
    import os

    base = base.resolve()
    watched = [r.resolve() for r in roots]
    seen: list[str] = []
    real = {"open": builtins.open, "os_open": os.open, "scandir": os.scandir, "listdir": os.listdir}

    def note(path) -> None:
        try:
            p = Path(os.fsdecode(path)).resolve()
        except (TypeError, ValueError):
            return
        if any(p == r or r in p.parents for r in watched):
            seen.append(str(p.relative_to(base)))

    def opener(file, *a, **k):
        note(file)
        return real["open"](file, *a, **k)

    def os_opener(path, *a, **k):
        note(path)
        return real["os_open"](path, *a, **k)

    def scandir(path="."):
        note(path)
        return real["scandir"](path)

    def listdir(path="."):
        note(path)
        return real["listdir"](path)

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(builtins, "open", opener)
        mp.setattr(io, "open", opener)
        mp.setattr(os, "open", os_opener)
        mp.setattr(os, "scandir", scandir)
        mp.setattr(os, "listdir", listdir)
        yield seen


@pytest.mark.anyio
async def test_contact_reads_are_served_from_the_loaded_snapshot(
    auth_cfg, tmp_path, monkeypatch, state
):
    """#2551's request-path gate: the roster, the editor and a contact's media come from the
    brand held in memory. A request never opens or lists a layer's files, the pack's or the
    state's."""
    from agent_sessions.main import create_app

    pack = _pack(
        tmp_path,
        monkeypatch,
        _doc(hq={"contacts": [_contact("c-pack", "Pack One")]}),
        {"hq/c-pack/portrait.jpg": JPEG},
    )
    _, cid = hq_contacts.create(
        {"name": "Ana Ruiz", "personality": PERSONALITY}, {"portrait": WEBP, "loop": WEBM}
    )
    hq_contacts.patch("c-pack", {"role": "edited here"})
    app = create_app(auth_cfg)
    op = await _operator(app, auth_cfg)
    async with contextlib.aclosing(op):
        roster = (await op.get("/api/hq/contacts")).json()  # warm: files() builds its map once
        media = {c["id"]: c["media"] for c in roster["contacts"]}
        urls = [media["c-pack"]["poster"], media[cid]["poster"], media[cid]["webm"]]
        await op.get(urls[0])
        with _reads_under(tmp_path, pack, state) as seen:
            brand.load()  # the instrument works: a real load opens both layers
        assert any(p.startswith("pack/") for p in seen)
        assert any(p.startswith(f"state/{brand.SNAPSHOTS}/") for p in seen)
        with _reads_under(tmp_path, pack, state) as seen:
            r = await op.get("/api/hq/contacts")
            assert r.status_code == 200
            assert [c["id"] for c in r.json()["contacts"]][-2:] == ["c-pack", cid]
            r = await op.get("/api/hq/contacts/editor")
            assert r.status_code == 200
            rows = {c["id"]: c for c in r.json()["contacts"]}
            assert rows["c-pack"]["source"] == "pack" and rows["c-pack"]["overridden"]
            assert rows[cid]["source"] == "state" and not rows[cid]["overridden"]
            for url, body in zip(urls, (JPEG, WEBP, WEBM), strict=True):
                f = await op.get(url)
                assert f.status_code == 200 and f.content == body
        assert seen == []
