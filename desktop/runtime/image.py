"""Build the offline Debian desktop development image without root, Docker or a host install."""

import hashlib
import io
import os
import re
import subprocess
import tarfile
from pathlib import Path

BUILD = Path("build")
BASE = BUILD / "debian.wsl"
# Microsoft WSL distributions/DistributionInfo.json, Debian WSL AMD64 v1.26.0.0.
SHA = "5ec7dc68216e75d1d4d4761474e99d8461a98d316537110314b137122a879e0f"
APP = "opt/battlelab"
PYTHON = BUILD / "runtime/cpython-3.11.15-linux-x86_64-gnu"
SYSCONFIG = "lib/python3.11/_sysconfigdata__linux_x86_64-linux-gnu.py"
WSL = b"""[boot]
systemd=true
[user]
default=battlelab
[automount]
enabled=false
mountFsTab=false
[interop]
enabled=false
appendWindowsPath=false
"""
# HQ's manual, where `docs_index` looks for it: the pages, and the files they transclude
# (`docs_index.INCLUDES`, pinned together by a test).
MANUAL = (
    "docs/site",
    "CONTRIBUTING.md",
    "INSTALL.md",
    "SECURITY.md",
    "docs/home-free-handshake.md",
    "docs/infrastructure.md",
    "docs/reference.md",
    "docs/session-handling.md",
)
ACCOUNT = {
    "etc/passwd": b"battlelab:x:1000:1000:BattleLab:/home/battlelab:/bin/bash\n",
    "etc/shadow": b"battlelab:!:::::::\n",
    "etc/group": b"battlelab:x:1000:\n",
    "etc/gshadow": b"battlelab:!::\n",
}


def version():
    """The version the runtime reports (agent_sessions.version reads it from this metadata).

    ``BL_RELEASE`` is set by desktop/build.sh, and only for a clean checkout of a verified release
    tag: the image then IS that release and says so. Every other build is the development
    placeholder plus its commit, which no release check ever reads as a release. Both are a
    function of the checkout alone, so the image stays reproducible."""
    release = os.environ.get("BL_RELEASE", "")
    if release:
        if not re.fullmatch(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)", release):
            raise ValueError("BL_RELEASE is not a release version")
        return release

    def git(*args):
        return subprocess.check_output(["/usr/bin/git", "-C", "../..", *args], text=True)  # noqa: S603

    dirty = ".dirty" if git("status", "--porcelain", "--untracked-files=no").strip() else ""
    return f"0.0.0+{git('rev-parse', '--short=12', 'HEAD').strip()}{dirty}"


def metadata(ver):
    """The one metadata file that gives the packed source tree its version."""
    about = f"Metadata-Version: 2.1\nName: agent-sessions\nVersion: {ver}\n"
    return f"agent_sessions-{ver}.dist-info/METADATA", about.encode()


def clean(entry):
    if entry.name in {f"{APP}/deps/bin", f"{APP}/python/{SYSCONFIG}", f"{APP}/deps/.lock"}:
        return None
    if "__pycache__" in entry.name.split("/") or entry.name.endswith(".pyc"):
        return None
    if entry.issym() and entry.linkname.startswith("/"):
        raise ValueError(f"absolute build link: {entry.name}")
    entry.uid = entry.gid = entry.mtime = 0
    entry.uname = entry.gname = ""
    entry.mode &= 0o755
    entry.pax_headers = {}
    return entry


def sources():
    """The tracked files the image carries from the checkout, at the same relative paths."""
    listed = subprocess.check_output(  # noqa: S603
        ["/usr/bin/git", "-C", "../..", "ls-files", "--cached", "src/agent_sessions", *MANUAL],
        text=True,
    )
    return listed.splitlines()


def build():
    with BASE.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != SHA:
            raise ValueError("wrong Debian WSL base")
    with tarfile.open(BASE) as base, tarfile.open(BUILD / "rootfs.tar", "w") as out:
        for entry in base:
            name = entry.name.removeprefix("./")
            if name in {"etc/wsl-distribution.conf", "usr/bin/sudo", "usr/bin/sudoedit"}:
                continue
            entry.mode &= ~0o6000
            src = base.extractfile(entry) if entry.isfile() else None
            if name in ACCOUNT or name == "etc/wsl.conf":
                data = WSL if name == "etc/wsl.conf" else src.read() + ACCOUNT[name]
                src = io.BytesIO(data)
                entry.size = len(data)
            out.addfile(entry, src)
        home = tarfile.TarInfo("home/battlelab")
        home.type = tarfile.DIRTYPE
        home.uid = home.gid = 1000
        home.mode = 0o700
        out.addfile(home)
        out.addfile(tarfile.TarInfo("var/lib/systemd/linger/battlelab"))
        unit = "battlelab-provision.service"
        out.add(unit, f"etc/systemd/system/{unit}", filter=clean)
        enabled = tarfile.TarInfo(f"etc/systemd/system/multi-user.target.wants/{unit}")
        enabled.type = tarfile.SYMTYPE
        enabled.linkname = f"../{unit}"
        out.addfile(enabled)
        for row in Path("packages.sha256").read_text().splitlines():
            sha, url = row.split()
            deb = BUILD / "packages" / Path(url).name
            with deb.open("rb") as source:
                if hashlib.file_digest(source, "sha256").hexdigest() != sha:
                    raise ValueError(f"Bad package digest for {deb.name}")
            out.add(deb, f"{APP}/packages/{deb.name}", filter=clean)
        for name in ("desktop", "control.py", "provision", "check-runtime"):
            out.add(name, f"{APP}/{name}", filter=clean)
        out.add("../../install.sh", f"{APP}/install.sh", filter=clean)
        out.add("agent-sessions", f"{APP}/python/bin/agent-sessions", filter=clean)
        link = tarfile.TarInfo(f"{APP}/venv")
        link.type = tarfile.SYMTYPE
        link.linkname = "python"
        out.addfile(link)
        pth = tarfile.TarInfo(f"{APP}/python/lib/python3.11/site-packages/battlelab.pth")
        paths = b"/opt/battlelab/deps\n/opt/battlelab/src\n"
        pth.size = len(paths)
        out.addfile(pth, io.BytesIO(paths))
        out.add("../../LICENSE", f"{APP}/LICENSE", filter=clean)
        # Beside the package, where importlib.metadata finds it. The image has no checkout and no
        # installed distribution, so without it every build would report a bare 0.0.0.
        name, about = metadata(version())
        meta = tarfile.TarInfo(f"{APP}/src/{name}")
        meta.size = len(about)
        meta.mode = 0o644
        out.addfile(meta, io.BytesIO(about))
        # The release manifest the updater checks known tags against, where a source tree has it.
        out.add(
            "../../scripts/release-manifest.json",
            f"{APP}/scripts/release-manifest.json",
            filter=clean,
        )
        out.add(PYTHON.resolve(), f"{APP}/python", filter=clean)
        # uv specializes sysconfig for the builder. Relocate that prefix for WSL.
        config = (
            (PYTHON / SYSCONFIG)
            .read_bytes()
            .replace(bytes(PYTHON.resolve()), f"/{APP}/python".encode())
        )
        cfg = tarfile.TarInfo(f"{APP}/python/{SYSCONFIG}")
        cfg.size = len(config)
        out.addfile(cfg, io.BytesIO(config))
        out.add((BUILD / "deps").resolve(), f"{APP}/deps", filter=clean)
        out.add("../../web/dist", f"{APP}/web", filter=clean)
        for name in sources():
            out.add(Path("../..") / name, f"{APP}/{name}", filter=clean)


if __name__ == "__main__":
    build()
