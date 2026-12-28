# ruff: noqa: F811 — the fixtures are imported from test_artifacts by name
"""Archives on the artifact host (#2956): published, judged member by member where the stdlib reads
them, and always served as a download.

The operator's call (2026-12-28): "Allow zip files!!! And rar files! Don't be that restrictive!",
then "And other archives." A zip, jar, war or tar is opened for READING only (never extracted) and
every member passes the plain-file name rule (hidden, key files) and every text member the
credential judge; one hit refuses the whole publish. A lone `.gz`/`.bz2`/`.xz`, `.zst`, `.7z` and
`.rar` are opaque files (the size cap only). Pinned in `docs/invariants/artifacts.md`.
"""

from __future__ import annotations

import gzip
import hashlib
import io
import stat
import tarfile
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from agent_sessions import artifact_store
from test_artifacts import (  # noqa: F401 — fixtures
    _csrf_headers,
    _fresh,
    _login,
    client,
    origin,
    proj,
    refused,
)

PEM = (
    "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\n"
    "-----END OPENSSH PRIVATE KEY-----\n"
)
#: The brand pack the operator asked for: `brand.toml`, the kit's SVGs, the OG image and an HQ
#: portrait and loop (binary members, never text-judged).
BRAND_PACK: dict[str, bytes] = {
    "brand.toml": b'name = "Acme"\naccent = "#0a7"\n',
    "kit/logo.svg": b'<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>',
    "kit/mark.svg": b'<svg xmlns="http://www.w3.org/2000/svg"><rect width="4"/></svg>',
    "og.png": b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + b"\x00" * 64,
    "hq/commander/portrait.jpg": b"\xff\xd8\xff\xe0\x00\x10JFIF\x00" + b"\x01" * 64,
    "hq/commander/loop.webm": b"\x1aE\xdf\xa3\x00\x00\x00" + b"\x02" * 64,
}


def make_zip(members: dict[str, bytes | str], **kw) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED, **kw) as z:
        for name, data in members.items():
            z.writestr(name, data)
    return buf.getvalue()


def make_tar(members: dict[str, bytes | str], mode: str = "w:gz") -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode=mode) as t:
        for name, data in members.items():
            raw = data.encode() if isinstance(data, str) else data
            info = tarfile.TarInfo(name)
            info.size = len(raw)
            t.addfile(info, io.BytesIO(raw))
    return buf.getvalue()


def put(root: Path, name: str, data: bytes) -> str:
    p = root / name
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data)
    return name


def publish(origin, path: str, **args) -> dict:
    return artifact_store.publish(origin, {"path": path, "title": "t", "why": "w", **args})


def nothing_stored() -> bool:
    return artifact_store.list_artifacts()["total"] == 0


# ---- what publishes ---------------------------------------------------------------------------


def test_a_brand_pack_zip_publishes_and_downloads_as_an_attachment(client, auth_cfg, origin, proj):
    data = make_zip(BRAND_PACK)
    a = publish(origin, put(proj, "acme-brand.zip", data))
    entry, manifest = artifact_store.revision_manifest(a["id"])
    assert entry == "acme-brand.zip"
    assert manifest["acme-brand.zip"]["type"] == "application/zip"
    _login(client, auth_cfg)
    loc = client.get(f"/artifacts/{a['id']}/", follow_redirects=False).headers["location"]
    bare = TestClient(client.app, base_url="https://your-domain.example")
    for dest in (None, "document", "iframe"):
        r = bare.get(loc, headers={"Sec-Fetch-Dest": dest} if dest else {})
        assert r.status_code == 200 and r.content == data
        assert r.headers["content-type"] == "application/zip"
        assert r.headers["content-disposition"].startswith('attachment; filename="acme-brand.zip"')
        assert r.headers["x-content-type-options"] == "nosniff"
        csp = r.headers["content-security-policy"]
        assert csp.startswith("sandbox ") and "allow-same-origin" not in csp
    # No member is ever served or listed: only the archive's own name is in the manifest.
    assert bare.get(loc + "brand.toml").status_code == 404
    assert bare.get(loc + "acme-brand.zip/brand.toml").status_code == 404


def test_a_zip_inside_a_site_publishes_and_downloads(client, auth_cfg, origin, proj):
    put(proj, "press/index.html", b'<a href="acme-brand.zip">brand pack</a>')
    put(proj, "press/acme-brand.zip", make_zip(BRAND_PACK))
    a = publish(origin, "press", kind="site")
    _login(client, auth_cfg)
    loc = client.get(f"/artifacts/{a['id']}/", follow_redirects=False).headers["location"]
    r = TestClient(client.app, base_url="https://your-domain.example").get(loc + "acme-brand.zip")
    assert r.headers["content-type"] == "application/zip"
    assert r.headers["content-disposition"].startswith("attachment;")


@pytest.mark.parametrize("mode,name", [("w:gz", "kit.tgz"), ("w:gz", "kit.tar.gz"),
                                       ("w:bz2", "kit.tar.bz2"), ("w:xz", "kit.tar.xz"),
                                       ("w", "kit.tar")])  # fmt: skip
def test_a_brand_pack_tar_publishes(origin, proj, mode, name):
    # `tar czf kit.tgz .` names every member `./…`: the dot part is no hidden folder.
    pack = {"./" + k: v for k, v in BRAND_PACK.items()}
    a = publish(origin, put(proj, name, make_tar(pack, mode)))
    assert a["kind"] == "file"


@pytest.mark.parametrize(
    "name,data,served",
    [
        ("pack.rar", b"Rar!\x1a\x07\x01\x00" + PEM.encode(), "application/vnd.rar"),
        ("pack.7z", b"7z\xbc\xaf\x27\x1c\x00\x04" + PEM.encode(), "application/x-7z-compressed"),
        ("pack.zst", b"\x28\xb5\x2f\xfd\x00" + PEM.encode(), "application/zstd"),
        ("notes.gz", gzip.compress(PEM.encode(), mtime=0), "application/gzip"),
    ],
    ids=["rar", "7z", "zst", "gz"],  # stable ids: xdist workers must collect the same names
)
def test_the_uninspected_archives_publish_as_opaque_files(
    client,
    auth_cfg,
    origin,
    proj,
    name,
    data,
    served,
):
    """The operator's decision (#2956): no stdlib reader, no new dependency, so only the size cap.
    A key inside is NOT seen: that is the documented limit, not a bug."""
    a = publish(origin, put(proj, name, data))
    _login(client, auth_cfg)
    loc = client.get(f"/artifacts/{a['id']}/", follow_redirects=False).headers["location"]
    r = TestClient(client.app, base_url="https://your-domain.example").get(loc)
    assert r.headers["content-type"] == served
    assert r.headers["content-disposition"].startswith("attachment;")


def test_the_relaxed_member_rules_publish(origin, proj):
    """Nothing is extracted on the server, so a nested archive, a link member, a repeated name and
    many members are allowed (the operator: "Don't be that restrictive!")."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("inner.zip", make_zip({".env": "X=1"}))  # nested: not looked into
        link = zipfile.ZipInfo("latest")
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        z.writestr(link, "kit/logo.svg")
        z.writestr("a.txt", "one")
        with pytest.warns(UserWarning):
            z.writestr("a.txt", "two")
        for i in range(1200):
            z.writestr(f"many/{i}.txt", "x")
    publish(origin, put(proj, "odd.zip", buf.getvalue()))


def test_a_jar_and_a_war_are_judged_as_zips(origin, proj):
    publish(origin, put(proj, "app.jar", make_zip({"META-INF/MANIFEST.MF": "Main-Class: A\n"})))
    e = refused(origin, path=put(proj, "app.war", make_zip({"WEB-INF/.env": "X=1"})))
    assert (e.code, e.path) == ("hidden", "app.war:WEB-INF/.env")


# ---- what refuses the whole archive -------------------------------------------------------------


@pytest.mark.parametrize(
    "member,code",
    [
        (".env", "hidden"),
        ("kit/.env", "hidden"),
        (".ssh/config", "hidden"),
        (".git-credentials", "hidden"),
        ("kit\\.env", "hidden"),  # a Windows-made name
        ("keys/server.pem", "credential"),
        ("id_ed25519", "credential"),
        ("deploy/credentials", "credential"),
        ("store.keystore", "credential"),
    ],
)
def test_a_hidden_or_key_file_member_refuses_the_zip(origin, proj, member, code):
    e = refused(origin, path=put(proj, "pack.zip", make_zip({**BRAND_PACK, member: "x"})))
    assert (e.code, e.path) == (code, f"pack.zip:{member}")
    assert nothing_stored()


def test_a_hidden_folder_entry_refuses_the_zip(origin, proj):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr(zipfile.ZipInfo(".aws/"), "")
    e = refused(origin, path=put(proj, "pack.zip", buf.getvalue()))
    assert (e.code, e.path) == ("hidden", "pack.zip:.aws/")


@pytest.mark.parametrize(
    "body",
    [
        PEM,
        "STRIPE_KEY=Zq8sK2vL9xP4mN7tR1wY6bH3\n",
        "Authorization: Bearer Zq8sK2vL9xP4mN7tR1wY6bH3aa",
    ],
    ids=["pem", "named-key", "bearer"],
)
def test_a_credential_in_a_text_member_refuses_the_whole_zip(origin, proj, body):
    e = refused(origin, path=put(proj, "pack.zip", make_zip({**BRAND_PACK, "kit/notes.md": body})))
    assert (e.code, e.path) == ("credential", "pack.zip:kit/notes.md")
    assert nothing_stored()


def test_a_credential_in_a_member_with_a_binary_name_is_still_judged(origin, proj):
    """Text is decided on the bytes, as for plain files: a `.png` member that is a PEM is text."""
    e = refused(origin, path=put(proj, "pack.zip", make_zip({"og.png": PEM})))
    assert e.code == "credential"


def test_a_text_member_over_the_text_cap_refuses_the_zip(origin, proj, monkeypatch):
    monkeypatch.setattr(artifact_store, "TEXT_CHECK_MAX", 1000)
    e = refused(origin, path=put(proj, "pack.zip", make_zip({"big.txt": "a" * 1001})))
    assert (e.code, e.path) == ("text_too_large", "pack.zip:big.txt")
    publish(origin, put(proj, "ok.zip", make_zip({"big.txt": "a" * 1000})))


@pytest.mark.parametrize(
    "data",
    [
        b"PK\x03\x04 this is not a zip at all",
        b"",
        make_zip(BRAND_PACK)[:-30],  # the central directory cut off
    ],
    # Stable ids: a zip's bytes carry the time it was written, and xdist workers must collect
    # the same test names.
    ids=["not-a-zip", "empty", "cut-directory"],
)
def test_a_zip_the_stdlib_cannot_open_is_refused(origin, proj, data):
    e = refused(origin, path=put(proj, "pack.zip", data))
    assert (e.code, e.path) == ("archive_unreadable", "pack.zip")
    assert nothing_stored()


def test_a_zip_whose_local_header_disagrees_with_its_directory_is_refused(origin, proj):
    data = bytearray(make_zip({"aaaa.txt": "hello"}))
    at = data.index(b"aaaa.txt")  # the local header's name comes first
    data[at : at + 8] = b"bbbb.txt"
    e = refused(origin, path=put(proj, "pack.zip", bytes(data)))
    assert e.code == "archive_unreadable"


def test_judging_a_zip_reads_at_most_the_judge_cap(origin, proj, monkeypatch):
    monkeypatch.setattr(artifact_store, "ARCHIVE_JUDGE_MAX", 4096)
    members = {f"{i}.txt": "x" * 2000 for i in range(3)}
    e = refused(origin, path=put(proj, "pack.zip", make_zip(members)))
    assert (e.code, e.path) == ("archive_too_large", "pack.zip")


@pytest.mark.parametrize(
    "member,body,code",
    [
        ("./kit/.env", "X=1", "hidden"),
        ("home/.ssh/id_rsa", "x", "hidden"),
        ("keys/id_rsa", "x", "credential"),
        ("notes.txt", PEM, "credential"),
    ],
)
def test_a_tar_is_judged_member_by_member(origin, proj, member, body, code):
    e = refused(origin, path=put(proj, "pack.tgz", make_tar({"brand.toml": "x", member: body})))
    assert (e.code, e.path) == (code, f"pack.tgz:{member}")


def test_a_tar_the_stdlib_cannot_read_and_one_past_the_judge_cap_are_refused(
    origin,
    proj,
    monkeypatch,
):
    e = refused(origin, path=put(proj, "pack.tar.gz", gzip.compress(b"not a tar " * 100)))
    assert e.code == "archive_unreadable"
    e = refused(origin, path=put(proj, "pack.tar", b"\x00\x01 nothing"))
    assert e.code == "archive_unreadable"
    monkeypatch.setattr(artifact_store, "ARCHIVE_JUDGE_MAX", 64 * 1024)
    # Moving past a member decompresses all of it, so its whole size counts before any read.
    e = refused(origin, path=put(proj, "big.tgz", make_tar({"zeros.bin": b"\x00" * 200_000})))
    assert (e.code, e.path) == ("archive_too_large", "big.tgz")


def test_an_archive_is_judged_by_name_whatever_other_name_carries_the_same_bytes(origin, proj):
    """A site stages identical bytes once: `a.bin` (sorted first) is not an archive, but `a.zip`
    names the same content and is judged as one."""
    bad = make_zip({".env": "X=1"})
    put(proj, "site/index.html", b"hi")
    put(proj, "site/a.bin", bad)
    put(proj, "site/a.zip", bad)
    e = refused(origin, path="site", kind="site")
    assert (e.code, e.path) == ("hidden", "a.zip:.env")
    assert nothing_stored()


def test_the_inspected_alias_wins_in_either_order_of_names(origin, proj):
    """`b.bin` sorts AFTER `a.zip` here (the other order from the test above)."""
    bad = make_zip({"keys/server.pem": "x"})
    put(proj, "site/index.html", b"hi")
    put(proj, "site/a.zip", bad)
    put(proj, "site/b.bin", bad)
    e = refused(origin, path="site", kind="site")
    assert (e.code, e.path) == ("credential", "a.zip:keys/server.pem")
    assert nothing_stored()


def polyglot(hidden_in_zip: str = ".env") -> bytes:
    """A clean tar with a zip appended: ``tarfile`` stops at the tar's end blocks and never sees
    the zip, ``zipfile`` finds the zip's end record and never sees the tar."""
    return make_tar({"brand.toml": "x"}, "w") + make_zip({hidden_in_zip: "X=1"})


def test_a_tar_zip_polyglot_is_clean_as_a_tar_and_refused_as_a_zip(origin, proj):
    publish(origin, put(proj, "pack.tar", polyglot()))
    e = refused(origin, path=put(proj, "pack.zip", polyglot()))
    assert (e.code, e.path) == ("hidden", "pack.zip:.env")


@pytest.mark.parametrize(
    "tar_name,zip_name", [("a.tar", "b.zip"), ("b.tar", "a.zip")], ids=["tar-first", "zip-first"]
)
def test_the_same_bytes_named_tar_and_zip_are_judged_by_both_readers(
    origin, proj, tar_name, zip_name
):
    """Hermes on #2958: keyed by digest alone, only the first sorted name's reader ran, and the
    zip view's `.env` went out under `b.zip`."""
    put(proj, "site/index.html", b"hi")
    put(proj, f"site/{tar_name}", polyglot())
    put(proj, f"site/{zip_name}", polyglot())
    e = refused(origin, path="site", kind="site")
    assert (e.code, e.path) == ("hidden", f"{zip_name}:.env")
    assert nothing_stored()


@pytest.mark.parametrize(
    "mode,name",
    [("w", "pack.tar"), ("w:bz2", "pack.tar.bz2"), ("w:xz", "pack.tar.xz"), ("w:bz2", "pack.tgz")],
    ids=["plain", "bz2", "xz", "bz2-named-tgz"],
)
def test_a_tar_is_judged_whatever_compresses_it(origin, proj, mode, name):
    """The tar is decompressed by the judge itself (told apart by its magic, as ``r|*`` does)."""
    e = refused(origin, path=put(proj, name, make_tar({"notes.txt": PEM}, mode)))
    assert (e.code, e.path) == ("credential", f"{name}:notes.txt")


def test_a_refused_revision_leaves_the_artifact_as_it_was(origin, proj):
    a = publish(origin, put(proj, "pack.zip", make_zip(BRAND_PACK)))
    put(proj, "pack.zip", make_zip({**BRAND_PACK, ".env": "X=1"}))
    assert refused(origin, path="pack.zip", artifact_id=a["id"]).code == "hidden"
    assert artifact_store.get(a["id"])["revision"] == 1


def test_an_encrypted_member_is_opaque_but_its_name_is_still_judged(origin, proj):
    """The stdlib cannot write an encrypted zip: the flag bit is set by hand (the bytes stay
    readable, which proves the judge skipped the content because of the flag, not because it
    failed to read it)."""

    def encrypted(name: str, body: str) -> bytes:
        data = bytearray(make_zip({name: body}))
        for sig, at in ((b"PK\x03\x04", 6), (b"PK\x01\x02", 8)):
            i = data.index(sig) + at
            data[i] |= 0x1
        return bytes(data)

    publish(origin, put(proj, "a.zip", encrypted("notes.txt", PEM)))
    e = refused(origin, path=put(proj, "b.zip", encrypted(".env", "x")))
    assert (e.code, e.path) == ("hidden", "b.zip:.env")


def test_a_directory_of_many_empty_members_is_refused_before_it_is_parsed(
    origin, proj, monkeypatch
):
    monkeypatch.setattr(
        artifact_store, "ARCHIVE_JUDGE_MAX", 100 * artifact_store.ARCHIVE_MEMBER_COST
    )
    parsed = []
    real = zipfile.ZipFile.__init__
    monkeypatch.setattr(
        zipfile.ZipFile, "__init__", lambda self, *a, **k: parsed.append(1) or real(self, *a, **k)
    )
    data = make_zip({f"{i}": "" for i in range(101)})
    e = refused(origin, path=put(proj, "many.zip", data))
    assert (e.code, e.path) == ("archive_too_large", "many.zip")
    # Only the test's own writer opened a ZipFile: the judge refused from the end record.
    assert len(parsed) == 1
    publish(origin, put(proj, "fewer.zip", make_zip({f"{i}": "" for i in range(99)})))


def judge_opened_zipfile(monkeypatch) -> list:
    """Records every ``ZipFile`` the judge constructs (the test's own writers run before)."""
    opened: list = []
    real = zipfile.ZipFile.__init__
    monkeypatch.setattr(
        zipfile.ZipFile, "__init__", lambda self, *a, **k: opened.append(1) or real(self, *a, **k)
    )
    return opened


def test_a_directory_whose_end_record_understates_it_is_refused_before_it_is_parsed(
    origin, proj, monkeypatch
):
    """Hermes on #2958: `zipfile` parses entries until it has read the directory's size, whatever
    count the end record claims. Here it claims 1 of 101; the judge counts the directory's own
    headers and refuses without constructing a `ZipFile`."""
    data = bytearray(make_zip({f"{i}": "" for i in range(101)}))
    at = data.rindex(b"PK\x05\x06")
    data[at + 8 : at + 12] = (1).to_bytes(2, "little") * 2  # entries on this disk, and in all
    assert len(zipfile.ZipFile(io.BytesIO(bytes(data))).infolist()) == 101
    monkeypatch.setattr(artifact_store, "ARCHIVE_JUDGE_MAX", 2 * artifact_store.ARCHIVE_MEMBER_COST)
    opened = judge_opened_zipfile(monkeypatch)
    e = refused(origin, path=put(proj, "few.zip", bytes(data)))
    assert (e.code, e.path) == ("archive_too_large", "few.zip")
    assert opened == []


def huge_tar_metadata(kind: str, mode: str) -> bytes:
    buf = io.BytesIO()
    if kind == "pax":  # a 2 MiB PAX record, compressing to a few KiB
        t = tarfile.open(fileobj=buf, mode=mode, format=tarfile.PAX_FORMAT)
        info = tarfile.TarInfo("brand.toml")
        info.pax_headers = {"comment": "x" * (2 * 1024 * 1024)}
    else:  # a 2 MiB GNU long name
        t = tarfile.open(fileobj=buf, mode=mode, format=tarfile.GNU_FORMAT)
        info = tarfile.TarInfo("d/" * (1024 * 1024) + "brand.toml")
    with t:
        info.size = 1
        t.addfile(info, io.BytesIO(b"x"))
    return buf.getvalue()


@pytest.mark.parametrize(
    "kind,mode,name",
    [("pax", "w:gz", "a.tgz"), ("gnu", "w:gz", "a.tgz"), ("pax", "w:xz", "a.tar.xz"),
     ("gnu", "w:bz2", "a.tar.bz2")],
    ids=["pax-gz", "gnu-gz", "pax-xz", "gnu-bz2"],
)  # fmt: skip
def test_tar_metadata_is_decompressed_inside_the_budget(
    origin, proj, monkeypatch, kind, mode, name
):
    """Hermes on #2958: `tarfile` reads a PAX or GNU long-name record whole before it yields the
    member, so charging per member let a few KiB decompress to megabytes. Every decompressed byte
    now counts as it is read."""
    data = huge_tar_metadata(kind, mode)
    assert len(data) < 16 * 1024
    monkeypatch.setattr(artifact_store, "ARCHIVE_JUDGE_MAX", 64 * 1024)
    e = refused(origin, path=put(proj, name, data))
    assert (e.code, e.path) == ("archive_too_large", name)


def test_a_tar_member_too_large_for_the_budget_is_refused_before_its_bytes_are_read(
    origin, proj, monkeypatch
):
    """Its header states its size: nothing of it is decompressed once that cannot fit."""
    monkeypatch.setattr(artifact_store, "ARCHIVE_JUDGE_MAX", 64 * 1024)
    read: list[int] = []
    real = artifact_store._Metered.read
    monkeypatch.setattr(
        artifact_store._Metered, "read", lambda self, n=-1: read.append(1) or real(self, n)
    )
    data = make_tar({"zeros.bin": b"\x00" * 10_000_000})
    e = refused(origin, path=put(proj, "big.tgz", data))
    assert (e.code, e.path) == ("archive_too_large", "big.tgz")
    assert len(read) <= 2  # the first record (10 KiB): the header, then the refusal


def test_the_tar_meter_never_asks_for_more_than_the_budget_left():
    budget = artifact_store._Budget()
    budget.left = 10
    reads: list[int] = []

    class Source:
        def read(self, n):
            reads.append(n)
            return b"x" * n

    meter = artifact_store._Metered(Source(), budget)
    assert meter.read(4) == b"xxxx"
    with pytest.raises(artifact_store.ArtifactRefused):
        meter.read(-1)
    assert reads == [4, 7]


def test_one_budget_covers_every_archive_of_a_publish(origin, proj, monkeypatch):
    cost = artifact_store.ARCHIVE_MEMBER_COST
    monkeypatch.setattr(artifact_store, "ARCHIVE_JUDGE_MAX", 30 * cost)
    put(proj, "site/index.html", b"hi")
    for n in range(4):  # 4 x 10 members: each fits alone, together they do not
        put(proj, f"site/{n}.zip", make_zip({f"{n}-{i}": "" for i in range(10)}))
    e = refused(origin, path="site", kind="site")
    assert (e.code, e.path) == ("archive_too_large", "3.zip")


def test_a_public_link_serves_an_archive_as_an_attachment(client, auth_cfg, origin, proj):
    data = make_zip(BRAND_PACK)
    a = publish(origin, put(proj, "acme-brand.zip", data))
    _login(client, auth_cfg)
    shared = client.post(
        f"/api/artifacts/{a['id']}/share", headers=_csrf_headers(client, auth_cfg)
    ).json()
    path = shared["public_url"].split("your-domain.example", 1)[1]
    visitor = TestClient(client.app, base_url="https://your-domain.example")
    r = visitor.get(path + "~/")
    assert r.status_code == 200 and r.content == data
    assert r.headers["content-type"] == "application/zip"
    assert r.headers["content-disposition"].startswith("attachment;")
    assert r.headers["x-content-type-options"] == "nosniff"
    assert "allow-same-origin" not in r.headers["content-security-policy"]


def test_the_other_suffixes_are_no_longer_refused_by_name():
    for name in ("x.zip", "x.tar", "x.tgz", "x.gz", "x.bz2", "x.xz", "x.zst", "x.7z", "x.rar",
                 "x.jar", "x.war"):  # fmt: skip
        artifact_store._judge_name(name)  # raises nothing
    with pytest.raises(artifact_store.ArtifactRefused):
        artifact_store._judge_name(".hidden.zip")
    with pytest.raises(artifact_store.ArtifactRefused):
        artifact_store._judge_name("id_rsa.tar")


# ---- a copy from a peer is judged again on arrival ----------------------------------------------


def _staged(data: bytes) -> tuple[str, Path]:
    fd, tmp = artifact_store.stage_file()
    with open(fd, "wb", closefd=True) as f:
        f.write(data)
    return hashlib.sha256(data).hexdigest(), tmp


@pytest.mark.parametrize(
    "members,code",
    [({".env": "X=1"}, "hidden"), ({"notes.txt": PEM}, "credential"), (None, "archive_unreadable")],
)
def test_import_copy_refuses_a_bad_zip_and_stores_nothing(members, code):
    data = make_zip(members) if members else b"PK\x03\x04 broken"
    sha, tmp = _staged(data)
    manifest, entry = artifact_store.import_manifest(
        "file", [{"path": "pack.zip", "sha256": sha, "size": len(data)}]
    )
    with pytest.raises(artifact_store.ArtifactRefused) as e:
        artifact_store.import_copy(
            title="t",
            why="",
            kind="file",
            manifest=manifest,
            entry=entry,
            staged={sha: tmp},
            provenance={"kind": "peer", "peer_id": "peer:" + "p" * 20},
            key="k" * 24,
        )
    assert e.value.code == code
    assert nothing_stored()


def test_import_copy_stores_a_brand_pack_zip():
    data = make_zip(BRAND_PACK)
    sha, tmp = _staged(data)
    manifest, entry = artifact_store.import_manifest(
        "file", [{"path": "acme-brand.zip", "sha256": sha, "size": len(data)}]
    )
    made = artifact_store.import_copy(
        title="t",
        why="",
        kind="file",
        manifest=manifest,
        entry=entry,
        staged={sha: tmp},
        provenance={"kind": "peer", "peer_id": "peer:" + "p" * 20},
        key="k" * 24,
    )
    served = artifact_store.resolve(made["id"], "")
    assert served.type == "application/zip" and served.blob.read_bytes() == data
