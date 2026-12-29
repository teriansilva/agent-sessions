"""The websites HQ may sign in to (#2909, epic #2494 P9). Invariant: `hq-browser.md`.

``<ask store>/website-logins.json`` (0600, atomic replace, one lock), written ONLY by the Commander
through `routes/hq_web.py` (an in-process request is refused, so HQ can't add one or change one).
Each has a name, the address of its sign-in page, an account, a password, and the other addresses
that belong to the website. There is none at first.

**The password** is an AES-GCM envelope under the template-secret key, bound to the website's id and
the ORIGIN of its sign-in page: with another origin it doesn't open, and changing the origin needs
the password again. It is in no response and no log, and it is one of
`template_secrets.redaction_values`, so it is taken out of whatever goes to a model. Only
`ask_web` reads it (:func:`password`), to have the browser fill it in on that origin.

A document that doesn't match exactly refuses everything here and is never overwritten; the
redaction set then can't be established either, and nothing is sent to a model (as for every other
secret store)."""

from __future__ import annotations

import json
import re
import uuid
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from . import ask_store, hq_browser, template_secrets
from .atomicjson import atomic_write_json, json_write_lock
from .error_text import said
from .hq_web_settings import WebSettingsError

SITES_MAX = 50
ALSO_MAX = 10
NAME_MAX, URL_MAX, ACCOUNT_MAX = 80, 500, 200
#: A shorter one could not be told from ordinary words, so it could not be taken out again.
PASSWORD_MIN, PASSWORD_MAX = template_secrets.SECRET_MIN, 512

_ID = re.compile(r"[0-9a-f]{32}")
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029]")
_HOST = re.compile(r"[a-z0-9_](?:[a-z0-9_.-]{0,251}[a-z0-9_])?")
_KEYS = {"id", "rev", "name", "url", "account", "also", "password"}


@dataclass(frozen=True)
class Site:
    """A saved website without its password. ``rev`` moves with every change to it."""

    id: str
    rev: int
    name: str
    url: str
    account: str
    also: tuple[str, ...] = ()

    @property
    def origin(self) -> str:
        """The one address its password goes to."""
        return origin(self.url)

    def has(self, url: str) -> bool:
        """Whether ``url`` is one of the website's own addresses."""
        try:
            return origin(url) in (self.origin, *self.also)
        except ValueError:
            return False


def path() -> Path:
    return ask_store.root() / "website-logins.json"


def origin(url: str) -> str:
    """``https://host`` of an https address on its normal port. ``ValueError`` for any other."""
    p = urlsplit(url)
    host = (p.hostname or "").rstrip(".")
    try:
        host = host.encode("idna").decode("ascii").lower() if not host.isascii() else host.lower()
    except UnicodeError:
        raise ValueError("host") from None
    if p.scheme != "https" or p.port not in (None, 443) or p.username or p.password:
        raise ValueError("address")
    if not _HOST.fullmatch(host):
        raise ValueError("host")
    return f"https://{host}"


def _unreadable() -> WebSettingsError:
    return WebSettingsError(
        503, said("the saved websites could not be read", "errorsSystem.hqWebsites.loginsUnread")
    )


def _bad(message: str, key: str, **values) -> WebSettingsError:
    return WebSettingsError(422, said(message, f"errorsSystem.hqWebsites.{key}", **values))


def _text(value: object, cap: int) -> bool:
    return isinstance(value, str) and 0 < len(value) <= cap and not _CONTROL.search(value)


def _whole(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 10**9


def _fits(row: object) -> bool:
    """Whether a stored website is exactly what :func:`save` writes."""
    if not isinstance(row, dict) or set(row) != _KEYS:
        return False
    try:
        return (
            isinstance(row["id"], str)
            and _ID.fullmatch(row["id"]) is not None
            and _whole(row["rev"])
            and _text(row["name"], NAME_MAX)
            and _text(row["url"], URL_MAX)
            and bool(origin(row["url"]))
            and _text(row["account"], ACCOUNT_MAX)
            and isinstance(row["also"], list)
            and len(row["also"]) <= ALSO_MAX
            and all(isinstance(a, str) and origin(a) == a for a in row["also"])
            and template_secrets.valid_envelope(row["password"])
        )
    except ValueError:
        return False


def _load() -> dict:
    try:
        raw = json.loads(path().read_bytes())
    except FileNotFoundError:
        return {"revision": 0, "sites": []}
    except (OSError, ValueError):
        raise _unreadable() from None
    if (
        not isinstance(raw, dict)
        or set(raw) != {"revision", "sites"}
        or not _whole(raw["revision"])
        or not isinstance(raw["sites"], list)
        or not all(map(_fits, raw["sites"]))
        or len({r["id"] for r in raw["sites"]}) != len(raw["sites"])
    ):
        raise _unreadable()
    return raw


def _site(row: dict) -> Site:
    return Site(row["id"], row["rev"], row["name"], row["url"], row["account"], tuple(row["also"]))


def _aad(sid: str, at: str) -> str:
    return f"website:{sid}:{at}:password"


# ---- reading -------------------------------------------------------------------------------------


def sites() -> list[Site]:
    """The saved websites, in the order they were added. Blocking."""
    return [_site(r) for r in _load()["sites"]]


def current(site: Site) -> bool:
    """Whether ``site`` is still saved exactly as it was. Blocking."""
    try:
        return site in sites()
    except WebSettingsError:
        return False


def password(site: Site) -> str | None:
    """The password of ``site`` as it is saved, or None: changed, removed, or it doesn't open (the
    key is gone). For the browser's own field only. Blocking."""
    row = next((r for r in _load()["sites"] if _site(r) == site), None)
    if row is None:
        return None
    return template_secrets.decrypt(_aad(site.id, site.origin), row["password"])


def signature() -> object:
    """Part of the redaction set's key (`template_secrets._stored_values`)."""
    try:
        st = path().stat()
    except FileNotFoundError:
        return "absent"
    return st.st_mtime_ns, st.st_size, st.st_ino


def secret_values_checked() -> list[str]:
    """Every saved password that opens, for the redaction set. Raises when the file or the key can't
    be read, so an unknown password never counts as none. Blocking."""
    opened = (
        template_secrets.decrypt_checked(_aad(r["id"], origin(r["url"])), r["password"])
        for r in _load()["sites"]
    )
    return [v for v in opened if v]


def view() -> dict:
    """What Settings shows: never a password, only whether it still opens. Blocking."""
    if not hq_browser.SIGN_IN_APPROVED:
        return {"approved": False}
    try:
        doc, unreadable = _load(), False
    except WebSettingsError:
        doc, unreadable = {"revision": 0, "sites": []}, True
    return {
        "approved": True,
        "revision": doc["revision"],
        "unreadable": unreadable,
        "sites": [
            {
                "id": s.id,
                "name": s.name,
                "url": s.url,
                "account": s.account,
                "also": list(s.also),
                "needs_password": template_secrets.decrypt(_aad(s.id, s.origin), r["password"])
                is None,
            }
            for r in doc["sites"]
            for s in [_site(r)]
        ],
    }


# ---- the Commander's writes ----------------------------------------------------------------------


def _checked(body: object) -> dict:
    """A website as the Commander sent it, tidied, or why not. ``password`` None: keep the one
    that is saved."""
    fields = {"revision", "name", "url", "account", "also", "password"}
    if (
        not isinstance(body, dict)
        or set(body) != fields
        or not _whole(body["revision"])
        or not isinstance(body["also"], list)
        or not all(isinstance(a, str) for a in body["also"])
    ):
        raise _bad(
            "send the revision you read, name, url, account, also and password", "loginBadBody"
        )
    out = {k: v.strip() if isinstance(v, str) else v for k, v in body.items() if k != "password"}
    if not _text(out["name"], NAME_MAX):
        raise _bad("give the website a name, at most 80 characters", "loginName", max=NAME_MAX)
    if isinstance(out["url"], str) and "://" not in out["url"]:
        out["url"] = f"https://{out['url']}"
    try:
        if not _text(out["url"], URL_MAX) or " " in out["url"]:
            raise ValueError
        at = origin(out["url"])
    except ValueError:
        raise _bad(
            "the address of the sign-in page must start with https:// and hold no login",
            "loginAddress",
        ) from None
    if not _text(out["account"], ACCOUNT_MAX):
        raise _bad("the account is missing or too long", "loginAccount")
    also = []
    for raw in out["also"]:
        text = raw.strip()
        try:
            also.append(origin(text if "://" in text else f"https://{text}"))
        except ValueError:
            raise _bad(
                f"{text[:80]} is not an https address", "loginAlso", address=text[:80]
            ) from None
    out["also"] = [a for a in dict.fromkeys(also) if a != at]
    if len(out["also"]) > ALSO_MAX:
        raise _bad(f"at most {ALSO_MAX} other addresses per website", "loginAlsoMany", max=ALSO_MAX)
    pw = out["password"] = body["password"]
    if pw is None:
        return out
    if not isinstance(pw, str) or _CONTROL.search(pw) or len(pw) > PASSWORD_MAX:
        raise _bad("that password can't be saved", "loginPassword")
    if len(pw.strip()) < PASSWORD_MIN:
        raise _bad(
            f"the password needs at least {PASSWORD_MIN} characters: a shorter one could not be "
            "recognised and taken out again if the website shows it",
            "loginPasswordShort",
            min=PASSWORD_MIN,
        )
    return out


def _not_offered() -> WebSettingsError:
    return WebSettingsError(
        409,
        said(
            "HQ can't sign in to websites in this version yet", "errorsSystem.hqWebsites.noLogins"
        ),
    )


def _write(revision: int, change) -> dict:
    """One change under the file's lock: ``change(rows)`` edits them and returns the passwords that
    leave. They stay in the redaction set for a day. Blocking."""
    ask_store.root().mkdir(parents=True, exist_ok=True, mode=0o700)
    # The order every secret store keeps: the registration fence, then the store's own lock.
    with template_secrets.registration_fence(), json_write_lock(path()):
        doc = _load()
        if doc["revision"] != revision:
            raise WebSettingsError(
                409,
                said(
                    "this was changed elsewhere; reload and choose again",
                    "errorsSystem.hqWebsites.changed",
                ),
            )
        template_secrets.retire([v for v in change(doc["sites"]) if v])
        atomic_write_json(
            path(), {"revision": doc["revision"] + 1, "sites": doc["sites"]}, mode=0o600
        )
    return view()


def _opened(row: dict) -> str | None:
    return template_secrets.decrypt(_aad(row["id"], origin(row["url"])), row["password"])


def _gone() -> WebSettingsError:
    return WebSettingsError(
        404, said("that website is no longer saved", "errorsSystem.hqWebsites.loginGone")
    )


def save(body: object, sid: str = "") -> dict:
    """Add a website, or change ``sid``. The password may stay (None) only while the origin it was
    saved for does. Blocking."""
    if not hq_browser.SIGN_IN_APPROVED:
        raise _not_offered()
    new = _checked(body)
    at = origin(new["url"])

    def change(rows: list[dict]) -> list[str | None]:
        old = next((r for r in rows if r["id"] == sid), None)
        if sid and old is None:
            raise _gone()
        if old is None and len(rows) >= SITES_MAX:
            raise _bad(f"at most {SITES_MAX} websites can be saved", "loginMany", max=SITES_MAX)
        if new["password"] is None and (old is None or origin(old["url"]) != at):
            raise _bad(
                "type the password: it is only ever sent to the address it was saved for",
                "loginPasswordNeeded",
            )
        row = {
            "id": sid or uuid.uuid4().hex,
            "rev": old["rev"] + 1 if old else 0,
            **{k: new[k] for k in ("name", "url", "account", "also")},
        }
        try:
            row["password"] = (
                old["password"]
                if new["password"] is None
                else template_secrets.encrypt(_aad(row["id"], at), new["password"])
            )
        except (template_secrets.SecretKeyUnavailable, OSError):
            raise WebSettingsError(
                503,
                said(
                    "the key for saved secrets can't be used, so nothing was saved",
                    "errorsSystem.hqWebsites.loginKey",
                ),
            ) from None
        leaving = [_opened(old)] if old is not None and new["password"] is not None else []
        if old is None:
            rows.append(row)
        else:
            rows[rows.index(old)] = row
        return leaving

    return _write(new["revision"], change)


def remove(revision: object, sid: str) -> dict:
    """Forget a website and its password. Blocking."""
    if not hq_browser.SIGN_IN_APPROVED:
        raise _not_offered()
    if not _whole(revision):
        raise _bad("send the revision you read", "loginBadBody")

    def change(rows: list[dict]) -> list[str | None]:
        old = next((r for r in rows if r["id"] == sid), None)
        if old is None:
            raise _gone()
        rows.remove(old)
        return [_opened(old)]

    return _write(revision, change)
