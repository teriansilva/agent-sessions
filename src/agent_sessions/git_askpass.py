"""The program git asks for a username and a password during an authenticated clone (#2519).

git runs it as ``<program> "<prompt>"`` (an argv, no shell) and reads one line from its stdout.
`repo_git` names it in ``GIT_ASKPASS`` for ONE clone and puts the PATH of a 0600 credential file
in ``BATTLELAB_GIT_ASKPASS_FILE``; nothing secret is on a command line or in git's config.

It answers only when the prompt names the admitted destination EXACTLY: scheme ``https``, the
same host and the same port. A prompt for any other host or port, a host that merely contains the
admitted name, a username other than the one it was given, or a prompt it cannot parse gets no
answer and a non-zero exit, so git fails instead of sending the credential somewhere else.

Standard library only, and no import from the rest of the package: it starts once or twice per
clone, inside git's allowlisted environment.
"""

from __future__ import annotations

import json
import os
import re
import sys
from urllib.parse import unquote, urlsplit

ENV_FILE = "BATTLELAB_GIT_ASKPASS_FILE"
#: What git sends when the operator gave no username. GitHub, GitLab, Forgejo/Gitea and Azure
#: DevOps accept a token as the password of any non-empty username. Bitbucket Cloud does not (an
#: app password needs the account's username, a repository token needs `x-token-auth`), so there
#: the operator types the username.
DEFAULT_USERNAME = "x-access-token"
#: A token is at most 4096 bytes and a username 255 characters; this is ample for both.
FILE_MAX = 16 * 1024

_PROMPT = re.compile(r"\A(?P<what>Username|Password) for '(?P<url>[^'\s]+)': ?\Z")


def origin_of(url: str) -> tuple[str, int] | None:
    """``(host, port)`` of an https URL, lower-cased, default port 443; ``None`` for anything
    else. The one parser both sides use, so what was admitted is what is compared."""
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return None
    if parts.scheme.lower() != "https" or not parts.hostname:
        return None
    return parts.hostname.lower().rstrip("."), port if port is not None else 443


def answer(prompt: str, credential: dict) -> str | None:
    """The line to print for ``prompt``, or ``None`` when this prompt must not be answered."""
    m = _PROMPT.match(prompt)
    if m is None:
        return None
    asked = origin_of(m.group("url"))
    admitted = credential.get("origin")
    if asked is None or not isinstance(admitted, list) or list(asked) != admitted:
        return None
    username = credential.get("username")
    token = credential.get("token")
    if not isinstance(username, str) or not username or not isinstance(token, str) or not token:
        return None
    if m.group("what") == "Username":
        return username
    try:
        named = urlsplit(m.group("url")).username
    except ValueError:
        return None
    # git names the username it is asking the password for. Only ours gets the token.
    if named is not None and unquote(named) != username:
        return None
    return token


def _read(path: str) -> dict | None:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if st.st_uid != os.geteuid() or st.st_mode & 0o077 or st.st_size > FILE_MAX:
            return None
        data = json.loads(os.read(fd, FILE_MAX).decode("utf-8"))
    except (OSError, ValueError):
        return None
    finally:
        os.close(fd)
    return data if isinstance(data, dict) else None


def main() -> int:
    path = os.environ.get(ENV_FILE, "")
    if len(sys.argv) != 2 or not path:
        return 1
    credential = _read(path)
    if credential is None:
        return 1
    line = answer(sys.argv[1], credential)
    if line is None:
        return 1
    sys.stdout.buffer.write(line.encode("utf-8") + b"\n")
    sys.stdout.buffer.flush()
    return 0


if __name__ == "__main__":  # pragma: no cover - the console script calls main()
    sys.exit(main())
