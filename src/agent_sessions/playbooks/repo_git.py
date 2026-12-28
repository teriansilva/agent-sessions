"""Playbooks and git (#1196): clone into a new folder, seed a new repository, bind content.

Nothing here invents git hardening; it reuses `gitwrite.py`'s (#806, #863 §5):

* the `GIT_ALLOW_PROTOCOL` allowlist (https and ssh; `file` and `git` are absent), so a remote
  that is a path on this machine is refused by git itself;
* `core.hooksPath` pointed at the verified empty hooks-void directory, and every repo-config key
  that names a program reset on the command line;
* the URL resolved ONCE, refused if it names this machine (`admit_destination`, which also
  refuses a credential in the URL and pins the resolved addresses), and that exact string handed
  to git;
* `--no-recurse-submodules`, so a `.gitmodules` URL (a local path, a loopback ssh URL) is never
  fetched by a clone;
* `redact()` on everything git prints (`gitwrite._run_argv` applies it);
* a FRESH, EMPTY destination under the configured project roots, and no system or global Git
  config during clone or checkout: a URL rewrite cannot bypass admission, and no operator-level
  filter driver exists for repository content to select. SSH config and its agent socket remain
  available independently, with the admitted SSH command and address pins unchanged.

**A clone never runs a smudge filter.** The repository's `.gitattributes` choose which configured
driver runs on which file, so a checkout with the operator's global drivers active lets REPOSITORY
CONTENT drive them: measured, a hostile `* filter=lfs` plus a pointer file and an `.lfsconfig`
URL made git-lfs POST to a loopback listener during checkout, past the admission pins, the
protocol allowlist and the redirect policy (and `required=true` then left a non-empty folder).
So the clone is `--no-checkout`, and the checkout reads NO system or global config
(`GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`): no operator-level driver exists for it,
and a fresh clone's own config defines none. As defence in depth, any driver that isolated config
still lists is voided on the command line (a truncated listing refuses), and
`GIT_LFS_SKIP_SMUDGE=1` is set. The worktree holds the committed bytes (an LFS file stays its
pointer).

**A clone never writes into the destination.** It clones and checks out into a private 0700
staging sibling, then `rename(2)`s that onto the destination, which lands only on an absent name
or an empty directory; anything written there meanwhile makes the clone refuse and stays put. A
failure removes the staging folder, never anything inside a folder this clone did not create.

What is NOT claimed: the url-specific `http.<url>.sslVerify` residual stays #842's (see
`docs/invariants/playbook-git.md`).

Every subprocess call is a literal argv list through `gitwrite._run_argv`; no shell, ever.
"""

from __future__ import annotations

import contextlib
import errno
import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from .. import (
    brand,
    error_text,
    git_askpass,
    gitpanel,
    gitwrite,
    secrets_broker,
    template_secrets,
    template_vars,
    variable_names,
)
from ..error_text import said, said_with
from ..files import FsError
from ..fsbrowse import home_root
from . import apply, destination, store
from . import deployment_state as state

#: A clone talks to a remote and writes a whole worktree: longer than one fetch, still bounded.
CLONE_TIMEOUT_S = 300.0
URL_MAX = 2048
USERNAME_MAX = 255
TOKEN_MAX = 4096
#: Clones that may run at once on this shared host. There is no queue: one more is refused at
#: once, so no credential-bearing request ever waits in memory (#2519).
MAX_CLONES = 2
_slots = threading.BoundedSemaphore(MAX_CLONES)
ASKPASS_NAME = "battlelab-git-askpass"
#: Longer than any clone can run (transfer + checkout): a credential file this old was orphaned.
CREDENTIAL_STALE_S = 3600.0
_NAME = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._-]{0,99}\Z")
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
SYMLINK = "120000"
REGULAR = "100644"


def only(body: object, allowed: set[str], required: set[str], what: str) -> dict:
    if not isinstance(body, dict):
        raise store.StoreError(
            said_with(
                f"{what} must be a JSON object", "errorsPlaybooks.request.jsonObject", "what", what
            )
        )
    unknown = sorted(set(body) - allowed)
    if unknown:
        raise store.StoreError(
            said_with(
                f"{what} does not take {', '.join(unknown)}",
                "errorsPlaybooks.request.doesNotTake",
                "what",
                what,
                list=", ".join(unknown),
            )
        )
    missing = sorted(required - set(body))
    if missing:
        raise store.StoreError(
            said_with(
                f"{what} needs {', '.join(missing)}",
                "errorsPlaybooks.request.needs",
                "what",
                what,
                list=", ".join(missing),
            )
        )
    return body


@contextlib.contextmanager
def git_errors():
    """`FsError` / `GitError` → the playbook routes' one refusal type, message redacted."""
    try:
        yield
    except store.StoreError:
        raise
    except (FsError, gitpanel.GitError) as e:
        status = getattr(e, "status", None) or 409
        refusal = store.StoreError(gitwrite.redact(str(e)), status=status)
        # git ran and exited non-zero: the text is what git and the REMOTE wrote, already capped.
        # A caller that handed git a credential must not pass such text on (`_redacted`).
        refusal.from_git_output = isinstance(e, gitwrite.GitExitError) or getattr(
            e, "from_git_output", False
        )
        raise refusal from None


def _base_argv(exe: str) -> list[str]:
    """`gitwrite._base_argv` without a repository: there is none yet for clone and init."""
    return [
        exe,
        "-c",
        f"core.hooksPath={gitwrite.hooks_void()}",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.sshCommand=ssh",
        "-c",
        "credential.helper=",
        "-c",
        "core.gitProxy=",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "gpg.program=false",
        "-c",
        "http.sslVerify=true",
    ]


def _run_unbound(
    args: list[str],
    cwd: str,
    *,
    timeout: float,
    admission: gitwrite.Admission | None = None,
    isolated_config: bool = False,
    require_complete: bool = False,
    extra_env: dict[str, str] | None = None,
) -> str:
    exe = gitpanel.git_bin()
    if not exe:
        raise store.StoreError(
            said("git is not installed on this host", "errorsFiles.gitPanel.notInstalled"),
            status=501,
        )
    env = gitwrite._write_env(home_root())
    # No repository yet: an empty GIT_DIR / GIT_WORK_TREE must not be read as one.
    env.pop("GIT_DIR", None)
    env.pop("GIT_WORK_TREE", None)
    # Belt for the voided smudge drivers (`_filter_voids`): git-lfs itself skips the download.
    env["GIT_LFS_SKIP_SMUDGE"] = "1"
    if isolated_config:
        # STRUCTURAL: no system or global (incl. XDG) Git config is read, so a clone cannot
        # rewrite its admitted URL and a checkout cannot select operator-level filter drivers.
        # Admission pins ride on `-c` and the environment. SSH still reads its own config and
        # uses SSH_AUTH_SOCK; neither depends on Git config.
        env["GIT_CONFIG_NOSYSTEM"] = "1"
        env["GIT_CONFIG_GLOBAL"] = os.devnull
    pins: list[str] = []
    if admission is not None:
        pins = list(admission.pins)
        if admission.ssh_command:
            env["GIT_SSH_COMMAND"] = admission.ssh_command
        if admission.allow_protocol:
            env["GIT_ALLOW_PROTOCOL"] = admission.allow_protocol
    if extra_env:
        env.update(extra_env)
    argv = [*_base_argv(exe), *pins, *args]
    try:
        out = gitwrite._run_argv(argv, env, cwd, timeout, require_complete=require_complete)
        return out.decode("utf-8", "replace")
    except gitpanel.GitError as e:
        refusal = gitwrite._refused_transport(e)
        if extra_env and git_askpass.ENV_FILE in extra_env:
            # This git child ran with a sign-in. Whatever its failure is turned into from here
            # on (the transport translation above quotes git's text; so may any later one), it
            # stays marked as carrying what git and the remote wrote. The mark is set HERE, at
            # the source, so no translation between here and `_redacted` can lose it.
            refusal.from_git_output = True
        raise refusal from None


def _check_url(raw: object) -> str:
    if not isinstance(raw, str) or not raw or len(raw) > URL_MAX:
        raise store.StoreError(
            said("url must be a git remote URL", "errorsPlaybooks.repoGit.urlGitRemoteUrl")
        )
    if raw.startswith("-") or any(ord(c) < 0x21 or ord(c) == 0x7F for c in raw):
        raise store.StoreError(
            said(
                "url must be a git remote URL without spaces or control characters",
                "errorsPlaybooks.repoGit.urlNoSpaces",
            )
        )
    return raw


def _parent_folder(raw: object) -> str:
    if not isinstance(raw, str) or not os.path.isabs(raw) or "\x00" in raw:
        raise store.StoreError(
            said(
                "parent must be an absolute folder", "errorsPlaybooks.repoGit.parentAbsoluteFolder"
            )
        )
    real = os.path.realpath(raw)
    if real != os.path.normpath(raw):
        raise store.StoreError(
            said(
                "parent may not pass through a symbolic link",
                "errorsPlaybooks.repoGit.parentMayPassThrough",
            ),
            status=409,
        )
    with git_errors():
        destination._scope(real)
    if not os.path.isdir(real):
        raise store.StoreError(
            said("parent is not a folder", "errorsPlaybooks.repoGit.parentFolder"), status=409
        )
    return real


def _folder_name(raw: object) -> str:
    if not isinstance(raw, str) or not _NAME.fullmatch(raw) or raw.lower() == ".git":
        raise store.StoreError(
            said(
                "name must be one folder name (letters, digits, . _ -)",
                "errorsPlaybooks.repoGit.nameOneFolderName",
            )
        )
    return raw


def _empty_destination(parent: str, name: str) -> str:
    """`parent/name` must be absent, or an existing EMPTY real directory of ours.

    Checked only to refuse early with a clear message; nothing is created or written there. The
    clone happens in a private staging folder, and the final `rename(2)` is what decides: it
    lands only on an absent name or an empty directory, atomically.
    """
    pfd = os.open(parent, _DIR_FLAGS)
    try:
        try:
            fd = os.open(name, _DIR_FLAGS, dir_fd=pfd)
        except FileNotFoundError:
            return os.path.join(parent, name)
        except OSError:
            raise store.Conflict(
                said(
                    "the destination exists and is not a folder",
                    "errorsPlaybooks.repoGit.destinationExistsFolder",
                )
            ) from None
        try:
            if os.fstat(fd).st_uid != os.geteuid():
                raise store.Conflict(
                    said(
                        "the destination folder is not yours",
                        "errorsPlaybooks.repoGit.destinationFolderYours",
                    )
                )
            if os.listdir(fd):
                raise store.Conflict(
                    said(
                        "the destination folder is not empty; a clone needs a fresh, empty folder",
                        "errorsPlaybooks.repoGit.destinationFolderEmptyClone",
                    )
                )
            return os.path.join(parent, name)
        finally:
            os.close(fd)
    finally:
        os.close(pfd)


def _staging(parent: str) -> tuple[str, tuple[int, int]]:
    """A private (0700), uniquely named sibling folder this clone alone writes into."""
    pfd = os.open(parent, _DIR_FLAGS)
    try:
        name = f".battlelab-clone-{secrets.token_hex(8)}"
        os.mkdir(name, 0o700, dir_fd=pfd)  # FileExistsError on a collision: never reused
        st = os.stat(name, dir_fd=pfd, follow_symlinks=False)
        return name, (st.st_dev, st.st_ino)
    finally:
        os.close(pfd)


def _remove_staging(parent: str, name: str, identity: tuple[int, int]) -> None:
    """Remove the staging folder, and only it: never anything inside the destination.

    Only while the name is still the directory this clone created (same inode); removal is
    descriptor-relative and never follows a symlink (`shutil.rmtree(dir_fd=...)`).
    """
    with contextlib.suppress(OSError):
        pfd = os.open(parent, _DIR_FLAGS)
        try:
            st = os.stat(name, dir_fd=pfd, follow_symlinks=False)
            if (st.st_dev, st.st_ino) == identity and stat.S_ISDIR(st.st_mode):
                shutil.rmtree(name, dir_fd=pfd)
        finally:
            os.close(pfd)


def _filter_voids(target: str) -> list[str]:
    """`-c` arguments that void every filter driver the isolated checkout could still see.

    Defence in depth under the structural control (the checkout reads no system or global config,
    `isolated_config`): enumerated from `git config --list` under that SAME isolation, so it
    covers the fresh clone's own config and nothing is assumed. A truncated listing refuses
    (`require_complete`) rather than leaving a driver it did not see armed. An empty
    `smudge`/`process` makes git skip the driver and `required=false` stops that skip being an
    error. A driver name `-c` cannot express is refused rather than left armed.
    """
    listed = _run_unbound(
        ["config", "--null", "--list"],
        target,
        timeout=gitwrite.LOCAL_TIMEOUT_S,
        isolated_config=True,
        require_complete=True,
    )
    drivers: set[str] = set()
    for entry in listed.split("\0"):
        key = entry.split("\n", 1)[0]
        if not key[:7].lower() == "filter.":
            continue
        driver, dot, _var = key[7:].rpartition(".")
        if not dot or not driver:
            continue  # `filter.<var>` with no driver name binds nothing
        if "=" in driver or any(ord(c) < 0x20 or ord(c) == 0x7F for c in driver):
            raise store.Conflict(
                said(
                    "a configured git filter driver has a name a clone cannot switch off; nothing "
                    "was checked out",
                    "errorsPlaybooks.repoGit.configuredGitFilterDriver",
                )
            )
        drivers.add(driver)
    out: list[str] = []
    for driver in sorted(drivers):
        for var, value in (("smudge", ""), ("process", ""), ("required", "false")):
            out += ["-c", f"filter.{driver}.{var}={value}"]
    return out


@dataclass(frozen=True)
class CloneRequest:
    """One validated clone request, WITHOUT any credential (#2519).

    `binding()` is what an operation id is bound to. A typed token is never part of it and never
    kept here: it travels beside the request and is dropped when the clone ends.
    """

    url: str
    parent: str
    name: str
    #: `""` (no sign-in in the request) or `"token"`.
    auth: str = ""
    username: str = ""
    #: `""`, `"typed"`, or `"variable:<NAME>"`.
    source: str = ""

    def binding(self) -> tuple[str, ...]:
        return (self.url, self.parent, self.name, self.auth, self.username, self.source)


def _auth(raw: object, url: str) -> tuple[str, str, str | None]:
    """`(username, source, typed token)` of a clone's `auth`. No message ever echoes a value."""
    auth = only(
        raw,
        {"kind", "username", "token", "variable"},
        {"kind"},
        said("a clone's sign-in", "errorsPlaybooks.request.cloneSignIn"),
    )
    if auth["kind"] != "token":
        raise store.StoreError(
            said(
                "a clone's sign-in kind must be token", "errorsPlaybooks.repoGit.cloneSignKindToken"
            )
        )
    if git_askpass.origin_of(url) is None:
        raise store.StoreError(
            said(
                "sign-in with a token needs an https address; an ssh address uses this "
                "machine's keys",
                "errorsPlaybooks.repoGit.signTokenNeedsHttps",
            )
        )
    username = auth.get("username", "")
    if (
        not isinstance(username, str)
        or len(username) > USERNAME_MAX
        or any(c == ":" or c.isspace() or ord(c) < 0x21 or ord(c) == 0x7F for c in username)
    ):
        raise store.StoreError(
            said(
                "the sign-in username may not contain spaces, colons or controls",
                "errorsPlaybooks.repoGit.signUsernameMayContain",
            )
        )
    if not _utf8(username):
        raise store.StoreError(
            said(
                "the sign-in username is not valid text",
                "errorsPlaybooks.repoGit.signUsernameValidText",
            )
        )
    host = gitwrite.url_host(url) or ""
    if not host.isascii() or "%" in host:
        # git percent-encodes such a name when it asks, so the answer could never match.
        raise store.StoreError(
            said(
                "sign-in needs the host in plain ASCII; write an international name in its "
                "xn-- (punycode) form",
                "errorsPlaybooks.repoGit.signNeedsHostPlain",
            )
        )
    typed, variable = auth.get("token"), auth.get("variable")
    if (typed is None) == (variable is None):
        raise store.StoreError(
            said(
                "a clone's sign-in takes a token or a saved secret's name, one",
                "errorsPlaybooks.repoGit.cloneSignTakesToken",
            )
        )
    if variable is not None:
        if not isinstance(variable, str) or not variable_names.VARIABLE_NAME_RE.fullmatch(variable):
            raise store.StoreError(
                said(
                    "the saved secret must be named by a variable name",
                    "errorsPlaybooks.repoGit.savedSecretNamedVariable",
                )
            )
        return username, f"variable:{variable}", None
    if (
        not isinstance(typed, str)
        or not typed
        or not _utf8(typed)
        or len(typed.encode("utf-8")) > TOKEN_MAX
        or any(ord(c) < 0x20 or ord(c) == 0x7F for c in typed)
    ):
        raise store.StoreError(
            said(
                "the sign-in token must be one line of at most 4096 bytes",
                "errorsPlaybooks.repoGit.signTokenOneLine",
            )
        )
    return username, "typed", typed


def _utf8(text: str) -> bool:
    """False for text that has no UTF-8 encoding (a lone surrogate from a JSON escape)."""
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def parse_clone(body: object) -> tuple[CloneRequest, str | None]:
    """Validate a clone body: `(request, typed token or None)`. Touches nothing and resolves no
    secret, so an operation can be looked up by its binding before anything else happens."""
    body = only(
        body,
        {"url", "parent", "name", "auth"},
        {"url", "parent", "name"},
        said("a clone", "errorsPlaybooks.request.clone"),
    )
    url = _check_url(body["url"])
    parent = _parent_folder(body["parent"])
    name = _folder_name(body["name"])
    if "auth" not in body:
        return CloneRequest(url, parent, name), None
    username, source, typed = _auth(body["auth"], url)
    return CloneRequest(url, parent, name, "token", username, source), typed


def acquire_slot() -> bool:
    """One of the `MAX_CLONES` places, or False at once: a clone never waits in a queue."""
    return _slots.acquire(blocking=False)


def release_slot() -> None:
    _slots.release()


def busy() -> store.StoreError:
    return store.StoreError(
        said(
            f"{MAX_CLONES} clones are already running; wait for one to finish",
            "errorsPlaybooks.repoGit.clonesAlreadyRunningWait",
            maxClones=MAX_CLONES,
        ),
        status=429,
        kind="busy",
    )


def failure_kind(e: store.StoreError) -> str:
    """What the wizard needs to name the step that fixes a failed clone."""
    known = e.extra.get("kind")
    if isinstance(known, str):
        return known
    text = e.detail.lower()
    if "host key verification failed" in text:
        return "host_key"
    if any(
        mark in text
        for mark in (
            "authentication failed",
            "could not read username",
            "could not read password",
            "permission denied (",
            "returned error: 401",
            "returned error: 403",
            "invalid username or password",
        )
    ):
        return "auth"
    if "not empty" in text:
        return "not_empty"
    if e.status == 403:
        return "refused"
    return "other"


def _token_for(req: CloneRequest, typed: str | None) -> str | None:
    """The token this clone signs in with: the typed one, or the named GLOBAL secret, read now."""
    if not req.auth:
        return None
    if req.source == "typed":
        return typed
    name = req.source.partition(":")[2]
    try:
        value = template_vars.global_secret(name)
    except template_vars.BindingMissing:
        raise store.Conflict(
            said(
                f"no saved secret is named {name}",
                "errorsPlaybooks.repoGit.savedSecretNamed",
                name=str(name),
            ),
            kind="auth",
        ) from None
    except template_vars.BindingUnusable:
        raise store.Conflict(
            said(
                f"the saved secret {name} needs to be entered again",
                "errorsPlaybooks.repoGit.savedSecretNeedsEntered",
                name=str(name),
            ),
            kind="auth",
        ) from None
    except template_vars.ResolutionUnavailable:
        raise store.Busy(
            said(
                "the variables store could not be read; nothing was cloned",
                "errorsPlaybooks.repoGit.variablesStoreCouldRead",
            )
        ) from None
    if not value or len(value.encode("utf-8")) > TOKEN_MAX or "\n" in value or "\r" in value:
        # Never fall through to a clone WITHOUT sign-in when one was asked for.
        raise store.Conflict(
            said(
                f"the saved secret {name} cannot be used as a token (it must be one line of at "
                f"most {TOKEN_MAX} bytes)",
                "errorsPlaybooks.repoGit.savedSecretCannotUsed",
                name=str(name),
                tokenMax=TOKEN_MAX,
            ),
            kind="auth",
        )
    return value


#: What a signed-in clone reports when git failed: one fixed sentence per kind, never git's text.
_WITHHELD = error_text.Words(
    "errorsPlaybooks.withheld.",
    {
        "auth": "the repository refused the sign-in",
        "host_key": "this machine does not know the repository's host",
        "not_empty": "the destination is not empty",
        "other": (
            "git could not clone the repository; what it reported is withheld because the clone "
            "signed in. Clone without sign-in, or in a terminal, to read git's own message"
        ),
    },
)

_TOOK_TOO_LONG = "the clone took too long and was stopped"

#: The shortest piece of a token that is still redacted when only a piece of it is in the text.
_FRAGMENT_MIN = 6


def _scrub(text: str, token: str) -> str:
    """`text` without any PIECE of `token`.

    git's output reaches this module already capped (`gitwrite._MAX_STDERR`), so a token a remote
    echoes across that cap arrives as a prefix, which a whole-value match does not find. Every
    run of `_FRAGMENT_MIN` or more characters that occurs in the token is replaced, wherever the
    cut fell: a prefix of a token is still a disclosure. A token shorter than that is matched
    whole only (by the caller)."""
    n = _FRAGMENT_MIN
    if len(token) < n:
        return text
    grams = {token[i : i + n] for i in range(len(token) - n + 1)}
    out: list[str] = []
    i = 0
    while i < len(text):
        if text[i : i + n] not in grams:
            out.append(text[i])
            i += 1
            continue
        end = i + n
        while end < len(text) and text[i : end + 1] in token:
            end += 1
        out.append("[secret]")
        i = end
    return "".join(out)


def _redacted(e: store.StoreError, token: str | None) -> store.StoreError:
    """The failure as it may leave this module: its text without the token, and its `kind`."""
    detail = e.detail
    kind = failure_kind(e)  # read from the full text, before any of it is withheld
    if token and getattr(e, "from_git_output", False):
        # What git and the remote wrote while a credential was in play is WITHHELD, not cleaned.
        # A remote can echo the token in any spelling (URL-encoded, base64 inside a header, cut
        # anywhere by the output cap), and no list of spellings is ever complete. The kind says
        # what the wizard needs; the sentence is ours.
        detail = (
            said(_TOOK_TOO_LONG, "errorsPlaybooks.repoGit.tookTooLong")
            if e.status == 504
            else _WITHHELD[kind if kind in _WITHHELD else "other"]
        )
    elif token:
        # Our own refusals (validation, the destination, capacity) never quote the remote; they
        # are still cleaned of the value and of any piece of it.
        cleaned = _scrub(template_secrets.redact_text(detail, [token]), token)
        # Nothing was cleaned: the sentence (every value of it) holds no piece of the token, so
        # it keeps its message (#2614 L2 F); a cleaned one is the plain text it now is.
        detail = detail if cleaned == str.__str__(str(detail)) else cleaned
        if token in detail:  # fail closed: say nothing rather than something with the token in it
            detail = said("the clone failed", "errorsPlaybooks.repoGit.cloneFailed")
    return type(e)(detail, status=e.status, **{**e.extra, "kind": kind})


def clone(body: object) -> dict:
    """`{url, parent, name, auth?}` → clone into a fresh empty `parent/name` under the roots.

    The whole clone and checkout happen in a private staging sibling; only a complete clone is
    `rename(2)`d onto the destination, which succeeds only while the destination is absent or an
    empty directory. Anything that appeared there meanwhile makes the rename fail and the clone
    refuse, with the destination untouched. A failure removes the staging folder and nothing else.

    `auth` (#2519) signs in to an https remote: `{kind: "token", username?, token}` typed once,
    or `{kind: "token", username?, variable}` naming a global secret read at this moment. See
    `_credential` for how git gets it.
    """
    req, typed = parse_clone(body)
    return run_clone(req, typed)


def run_clone(req: CloneRequest, typed: str | None, *, slot_held: bool = False) -> dict:
    """Run one parsed clone in one of the `MAX_CLONES` places, which it gives back when it ends.
    With `slot_held` the caller already took the place (an operation takes it at admission)."""
    if not slot_held and not acquire_slot():
        raise busy()
    token: str | None = None
    try:
        token = _token_for(req, typed)
        if token:
            # A typed token is typed-once material: keep it out of every model transport too.
            template_secrets.register_typed([token])
        return _clone(req, token)
    except store.StoreError as e:
        raise _redacted(e, token) from None
    finally:
        release_slot()


def _clone(req: CloneRequest, token: str | None) -> dict:
    url, parent, name = req.url, req.parent, req.name
    if gitwrite.url_host(url) is None and "file" not in gitwrite.GIT_ALLOW_PROTOCOL.split(":"):
        # A path on this machine. git's allowlist refuses it too; saying so first means nothing
        # on the filesystem is touched, and a missing path is not reported as "does not exist".
        raise store.StoreError(
            said(
                "a clone needs a network remote (https or ssh), not a folder on this machine",
                "errorsPlaybooks.repoGit.cloneNeedsNetworkRemote",
            ),
            status=403,
        )
    with git_errors():
        destination._scope(os.path.join(parent, name))
        # Resolved ONCE: refused when it names this machine or carries a credential, and the
        # addresses checked are the addresses git is pinned to.
        admission = gitwrite.admit_destination(url, "clone")
        target = _empty_destination(parent, name)
    with _credential(req, token) as sign_in:
        with git_errors():
            staged, identity = _staging(parent)
        try:
            with git_errors():
                out = _clone_into(url, parent, staged, identity, admission, sign_in)
                _publish_clone(parent, staged, identity, name)
        except BaseException:
            _remove_staging(parent, staged, identity)
            raise
    return {"path": target, **out}


def askpass_path() -> str | None:
    """The askpass program in the app's own environment, or None when it is not installed."""
    candidate = Path(sys.executable).parent / ASKPASS_NAME
    if candidate.is_file() and os.access(candidate, os.X_OK):
        return str(candidate)
    return None


def _credential_dir() -> str:
    """The private (0700) RAM-backed folder credential files live in for the length of a clone."""
    root = _credential_root()
    unusable = store.StoreError(
        said(
            "this machine has no memory-backed runtime folder, so a sign-in cannot be handed to "
            "git safely; clone over ssh instead",
            "errorsPlaybooks.repoGit.machineMemoryBackedRuntime",
        ),
        status=501,
    )
    try:
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        st = os.stat(root, follow_symlinks=False)
    except OSError:
        raise unusable from None
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid():
        raise store.StoreError(
            said(
                "the sign-in folder is not a private folder of yours",
                "errorsPlaybooks.repoGit.signFolderPrivateFolder",
            ),
            status=409,
        )
    if st.st_mode & 0o077:
        os.chmod(root, 0o700)
    if not secrets_broker._ram_backed(root):
        raise unusable
    return str(root)


def _credential_root() -> Path:
    return secrets_broker.runtime_root() / "git-askpass"


def _proc_start(pid: int) -> str | None:
    """`pid`'s start time as the kernel reports it, or None when there is no such process."""
    try:
        with open(f"/proc/{pid}/stat", encoding="ascii", errors="replace") as fh:
            # Field 22, counted after the parenthesised command name, which may hold spaces.
            return fh.read().rpartition(")")[2].split()[19]
    except (OSError, IndexError):
        return None


def _credential_leaf() -> str:
    """A new sign-in file's name: its owner (`pid.starttime`) and a random part. The owner is what
    lets another process tell a file in use from one left behind."""
    pid = os.getpid()
    return f"{pid}.{_proc_start(pid) or 0}.{secrets.token_hex(16)}.json"


def _owner_gone(leaf: str) -> bool:
    """True when the process that wrote `leaf` is provably gone: no such pid, or that pid now
    belongs to a process started at another time. A name without an owner is not provable."""
    pid, _, rest = leaf.partition(".")
    started = rest.partition(".")[0]
    if not pid.isdigit() or not started.isdigit():
        return False
    return _proc_start(int(pid)) != started


def sweep_credentials_at_startup() -> int:
    """Remove the sign-in files of processes that are gone. A process that dies mid-clone (a
    redeploy) never runs the `finally` that removes its file, so this is what bounds how long
    such a file can stay.

    The folder is shared by every instance of this account on the host, so a file is removed
    only when its OWNER is provably gone: a peer instance starting up must not take the sign-in
    from a clone another instance is running. A file that names no owner is left to the age
    sweep. Returns how many were removed."""
    try:
        dfd = os.open(_credential_root(), _DIR_FLAGS)
    except OSError:
        return 0
    removed = 0
    try:
        for entry in os.listdir(dfd):
            with contextlib.suppress(OSError):
                st = os.stat(entry, dir_fd=dfd, follow_symlinks=False)
                if stat.S_ISREG(st.st_mode) and _owner_gone(entry):
                    os.unlink(entry, dir_fd=dfd)
                    removed += 1
    finally:
        os.close(dfd)
    return removed


def _sweep_credentials(dfd: int) -> None:
    """Remove credential files a crashed clone left behind: older than any clone can run."""
    cutoff = time.time() - CREDENTIAL_STALE_S
    for entry in os.listdir(dfd):
        with contextlib.suppress(OSError):
            st = os.stat(entry, dir_fd=dfd, follow_symlinks=False)
            if stat.S_ISREG(st.st_mode) and st.st_mtime < cutoff:
                os.unlink(entry, dir_fd=dfd)


@contextlib.contextmanager
def _credential(req: CloneRequest, token: str | None):
    """The environment that signs ONE git invocation in, or `{}` for a clone without sign-in.

    git gets the token from the askpass program (`git_askpass`), never from its command line, its
    config or the URL. The token is written to a 0600 file created `O_EXCL` in a 0700 folder on
    RAM-backed storage; the environment carries only that file's path and the program's. The
    program answers only for the admitted scheme, host and port, and the file is removed when the
    clone ends, however it ends.
    """
    if not req.auth:
        yield {}
        return
    if not token:
        raise store.Conflict(
            said("the sign-in has no token", "errorsPlaybooks.repoGit.signToken"), kind="auth"
        )
    origin = git_askpass.origin_of(req.url)
    host = gitwrite.url_host(req.url)
    m = gitwrite._URL_PORT.match(req.url)
    pinned = ((host or "").strip("[]").lower().rstrip("."), int(m.group("port")) if m else 443)
    if origin is None or not host or origin != pinned:
        # The two parsers disagree about where this URL goes: sign in to neither.
        raise store.StoreError(
            said(
                "that address cannot be signed in to; check its host and port",
                "errorsPlaybooks.repoGit.addressCannotSignedCheck",
            )
        )
    program = askpass_path()
    if program is None:
        raise store.StoreError(
            said(
                "the sign-in helper is not installed on this host",
                "errorsPlaybooks.repoGit.signHelperInstalledHost",
            ),
            status=501,
        )
    folder = _credential_dir()
    leaf = _credential_leaf()
    payload = json.dumps(
        {
            "origin": list(origin),
            "username": req.username or git_askpass.DEFAULT_USERNAME,
            "token": token,
        },
        # Raw UTF-8, never \u escapes: the file stays within the size the program accepts.
        ensure_ascii=False,
    ).encode("utf-8")
    dfd = os.open(folder, _DIR_FLAGS)
    try:
        _sweep_credentials(dfd)
        fd = os.open(
            leaf,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
            0o600,
            dir_fd=dfd,
        )
        try:
            try:
                os.write(fd, payload)
            finally:
                os.close(fd)
            yield {"GIT_ASKPASS": program, git_askpass.ENV_FILE: os.path.join(folder, leaf)}
        finally:
            with contextlib.suppress(OSError):
                os.unlink(leaf, dir_fd=dfd)
    finally:
        os.close(dfd)


def _clone_into(
    url: str,
    parent: str,
    staged: str,
    identity: tuple[int, int],
    admission: gitwrite.Admission,
    sign_in: dict[str, str] | None = None,
) -> dict:
    work = os.path.join(parent, staged)
    _run_unbound(
        [
            "clone",
            "--no-recurse-submodules",
            # No worktree yet: the checkout below runs with every smudge driver unreachable.
            "--no-checkout",
            # No template directory: nothing from a system template lands in the new gitdir.
            "--template=",
            # On the command line, for the same measured reason fetch pins it.
            "--upload-pack",
            "git-upload-pack",
            "--",
            url,
            work,
        ],
        parent,
        timeout=max(CLONE_TIMEOUT_S, gitwrite.NET_TIMEOUT_S),
        admission=admission,
        isolated_config=True,
        # Only the network clone signs in; the checkout below never sees the credential's path.
        extra_env=sign_in,
    )
    _same_dir(work, identity)
    repo = gitwrite.resolve_repo(work)
    if os.path.realpath(repo.toplevel) != work:
        raise store.StoreError(
            said(
                "the clone did not produce its own repository",
                "errorsPlaybooks.repoGit.cloneDidProduceOwn",
            ),
            status=409,
        )
    head = gitwrite._current_head(repo)
    if head:
        _run_unbound(
            [*_filter_voids(work), "checkout", "--quiet", "--force"],
            work,
            timeout=CLONE_TIMEOUT_S,
            isolated_config=True,
        )
    _same_dir(work, identity)
    return {"branch": gitwrite._head_branch(repo), "head": head or None}


def _same_dir(path: str, identity: tuple[int, int]) -> None:
    st = os.stat(path, follow_symlinks=False)
    if (st.st_dev, st.st_ino) != identity:
        raise store.StoreError(
            said(
                "the clone's staging folder was replaced while cloning",
                "errorsPlaybooks.repoGit.cloneStagingFolderReplaced",
            ),
            status=409,
        )


def _publish_clone(parent: str, staged: str, identity: tuple[int, int], name: str) -> None:
    """Give the clone its name: one `rename(2)`, refused when the destination is not empty."""
    pfd = os.open(parent, _DIR_FLAGS)
    try:
        fd = os.open(staged, _DIR_FLAGS, dir_fd=pfd)
        try:
            st = os.fstat(fd)
            if (st.st_dev, st.st_ino) != identity:
                raise store.StoreError(
                    said(
                        "the clone's staging folder was replaced while cloning",
                        "errorsPlaybooks.repoGit.cloneStagingFolderReplaced",
                    ),
                    status=409,
                )
            os.fchmod(fd, 0o755)  # private while it was being written, ordinary once it is done
        finally:
            os.close(fd)
        try:
            os.rename(staged, name, src_dir_fd=pfd, dst_dir_fd=pfd)
        except OSError as e:
            if e.errno in (errno.ENOTEMPTY, errno.EEXIST, errno.ENOTDIR, errno.EISDIR):
                raise store.Conflict(
                    said(
                        "something was written to the destination while cloning; it was left "
                        "untouched and nothing was cloned into it",
                        "errorsPlaybooks.repoGit.somethingWrittenDestinationWhile",
                    )
                ) from None
            raise
    finally:
        os.close(pfd)


# --- content binding --------------------------------------------------------------------------


def blob_oid(data: bytes, fmt: str) -> str:
    """The git blob id of exactly these bytes (no filters): what a clean tree must carry."""
    h = hashlib.new(fmt)
    h.update(b"blob %d\0" % len(data))
    h.update(data)
    return h.hexdigest()


def object_format(repo: gitpanel.Repo) -> str:
    fmt = gitwrite.run_git_write(repo, ["rev-parse", "--show-object-format"]).strip()
    if fmt not in ("sha1", "sha256"):
        raise store.StoreError(
            said(
                f"unknown git object format {fmt!r}",
                "errorsPlaybooks.repoGit.unknownGitObjectFormat",
                fmt=repr(fmt),
            ),
            status=409,
        )
    return fmt


def deployment(pid: str) -> dict:
    """The applied deployment record with its applied-path map, or a refusal."""
    with state.locked(pid) as locked:
        record = locked.read() if locked is not None else None
    if record is None or record.get("state") != "applied":
        raise store.Conflict(
            said(
                "the project has no applied playbook deployment",
                "errorsPlaybooks.repoGit.projectAppliedPlaybookDeployment",
            )
        )
    if apply.pending(record):
        raise store.Conflict(
            said(
                "retry the pending apply operation first",
                "errorsPlaybooks.repoGit.retryPendingApplyOperation",
            )
        )
    applied = record.get("applied_paths")
    if not isinstance(applied, dict) or not isinstance(applied.get("paths"), dict):
        raise store.Conflict(
            said(
                brand.named(
                    "this deployment was applied before {product} recorded what it wrote; apply "
                    "it again, then publish"
                ),
                "errorsPlaybooks.repoGit.appliedBeforeRecorded",
                product=brand.current().name,
            )
        )
    return record


def project_repo(record: dict, *, required: bool = True) -> gitpanel.Repo | None:
    folder = record["destination"]["path"]
    with git_errors():
        repo = gitpanel.discover_repo(gitwrite.contained_path(folder))
    if repo is None:
        if required:
            raise store.Conflict(
                said(
                    "the project folder is not a git repository yet; seed it first",
                    "errorsPlaybooks.repoGit.projectFolderGitRepository",
                )
            )
        return None
    if os.path.realpath(repo.toplevel) != os.path.realpath(folder):
        raise store.Conflict(
            said(
                "the project folder is inside another git repository, not the root of its own",
                "errorsPlaybooks.repoGit.projectFolderInsideAnother",
            )
        )
    return repo


def _seed(outcome: object) -> bool:
    return isinstance(outcome, dict) and outcome.get("kind") == "seed"


def _live_entry(node, fmt: str) -> tuple[str, str] | None | bool:
    """`(mode, blob)` of a live node, None when absent, False for anything git cannot hold."""
    if node.kind == "absent":
        return None
    if node.kind == "symlink":
        return (SYMLINK, blob_oid(node.target.encode("utf-8"), fmt))
    if node.kind == "file" and node.data is not None:
        return (REGULAR, blob_oid(node.data, fmt))
    return False


def _matches(node, outcome: dict | None) -> bool:
    """Do the live bytes still equal what the apply record says the playbook wrote?"""
    if outcome is None:
        return node.kind == "absent"
    if outcome.get("kind") == "symlink":
        return node.kind == "symlink" and node.target == outcome.get("target")
    return (
        node.kind == "file"
        and node.data is not None
        and hashlib.sha256(node.data).hexdigest() == outcome.get("digest")
    )


def _recorded_at(repo: gitpanel.Repo, outcome: dict | None, entry: tuple[str, str] | None) -> bool:
    """Does `base` already carry exactly what the apply record says the playbook wrote?"""
    if outcome is None or entry is None:
        return outcome is None and entry is None
    if outcome.get("kind") == "symlink":
        if entry[0] != SYMLINK:
            return False
        want = outcome.get("target", "").encode("utf-8")
    else:
        if entry[0] == SYMLINK or entry[0] == "160000":
            return False
        want = None
    with git_errors():
        data = gitwrite.run_git_bytes(repo, ["cat-file", "blob", entry[1]], require_complete=True)
    if want is not None:
        return data == want
    return hashlib.sha256(data).hexdigest() == outcome.get("digest")


def bound_content(
    record: dict, repo: gitpanel.Repo, base: str, *, seeds: bool = False
) -> dict[str, tuple[str, str] | None]:
    """`{path: (mode, blob) | None}` for every applied path whose content `base` lacks.

    Read through `destination.snapshot` (descriptor-relative, no symlink followed, bounded, the
    project roots re-checked). Only a path that is actually TO BE COMMITTED is bound: its live
    bytes must still hash to the apply record's digest, or the publication refuses (409, with
    `paths`) and asks for a new review, never silently committing the operator's newer bytes. A
    path whose recorded content `base` already carries is not committed, so an edit there (say,
    outside a managed region) blocks nothing. `base` empty means an unborn repository.

    Seeds (`{"kind": "seed"}`) are the project's: with `seeds` (the first seed commit only) they
    are taken as they are now, when present; otherwise they are never read or bound.
    """
    applied = record["applied_paths"]["paths"]
    names = sorted(p for p, o in applied.items() if seeds or not _seed(o))
    folder = destination.Folder(**record["destination"])
    with git_errors():
        live = destination.snapshot(folder, names)
        fmt = object_format(repo)
        at_base = gitwrite._head_entries(repo, names, rev=base) if base else dict.fromkeys(names)
    out: dict[str, tuple[str, str] | None] = {}
    drift: list[str] = []
    for path in names:
        outcome, node = applied[path], live[path]
        entry = _live_entry(node, fmt)
        if _seed(outcome):
            if entry and not same_entry(entry, at_base[path]):
                out[path] = entry
            continue
        if _matches(node, outcome) and entry is not False:
            if not same_entry(entry, at_base[path]):
                out[path] = entry
        elif not _recorded_at(repo, outcome, at_base[path]):
            drift.append(path)
    if drift:
        raise store.Conflict(
            said(
                f"{len(drift)} path(s) changed after the playbook applied them, so nothing is "
                "committed; review the update again",
                "errorsPlaybooks.repoGit.pathChangedAfterPlaybook",
                value=str(len(drift)),
            ),
            paths=drift,
        )
    return out


def same_entry(a: tuple[str, str] | None, b: tuple[str, str] | None) -> bool:
    if a is None or b is None:
        return a is b
    return a[1] == b[1] and (a[0] == SYMLINK) == (b[0] == SYMLINK)


def commit_bound(
    repo: gitpanel.Repo,
    record: dict,
    names: list[str],
    expected: dict[str, tuple[str, str] | None],
    head: str,
    message: str,
    *,
    seeds: bool = False,
) -> dict:
    """Commit exactly `names` through the path-commit machinery, content-bound.

    The row fingerprints are read fresh, then the content is re-bound AFTER that read (so the
    fingerprinted bytes are the bound bytes), and `git_commit_paths` is handed both: its private
    index, compare-and-swap publication under `index.lock`, ref fences and `index: "pending"`
    outcome apply unchanged, and its snapshot must carry exactly the bound blob ids.
    """
    with git_errors():
        rows = {e.get("path"): e.get("fp") for e in gitwrite._fresh_status(repo)["entries"]}
    missing = [n for n in names if not rows.get(n)]
    if missing:
        raise store.Conflict(
            said(
                f"git does not report {missing[0]!r} as changed, so it cannot be committed by path",
                "errorsPlaybooks.repoGit.gitDoesReportChanged",
                path=repr(missing[0]),
            ),
            paths=missing,
        )
    again = bound_content(record, repo, head, seeds=seeds)
    if any(n not in again or not same_entry(again[n], expected[n]) for n in names):
        raise store.Conflict(
            said(
                "an applied path changed while publishing; review it again",
                "errorsPlaybooks.repoGit.appliedPathChangedWhile",
            )
        )
    with git_errors():
        return gitwrite.git_commit_paths(
            repo.toplevel,
            message,
            names,
            expect={n: rows[n] for n in names},
            head=head,
            blobs={n: expected[n] for n in names},
        )


# --- seed -------------------------------------------------------------------------------------


def seed(pid: str, body: object) -> dict:
    """`git init` the applied project folder and commit exactly the playbook's paths.

    Retry-safe: an already-initialised folder with no commit continues to the first commit, and
    one whose only commit is exactly the seed answers with it; anything else is refused.
    """
    body = only(body, {"branch", "message"}, set(), said("a seed", "errorsPlaybooks.request.seed"))
    record = deployment(template_vars.project_id(pid))
    branch = gitwrite.validate_ref(body.get("branch", "main"))
    playbook = record["playbook_id"]
    version = record["applied_paths"]["version"]
    message = body.get("message", f"chore: seed from playbook {playbook} v{version}")
    folder = record["destination"]["path"]
    with git_errors(), destination.open_folder(destination.Folder(**record["destination"])):
        pass  # the deployed folder is still the reviewed inode, inside the project roots
    repo = project_repo(record, required=False)
    if repo is None:
        with git_errors():
            st = os.lstat(os.path.join(folder, ".git")) if _exists(folder, ".git") else None
            if st is not None:
                raise store.Conflict(
                    said(
                        "the project folder has a .git entry git does not accept",
                        "errorsPlaybooks.repoGit.projectFolderGitEntry",
                    )
                )
            _run_unbound(
                ["init", "--quiet", "--template=", f"--initial-branch={branch}", "--", folder],
                folder,
                timeout=gitwrite.LOCAL_TIMEOUT_S,
            )
        repo = project_repo(record)
        assert repo is not None
    with git_errors():
        head = gitwrite._current_head(repo)
    if head:
        return _adopt_seed(repo, record, head)
    expected = bound_content(record, repo, "", seeds=True)
    names = sorted(n for n, e in expected.items() if e is not None)
    if not names:
        raise store.Conflict(
            said(
                "the deployment wrote nothing to commit",
                "errorsPlaybooks.repoGit.deploymentWroteNothingCommit",
            )
        )
    result = commit_bound(repo, record, names, expected, "", message, seeds=True)
    return {"seeded": True, **result}


def _exists(folder: str, name: str) -> bool:
    try:
        os.lstat(os.path.join(folder, name))
        return True
    except FileNotFoundError:
        return False


def _adopt_seed(repo: gitpanel.Repo, record: dict, head: str) -> dict:
    """A repository that already has commits is the seed only if its one commit is exactly it.

    Exactly: one root commit whose tree is the playbook's recorded content (a seed may be
    present or not, with any bytes, since it is the project's).
    """
    with git_errors():
        parents = gitwrite.run_git_write(repo, ["rev-list", "--parents", "-n", "1", head]).split()
        listed = gitwrite.run_git_write(repo, ["ls-tree", "-r", "-z", "--full-tree", head])
    tree = set()
    for item in listed.split("\0"):
        if item:
            tree.add(item.partition("\t")[2])
    applied = record["applied_paths"]["paths"]
    managed = {p for p, o in applied.items() if o is not None and not _seed(o)}
    seeds = {p for p, o in applied.items() if _seed(o)}
    if len(parents) != 1 or not managed <= tree or tree - managed - seeds:
        raise store.Conflict(
            said(
                "the project folder is already a repository with other history",
                "errorsPlaybooks.repoGit.projectFolderAlreadyRepository",
            )
        )
    if bound_content(record, repo, head):
        raise store.Conflict(
            said(
                "the project folder is already a repository with other content",
                "errorsPlaybooks.repoGit.projectFolderOtherContent",
            )
        )
    return {"seeded": False, "sha": head, "commit": head[:7], "paths": sorted(tree)}
