"""Whose signatures a signed feed verifies, and where its trust state lives (#2551 W6).

The gallery, the plugin feed and freshness statements each verify against one signer file and
keep monotonic evidence (accepted cut, floors, statements). A brand can point them at its own
publisher, with its own signer files (``brand.trust``). Two rules follow:

- **The signer file.** In the stock edition a feature verifies against the file that ships in this
  package, exactly as before. Where a brand supplies the trust root, against the brand's bytes
  (``brand.trust_path``). Anywhere else (a renamed instance that supplies none) against a file
  that lists no key, so every signature of that kind is refused: a BattleLab key is never
  consulted by a renamed instance, and no check is dropped.
- **The state scope.** The stock edition keeps its state where it always has (scope ``""``).
  Every other publisher gets a scope derived from everything its evidence depends on: the
  feature's endpoint and the fingerprint of every trust file that verifies it. Switching packs,
  pointing at another service or rotating any one key gives a new scope, so old evidence is never
  read under another publisher, and the new one starts from its own first fetch. An unchanged
  brand gives the same scope after a reload or restart, so its floors never silently reset.
"""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
from pathlib import Path

from . import brand

#: What each feature's evidence depends on: its own endpoint, the endpoints it reads statements
#: from, and every trust file that verifies any of it.
_SCOPE_PARTS: dict[str, tuple[tuple[str, ...], tuple[str, ...]]] = {
    "gallery": (("gallery", "freshness"), ("feed-signers", "freshness-signers")),
    "plugin_feed": (
        ("plugin_feed", "freshness"),
        ("feed-signers", "catalog-signers", "freshness-signers"),
    ),
}


def stock(b: brand.Brand | None = None) -> bool:
    """Whether this instance verifies with the signer files that ship in the package."""
    return (b or brand.current()).battlelab_services


def signers(name: str, bundled: Path, b: brand.Brand | None = None) -> Path:
    """The allowed-signers file to verify ``name`` (a ``brand.TRUST_FILES`` member) against."""
    b = b or brand.current()
    if name in b.trust:
        return brand.trust_path(name, b)
    if stock(b):
        return bundled
    return no_signers()


def no_signers() -> Path:
    """A private, empty allowed-signers file: ssh-keygen refuses every signature against it."""
    target = brand.state_dir() / "trust.d" / "no-signers"
    try:
        if target.is_file() and not target.is_symlink() and target.stat().st_size == 0:
            return target
    except OSError:
        pass
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=target.parent, prefix=".no-signers.")
    try:
        os.close(fd)
        os.chmod(tmp, 0o600)
        os.replace(tmp, target)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise
    return target


def scope(feature: str, b: brand.Brand | None = None) -> str:
    """``""`` for the stock publisher, else ``p`` + 16 hex digits naming this publisher."""
    endpoints, trust = _SCOPE_PARTS[feature]
    b = b or brand.current()
    if stock(b) and not b.endpoints.get(feature) and not b.trust:
        return ""
    parts = {
        "feature": feature,
        "endpoints": {k: b.endpoints.get(k, "") for k in endpoints},
        "trust": {k: (b.trust[k].fingerprint if k in b.trust else "") for k in trust},
    }
    digest = hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()
    return "p" + digest[:16]
