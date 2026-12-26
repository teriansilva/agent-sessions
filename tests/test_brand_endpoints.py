"""The brand's endpoints and trust roots (#2551 W6, the seam): what a pack may point a feature at,
the trust roots that must come with it, and the one call a client asks."""

from __future__ import annotations

import base64
import os
import stat
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent_sessions import brand, brand_store

SOURCE = "https://git.northwind.example/ops"
RENAMED = f'id = "northwind"\nname = "Northwind Ops"\n[links]\nsource_url = "{SOURCE}"\n'
FEED = "https://plugins.northwind.example/feed"
FRESH = "https://fresh.northwind.example/v1"


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    monkeypatch.setenv(brand.STATE_DIR_ENV, str(tmp_path / "state"))
    brand.reset()
    yield
    brand.reset()


def _key(kind: str = "ssh-ed25519", seed: int = 0) -> str:
    """A well-formed public key blob of ``kind`` (its bytes need not be a real curve point: the
    loader checks the shape, the feature's ssh-keygen checks signatures)."""
    k = kind.encode()
    blob = len(k).to_bytes(4, "big") + k + (32).to_bytes(4, "big") + bytes([seed]) * 32
    return f"{kind} {base64.b64encode(blob).decode()}"


def signers(principal: str = "release@northwind", seed: int = 0) -> str:
    return f"# a comment\n\n{principal} {_key(seed=seed)}\n"


def _pack(root: Path, toml: str, trust: dict[str, str] | None = None) -> Path:
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(root, 0o700)
    (root / "brand.toml").write_text(toml, encoding="utf-8")
    if trust is not None:
        (root / "trust").mkdir(mode=0o700, exist_ok=True)
        os.chmod(root / "trust", 0o700)
        for name, content in trust.items():
            p = root / "trust" / name
            p.write_text(content, encoding="utf-8")
            os.chmod(p, 0o600)
    return root


def _wl(pack: Path | None = None) -> dict[str, str]:
    env = {brand.EDITION_ENV: "whitelabel"}
    if pack is not None:
        env[brand.BRAND_DIR_ENV] = str(pack)
    return env


def _eps(**kv: str) -> str:
    return "[endpoints]\n" + "".join(f'{k} = "{v}"\n' for k, v in kv.items())


def _load(tmp_path, toml: str, trust: dict[str, str] | None = None) -> brand.Brand:
    return brand.load(_wl(_pack(tmp_path / "p", toml, trust)))


def _refused(tmp_path, toml: str, trust: dict[str, str] | None = None) -> brand.BrandError:
    with pytest.raises(brand.BrandError) as e:
        _load(tmp_path, toml, trust)
    return e.value


FEED_PACK = RENAMED + _eps(plugin_feed=FEED, freshness=FRESH)
FEED_TRUST = {
    "feed-signers": signers("plugin-feed"),
    "freshness-signers": signers("freshness@nw", 1),
}


# --- what a pack may point at ---------------------------------------------------------------


def test_a_pack_with_its_trust_roots_loads_them_once_with_fingerprints(tmp_path):
    b = _load(tmp_path, FEED_PACK, FEED_TRUST)
    assert dict(b.endpoints) == {"plugin_feed": FEED, "freshness": FRESH}
    assert sorted(b.trust) == ["feed-signers", "freshness-signers"]
    t = b.trust["feed-signers"]
    assert t.data == FEED_TRUST["feed-signers"].encode()
    assert len(t.fingerprint) == 16 and int(t.fingerprint, 16) >= 0


@pytest.mark.parametrize(
    ("toml", "trust", "field", "says"),
    [
        (
            RENAMED + _eps(gallery="https://gallery.nw.example"),
            {},
            "endpoints.gallery",
            "trust/feed-signers",
        ),
        (RENAMED + _eps(freshness=FRESH), {}, "endpoints.freshness", "trust/freshness-signers"),
        (
            RENAMED + _eps(updates_repo="nw/deck"),
            {},
            "endpoints.updates_repo",
            "trust/release-signers",
        ),
        # The feed needs its freshness service and both keys (#2663: freshness is its own service).
        (
            RENAMED + _eps(plugin_feed=FEED),
            FEED_TRUST,
            "endpoints.plugin_feed",
            "endpoints.freshness",
        ),
        (
            FEED_PACK,
            {"feed-signers": signers()},
            "endpoints.plugin_feed",  # the feed lists the freshness key too, and comes first
            "trust/freshness-signers",
        ),
        (
            RENAMED + _eps(analytics="https://stats.nw.example/api/send"),
            None,
            "endpoints.analytics",
            "analytics_website_id",
        ),
        (
            RENAMED + _eps(analytics_website_id="abc-123"),
            None,
            "endpoints.analytics_website_id",
            "endpoints.analytics",
        ),
    ],
)
def test_an_endpoint_without_what_it_needs_refuses_start_naming_it(
    tmp_path, toml, trust, field, says
):
    e = _refused(tmp_path, toml, trust)
    assert e.field == field
    assert says in e.message


def test_the_gallery_alone_needs_only_the_feed_key(tmp_path):
    # Gallery without a plugin feed (#2663): no freshness service is required to load. Long-lived
    # cuts then have no statement and are refused by the gallery itself, as today.
    b = _load(
        tmp_path,
        RENAMED + _eps(gallery="https://gallery.nw.example/v1"),
        {"feed-signers": signers()},
    )
    assert b.endpoints["gallery"] == "https://gallery.nw.example/v1"
    assert "freshness" not in b.endpoints


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("gallery", "https://relay.battlelab.superstatus.io/catalogs/gallery/v1"),
        ("freshness", "https://battlelabos.com/fresh"),
        ("analytics", "https://analytics.superstatus.io/api/send"),
        ("relay", "wss://battlelab.superstatus.io/relay/ws"),
        ("updates_repo", "teriansilva/agent-sessions"),
    ],
)
def test_a_brand_may_not_name_a_battlelab_service(tmp_path, key, value):
    trust = {
        f: signers(seed=i)
        for i, f in enumerate(("feed-signers", "freshness-signers", "release-signers"))
    }
    extra = {"analytics_website_id": "x1"} if key == "analytics" else {}
    e = _refused(tmp_path, RENAMED + _eps(**{key: value}, **extra), trust)
    assert e.field == f"endpoints.{key}"
    assert "BattleLab" in e.message


def test_freshness_is_an_https_endpoint(tmp_path):
    e = _refused(
        tmp_path,
        RENAMED + _eps(freshness="http://fresh.nw.example"),
        {"freshness-signers": signers()},
    )
    assert e.field == "endpoints.freshness"


def test_a_website_id_is_checked(tmp_path):
    e = _refused(
        tmp_path,
        RENAMED
        + _eps(analytics="https://stats.nw.example/api/send", analytics_website_id="no spaces"),
    )
    assert e.field == "endpoints.analytics_website_id"


# --- the trust files ------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("content", "says"),
    [
        ("", "no signer entries"),
        ("# only comments\n", "no signer entries"),
        ("release@nw\n", "line 1"),
        ("ssh-ed25519 AAAA\n", "line 1"),  # no principal
        ("p@nw ssh-ed25519 not*base64\n", "base64"),
        ("p@nw " + _key().replace("ssh-ed25519 ", "ssh-rsa ", 1) + "\n", "not a ssh-rsa key"),
        ("p@nw \x07 " + _key() + "\n", "control"),
    ],
)
def test_a_malformed_trust_file_is_refused_naming_it(tmp_path, content, says):
    e = _refused(tmp_path, RENAMED + _eps(updates_repo="nw/deck"), {"release-signers": content})
    assert e.field == "trust/release-signers"
    assert says in e.message


def test_options_before_the_key_are_accepted(tmp_path):
    line = f'freshness@nw namespaces="nw-freshness" {_key()}\n'
    b = _load(tmp_path, RENAMED + _eps(freshness=FRESH), {"freshness-signers": line})
    assert "freshness-signers" in b.trust


def test_an_unknown_trust_file_is_refused_not_ignored(tmp_path):
    e = _refused(tmp_path, RENAMED, {"feed-signer": signers()})  # a typo must not read as "absent"
    assert e.field == "trust/feed-signer"


def _bounded(seconds: int = 5):
    """Fails the test instead of hanging it when a call blocks (a FIFO's open)."""
    import signal

    def hung(*_a):
        raise TimeoutError("blocked")

    old = signal.signal(signal.SIGALRM, hung)
    signal.alarm(seconds)
    try:
        yield
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, old)


bounded = __import__("contextlib").contextmanager(_bounded)


def _fifo_pack(tmp_path) -> Path:
    pack = _pack(tmp_path / "p", RENAMED + _eps(updates_repo="nw/deck"), {})
    os.mkfifo(pack / "trust" / "release-signers", 0o600)
    return pack


def test_a_fifo_at_a_trust_name_is_refused_without_blocking(tmp_path):
    pack = _fifo_pack(tmp_path)
    with bounded(), pytest.raises(brand.BrandError) as e:
        brand.load(_wl(pack))
    assert e.value.field == "trust/release-signers"
    assert "not a regular file" in e.value.message


def test_a_fifo_swapped_in_after_the_check_still_cannot_block(tmp_path, monkeypatch):
    """The open itself never blocks: a FIFO that appears between the check and the open is
    refused by the descriptor check."""
    pack = _fifo_pack(tmp_path)
    stand_in = tmp_path / "regular"
    stand_in.write_text("x", encoding="utf-8")
    os.chmod(stand_in, 0o600)
    regular = os.lstat(stand_in)
    real = os.lstat

    def lstat(p, *a, **k):
        return regular if str(p).endswith("release-signers") else real(p, *a, **k)

    monkeypatch.setattr(brand.os, "lstat", lstat)
    with bounded(), pytest.raises(brand.BrandError) as e:
        brand.load(_wl(pack))
    assert e.value.field == "trust/release-signers"
    assert "not a regular file" in e.value.message


def test_a_writable_trust_file_or_folder_is_refused(tmp_path):
    pack = _pack(
        tmp_path / "p", RENAMED + _eps(updates_repo="nw/deck"), {"release-signers": signers()}
    )
    os.chmod(pack / "trust" / "release-signers", 0o664)
    with pytest.raises(brand.BrandError) as e:
        brand.load(_wl(pack))
    assert (e.value.field, "0664" in e.value.message) == ("trust/release-signers", True)
    os.chmod(pack / "trust" / "release-signers", 0o600)
    os.chmod(pack / "trust", 0o770)
    with pytest.raises(brand.BrandError) as e:
        brand.load(_wl(pack))
    assert e.value.field == "trust"


def test_a_symlinked_trust_file_is_refused(tmp_path):
    pack = _pack(tmp_path / "p", RENAMED + _eps(updates_repo="nw/deck"), {})
    real = tmp_path / "elsewhere"
    real.write_text(signers())
    (pack / "trust" / "release-signers").symlink_to(real)
    with pytest.raises(brand.BrandError):
        brand.load(_wl(pack))


def test_an_oversized_trust_file_is_refused(tmp_path):
    big = signers() + "#" * brand.TRUST_MAX_BYTES
    e = _refused(tmp_path, RENAMED + _eps(updates_repo="nw/deck"), {"release-signers": big})
    assert "KB" in e.message


def _st(uid: int, mode: int) -> SimpleNamespace:
    return SimpleNamespace(st_uid=uid, st_mode=mode)


@pytest.mark.parametrize(
    ("uid", "mode", "ok"),
    [
        ("self", stat.S_IFREG | 0o600, True),
        (0, stat.S_IFREG | 0o444, True),  # root-owned, read-only: the recommended deployment
        ("other", stat.S_IFREG | 0o600, False),  # another user's file
        (0, stat.S_IFREG | 0o664, False),
        ("self", stat.S_IFLNK | 0o777, False),
    ],
)
def test_trust_ownership_service_user_or_root(uid, mode, ok):
    me = os.getuid()
    u = me if uid == "self" else (me + 4242 if uid == "other" else uid)
    if u == 0 and me == 0:
        pytest.skip("running as root")
    if ok:
        brand._check_trust_node("trust/x", _st(u, mode), directory=False)
    else:
        with pytest.raises(brand.BrandError):
            brand._check_trust_node("trust/x", _st(u, mode), directory=False)


def test_a_root_owned_pack_root_is_accepted(tmp_path, monkeypatch):
    pack = _pack(tmp_path / "p", RENAMED)
    real = Path.stat

    def fake(self, *a, **kw):
        st = real(self, *a, **kw)
        if self == pack:
            return SimpleNamespace(st_uid=0, st_mode=st.st_mode)
        return st

    monkeypatch.setattr(Path, "stat", fake)
    brand._check_dir_trust("pack", pack)  # root's pack: accepted
    with pytest.raises(brand.BrandError):
        brand._check_dir_trust("state", pack)  # the in-app layer is the app's own, never root's


# --- the in-app layer can't widen trust -----------------------------------------------------


def test_the_in_app_layer_may_not_set_a_signature_checked_endpoint(tmp_path):
    lower = brand.lower_layers(_wl(_pack(tmp_path / "p", RENAMED, {"feed-signers": signers()})))
    with pytest.raises(brand.BrandError) as e:
        brand.check_document(lower, {"endpoints": {"gallery": "https://gallery.nw.example"}})
    assert (e.value.field, e.value.message) == (
        "endpoints.gallery",
        "can only be set by the brand pack",
    )


def test_the_in_app_layer_may_repeat_the_packs_value_and_set_its_own_relay(tmp_path):
    lower = brand.lower_layers(_wl(_pack(tmp_path / "p", FEED_PACK, FEED_TRUST)))
    values = brand.check_document(
        lower,
        {"endpoints": {"plugin_feed": FEED, "relay": "wss://relay.nw.example/relay/ws"}},
    )
    assert values["endpoints"]["plugin_feed"] == FEED
    assert values["endpoints"]["relay"] == "wss://relay.nw.example/relay/ws"


def test_a_saved_brand_that_points_a_checked_endpoint_falls_back(tmp_path):
    pack = _pack(tmp_path / "p", RENAMED, {"feed-signers": signers()})
    state = tmp_path / "state"
    state.mkdir(mode=0o700)
    os.chmod(state, 0o700)
    (state / "brand.toml").write_text(RENAMED + _eps(gallery="https://gallery.nw.example"))
    b = brand.load(_wl(pack))
    assert "gallery" not in b.endpoints
    assert b.problem.startswith("endpoints.gallery")


def test_the_form_document_and_export_leave_out_pack_only_endpoints(tmp_path):
    toml = FEED_PACK.replace(
        "[endpoints]\n", '[endpoints]\nrelay = "wss://relay.nw.example/relay/ws"\n'
    )
    b = _load(tmp_path, toml, FEED_TRUST)
    doc = brand_store.document(b)
    assert doc["endpoints"] == {"relay": "wss://relay.nw.example/relay/ws"}


# --- the snapshot's hash --------------------------------------------------------------------


def test_the_hash_follows_a_key_rotation_and_is_unchanged_without_trust(tmp_path):
    plain = brand.load(_wl(_pack(tmp_path / "a", RENAMED)))
    # The W0 recipe, byte for byte, for a brand with no trust roots.
    values = brand._validate_doc(brand._compose([brand._read_layer("pack", tmp_path / "a")[0]]))
    assert plain.hash == brand._hash(values, plain.assets, plain.edition)
    one = _load(
        tmp_path, RENAMED + _eps(updates_repo="nw/deck"), {"release-signers": signers(seed=1)}
    )
    two = brand.load(
        _wl(
            _pack(
                tmp_path / "b",
                RENAMED + _eps(updates_repo="nw/deck"),
                {"release-signers": signers(seed=2)},
            )
        )
    )
    assert one.hash != two.hash
    assert one.trust["release-signers"].fingerprint != two.trust["release-signers"].fingerprint


# --- the seam -------------------------------------------------------------------------------


def test_endpoint_in_the_stock_edition_is_todays_source():
    b = brand.load({})
    assert brand.endpoint("gallery", b) is None
    assert brand.endpoint("relay", b) is None


def test_endpoint_in_an_unrenamed_whitelabel_install_is_todays_source():
    assert brand.endpoint("plugin_feed", brand.load(_wl())) is None


def test_endpoint_in_a_renamed_instance_is_the_brands_or_off(tmp_path):
    b = _load(tmp_path, FEED_PACK, FEED_TRUST)
    assert brand.endpoint("plugin_feed", b) == FEED
    assert brand.endpoint("freshness", b) == FRESH
    with pytest.raises(brand.ServiceOff) as e:
        brand.endpoint("gallery", b)
    assert e.value.service == "The public gallery"


def test_endpoint_reads_the_installed_snapshot(tmp_path):
    brand.init(_wl(_pack(tmp_path / "p", FEED_PACK, FEED_TRUST)))
    assert brand.endpoint("plugin_feed") == FEED


def test_endpoint_knows_its_keys():
    with pytest.raises(KeyError):
        brand.endpoint("analytics_website_id")


def test_trust_path_is_a_private_copy_of_the_bytes_read_at_load(tmp_path):
    pack = _pack(tmp_path / "p", FEED_PACK, FEED_TRUST)
    b = brand.load(_wl(pack))
    # The pack changes after load: the feature still verifies against what was checked.
    os.chmod(pack / "trust" / "feed-signers", 0o600)
    (pack / "trust" / "feed-signers").write_text(signers("someone-else", 9))
    p = brand.trust_path("feed-signers", b)
    assert p.read_bytes() == FEED_TRUST["feed-signers"].encode()
    assert stat.S_IMODE(p.stat().st_mode) == 0o600
    assert not str(p).startswith(str(pack))
    p.write_text("tampered")  # a damaged copy is written again, not trusted
    assert brand.trust_path("feed-signers", b).read_bytes() == FEED_TRUST["feed-signers"].encode()
    with pytest.raises(KeyError):
        brand.trust_path("release-signers", b)
