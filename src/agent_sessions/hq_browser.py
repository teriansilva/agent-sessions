"""HQ's own browser (#2909, epic #2494 P9): one contained Chromium for one errand. Invariant:
`hq-browser.md`. `ask_web` holds the tools and what a turn may open; this module only opens it.

**Approved on #2909** (:data:`APPROVED`): switched off there, nothing here starts.

**A website is hostile code, so it gets a computer with nothing in it.** Each errand is one
transient systemd user unit (`hq_shell`'s way: literal argv, its own slice, limits and Stop) that
runs ``bwrap``. Inside there is ``/usr``, the fonts and the browser, all read-only, and empty memory
for the profile. No home folder, no stores, no system sockets, and **no network**: only an empty
loopback, and one socket file, BattleLab's proxy (`hq_web_proxy`), which reaches public addresses
only. systemd's own ``PrivateNetwork`` and ``IPAddressDeny`` are NOT used: in a user's unit they
block nothing and report no error.

**Checked at every start, from the inside** (`hq_browser_inner`): the app listens on this computer's
loopback and on an abstract socket for that moment, and the container must reach neither, see no
other network, find none of the paths that exist outside, and be refused by the proxy. Then Chromium
must run its page process in its own sandbox. Anything else ends the errand. ``--no-sandbox`` does
not exist here.

**The control connection is a pipe the app holds**, never a port: Chromium's own protocol on stdin
and stdout. When the app ends, the pipe closes and Chromium ends with it; ``RuntimeMaxSec`` is the
second bound.

**Limits:** one errand in the whole app, :data:`ERRAND_S` in all, :data:`PAGE_S` for a page,
:data:`MEMORY_MAX_MIB`. The page moves only while HQ opens something: between two tool calls every
new address of the top page is refused. A new tab is closed, a dialog dismissed, a download that a
page starts by itself denied.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import contextlib
import json
import logging
import os
import secrets
import shutil
import socket
import subprocess
import sys
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from email.message import Message
from pathlib import Path
from urllib.parse import unquote, urlsplit

from . import (
    ask_attachments,
    brand,
    hq_browser_inner,
    hq_browser_install,
    hq_shell,
    hq_web_proxy,
    native_containment,
    prompts,
)

log = logging.getLogger(__name__)

#: HQ opens public websites. While it is False no tool is offered, every call refuses and nothing
#: starts, whatever is installed.
APPROVED = True
#: HQ signs in to websites the Commander saved (`hq_web_sites`). **Off until its own PR switches it
#: on**: until then none can be saved, Settings shows nothing of it, no tool is offered, all refuse.
SIGN_IN_APPROVED = False

BWRAP = "/usr/bin/bwrap"
BINARY = hq_browser_install.BINARY

ERRAND_S = 300
PAGE_S = 30.0
#: How long only the saved origin is still reached after the page with the password on it was left:
#: what that page sends as it goes arrives a moment later.
LEAVE_S = 1.5
#: How long a tab a page opened gets to say that it went on, before it is closed anyway.
TAB_S = 1.0
START_S = 30.0
MEMORY_MAX_MIB = 2048
TASKS_MAX = 512
CPU_QUOTA = "200%"

#: Addresses the top page may go through for one opening: itself and ten redirects.
HOPS_MAX = 11
#: Characters of a page: its text, title and links' words together. A page is handed over whole or
#: not at all: a saved secret that was cut in two could not be recognised any more.
TEXT_MAX = 1_000_000
LINKS_MAX = 300
CONTROLS_MAX = 200
#: How long a page gets to react to a click before it is read as it is.
REACT_S = 1.5
#: One message on the control pipe. Files come in small pieces (`_file`).
MESSAGE_MAX = 16 * 1024 * 1024
_FILE_CHUNK = 256 * 1024
#: The picture of a page (`Errand.picture`): how long it may take and how large it may be.
PICTURE_S = 5.0
PICTURE_MAX = 2 * 1024 * 1024
#: Characters of a page's source up to which a picture is taken: looking through what is laid out
#: has to fit into one message.
PICTURE_PAGE_MAX = 2_000_000
#: Kinds of answer the browser shows as a page. Anything else is a file.
PAGE_TYPES = frozenset(
    {"", "text/html", "application/xhtml+xml", "text/plain", "application/json", "text/xml",
     "application/xml"}
)  # fmt: skip

#: Not containment (that is the container's, checked there): what a browser would do unasked.
SWITCHES = (
    "--remote-debugging-pipe",
    "--user-data-dir=/tmp/profile",
    # Without it Chromium would go to its own loopback directly. There is nothing there either.
    "--proxy-bypass-list=<-loopback>",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-quic",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-sync",
    # A page that was left is gone, and does not wait to be gone back to (`Errand._hold`).
    "--disable-back-forward-cache",
    "--disable-breakpad",
    "--no-default-browser-check",
    "--no-first-run",
    "--no-pings",
    "--mute-audio",
    "--hide-scrollbars",
    "--window-size=1280,900",
)

WHY = {
    "busy": "the browser is in use for another conversation; try again in a moment",
    "missing": "the browser isn't installed",
    "bwrap": "bwrap isn't installed on this computer, and without it no website is opened",
    "container": "this computer doesn't let the browser's container start (on Ubuntu, AppArmor "
    "needs a profile for bwrap)",
    "check": "the check that a website can't reach this computer or its network failed, so nothing "
    "was opened",
    "sandbox": "Chromium's own sandbox did not start, so nothing was opened",
    "start": "the browser did not start",
    "gone": "the browser ended",
    "time": f"an errand takes at most {ERRAND_S // 60} minutes, and this one is over",
    "slow": "the website did not answer in time",
    "address": "that is not a website address",
    "private": "that address is not a public website (it leads to this computer, the home network "
    "or another private one), and HQ opens none of those",
    "own": "that is {product}'s own address or its network, which HQ's browser never opens",
    "port": "websites are opened on the normal ports only (80 and 443)",
    "unreachable": "the website could not be reached",
    "certificate": "the website's security certificate is not valid, so it was not opened",
    "limit": "the errand has loaded as much as it may",
    "redirects": f"the website redirected more than {HOPS_MAX - 1} times",
    "elsewhere": "the page leads to another address, and this turn may not go there",
    "off": "opening websites was switched off",
    "secret": "that address holds a saved secret, so it is not opened",
    "secrets": "the secret store could not be read, so nothing is opened",
    "too_long": "that page has more text than can be checked for saved secrets, so it is not shown",
    "too_large": "that file is larger than a conversation takes "
    f"({ask_attachments.MAX_FILE_BYTES // (1024 * 1024)} MB)",
    "file": "the website did not deliver the file",
    "changed": "the page changed since it was shown; look at it again (web_open with again)",
    "covered": "something on the page lies over that control, a cookie notice perhaps",
    "focus": "the page does not let that field be filled",
    "value": "that field does not take this value",
    "held": "the saved password was on the page, and until the next page opens only the address it "
    "was saved for is reached",
    "site": "that saved website was changed or removed in Settings, so the sign-in there ended",
    "form": "that form would send it somewhere else than to the address it was saved for, so it "
    "was not filled in",
    "stuck": "the page keeps the browser busy and could not be read",
}


class Failed(Exception):
    """An opening that did not work. ``code`` is one of :data:`WHY`'s; ``at``: the address the
    website wanted (``elsewhere``), text a stranger wrote."""

    def __init__(self, code: str, at: str = ""):
        super().__init__(prompts.for_model(WHY[code]))
        self.code = code
        self.at = at


@dataclass(frozen=True)
class File:
    """A document the website delivered instead of a page."""

    name: str
    body: bytes
    url: str


@dataclass(frozen=True)
class Control:
    """Something on a page that can be pressed or filled. A stranger's text, as a page's. The value
    of a password or payment field is never read."""

    kind: str
    label: str
    value: str = ""
    options: tuple[str, ...] = ()


@dataclass(frozen=True)
class Step:
    """One thing to do with the page's control number ``n``, shown as ``control``. ``how``:
    ``click``, ``type`` (``text``, then ``enter``), ``choose`` (the option number ``option``) or
    ``fill``: ``text`` is what was saved for the website at ``origin``, and only a page of that
    origin gets it. ``secret``: it is the password. ``text`` is never in the step's own repr."""

    how: str
    n: int
    control: Control
    text: str = field(default="", repr=False)
    enter: bool = False
    option: int = 0
    origin: str = ""
    secret: bool = False


@dataclass(frozen=True)
class Outcome:
    """What came of a step that was made: the page or file it led to, or why there is none; the
    host a form was sent to; and what the page asked in a window of its own, answered no. ``sure``:
    whether it is known to have been made. The page may have acted on it before its answer was
    lost, so a step that isn't sure is never one that did nothing."""

    got: Page | File | None
    why: Failed | None = None
    sent: str = ""
    asked: tuple[str, ...] = ()
    sure: bool = True


@dataclass(frozen=True)
class Page:
    """What a page showed: text a stranger wrote, not checked for secrets yet (`ask_web` does)."""

    url: str
    title: str
    text: str
    links: tuple[tuple[str, str], ...]
    status: int
    controls: tuple[Control, ...] = ()


# ---- what the errand needs -----------------------------------------------------------------------


#: The last answer of :func:`_contains`: when, and what.
_CONTAINS: tuple[float, bool] = (0.0, False)


def _contains() -> bool:
    """Whether ``bwrap`` may build a container on this computer, tried with one that does nothing. A
    yes is kept, a no is asked again after a minute. Only for telling the Commander: each errand is
    checked on its own (`hq_browser_inner`). Blocking."""
    global _CONTAINS
    at, ok = _CONTAINS
    if ok or time.monotonic() - at < 60 and at:
        return ok
    try:
        ok = (
            subprocess.run(  # noqa: S603 — a literal command
                [BWRAP, "--unshare-user", "--unshare-net", "--ro-bind", "/", "/", "/usr/bin/true"],
                env={},
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=10,
                check=False,
            ).returncode
            == 0
        )
    except (OSError, subprocess.SubprocessError):
        ok = False
    _CONTAINS = (time.monotonic(), ok)
    return ok


def blocked() -> str:
    """What this computer lacks for a contained browser (a :data:`WHY` code), or "". Blocking."""
    if not hq_shell.available()[0]:
        return "container"
    if not os.access(BWRAP, os.X_OK):
        return "bwrap"
    return "" if _contains() else "container"


def missing() -> str:
    """Why no errand can start on this computer (a :data:`WHY` code), or "". Blocking."""
    return blocked() or ("" if hq_browser_install.installed() else "missing")


def origins() -> list[str]:
    """The addresses this BattleLab is opened at: no website of HQ's is one of them."""
    from . import artifact_store

    return [u for u in (artifact_store.base_url(), artifact_store.connect_url()) if u]


def _python() -> tuple[str, list[str]]:
    """The interpreter for the inner check, and what must be mounted for it beside ``/usr``."""
    real = os.path.realpath(sys.executable)
    if real.startswith("/usr/"):
        return real, []
    base = os.path.realpath(sys.base_prefix)
    return real, ["--ro-bind", base, base]


def container_argv(run: Path, browser: Path) -> list[str]:
    """The container: what is mounted here is everything there is inside."""
    python, extra = _python()
    return [
        BWRAP,
        "--unshare-user", "--unshare-net", "--unshare-pid", "--unshare-ipc", "--unshare-uts",
        "--unshare-cgroup-try", "--die-with-parent", "--new-session", "--hostname", "browser",
        "--ro-bind", "/usr", "/usr",
        "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
        "--symlink", "usr/bin", "/bin",
        "--ro-bind-try", "/etc/fonts", "/etc/fonts",
        *extra,
        "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",  # noqa: S108 — the container's own
        "--ro-bind", str(browser), hq_browser_inner.BROWSER,
        "--ro-bind", str(hq_browser_inner.__file__), "/run/battlelab/inner.py",
        "--ro-bind", str(run / "proxy.sock"), hq_browser_inner.PROXY,
        "--clearenv", "--setenv", "HOME", "/tmp", "--setenv", "LANG", "C.UTF-8",  # noqa: S108
        "--remount-ro", "/", "--chdir", "/tmp",  # noqa: S108
        python, "-I", "/run/battlelab/inner.py",
    ]  # fmt: skip


def unit_argv(run_id: str, run: Path, browser: Path) -> list[str]:
    inner = container_argv(run, browser)
    for word in inner:
        hq_shell._systemd_word(word, "a path")
    return [
        hq_shell.SYSTEMD_RUN,
        "--user",
        "--pipe",
        "--wait",
        "--collect",
        "--quiet",
        "--service-type=exec",
        f"--description={brand.unit_label()} HQ browser",
        f"--unit={hq_shell.browser_unit(run_id)}",
        f"--slice={hq_shell.SLICE}",
        "--working-directory=/",
        f"--property=RuntimeMaxSec={ERRAND_S + hq_shell.UNIT_GRACE_S}",
        f"--property=MemoryMax={MEMORY_MAX_MIB}M",
        "--property=MemorySwapMax=0",
        f"--property=TasksMax={TASKS_MAX}",
        f"--property=CPUQuota={CPU_QUOTA}",
        "--property=KillMode=control-group",
        "--property=SendSIGKILL=yes",
        "--property=TimeoutStopSec=5",
        "--property=NoNewPrivileges=yes",
        "--property=Delegate=no",
        "--",
        *native_containment.literal_command(inner),
    ]


async def _spawn(argv: list[str]):
    return await asyncio.create_subprocess_exec(
        *argv,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=hq_shell.client_env(),
        close_fds=True,
        start_new_session=True,
    )


#: Test seam: starts the unit.
LAUNCH: Callable[[list[str]], Awaitable] = _spawn


def _outside() -> list[str]:
    """Paths that exist here and must not exist in the container."""
    from . import ask_store

    home = Path.home()
    paths = [ask_store.root(), home / ".ssh", home / ".bashrc", hq_shell._runtime_dir(),
             "/etc/passwd", "/var", "/run/systemd", "/run/dbus"]  # fmt: skip
    return [str(p) for p in paths if os.path.lexists(p)]


class _Canaries:
    """What the container must not reach, listening only while it checks."""

    def __init__(self) -> None:
        self.tcp = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.unix = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.name = f"battlelab-canary-{secrets.token_hex(8)}"
        try:
            self.tcp.bind(("127.0.0.1", 0))
            self.tcp.listen(1)
            self.unix.bind("\0" + self.name)
            self.unix.listen(1)
        except OSError:
            self.close()
            raise

    def settings(self) -> dict:
        return {
            "netns": os.readlink("/proc/self/ns/net"),
            "port": self.tcp.getsockname()[1],
            "abstract": self.name,
            "paths": _outside(),
        }

    def close(self) -> None:
        self.tcp.close()
        self.unix.close()


# ---- the control pipe ----------------------------------------------------------------------------


class _Pipe:
    """Chromium's control protocol over the unit's stdin and stdout: JSON, each ended by NUL."""

    def __init__(self, reader, writer, on_event: Callable[[str, dict], None]) -> None:
        self._reader, self._writer, self._on_event = reader, writer, on_event
        self._waiting: dict[int, asyncio.Future] = {}
        self._n = 0
        self.closed = asyncio.Event()

    async def call(self, method: str, params: dict | None = None, session: str = "") -> dict:
        """One command's result. ``Failed("gone")`` when the browser ended; `_Error` when the
        command did."""
        if self.closed.is_set():
            raise Failed("gone")
        self._n += 1
        n = self._n
        msg = {"id": n, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        done = self._waiting[n] = asyncio.get_running_loop().create_future()
        try:
            self._writer.write(json.dumps(msg).encode() + b"\0")
            await self._writer.drain()
            return await done
        except OSError:
            raise Failed("gone") from None
        finally:
            self._waiting.pop(n, None)

    async def run(self) -> None:
        """Read until the browser ends (or sends a message no page can need)."""
        buf = bytearray()
        try:
            while chunk := await self._reader.read(65536):
                start = len(buf)
                buf += chunk
                while (end := buf.find(b"\0", start)) >= 0:
                    raw, buf, start = bytes(buf[:end]), buf[end + 1 :], 0
                    self._message(json.loads(raw))
                if len(buf) > MESSAGE_MAX:
                    log.warning("hq browser: a message over the limit; the errand ends")
                    return
        except (OSError, ValueError):
            log.warning("hq browser: the control pipe broke", exc_info=True)
        finally:
            self.closed.set()
            for f in self._waiting.values():
                if not f.done():
                    f.set_exception(Failed("gone"))

    def _message(self, msg: dict) -> None:
        if "id" in msg:
            done = self._waiting.get(msg["id"])
            if done is None or done.done():
                return
            if "error" in msg:
                done.set_exception(_Error(str(msg["error"].get("message"))[:200]))
            else:
                done.set_result(msg.get("result") or {})
        elif isinstance(msg.get("method"), str):
            self._on_event(msg["method"], msg.get("params") or {})


class _Error(Exception):
    """Chromium refused a command."""


# ---- an errand -----------------------------------------------------------------------------------


@dataclass
class _Opening:
    """One opening of the top page: what it may do and what came of it."""

    #: Whether an address may be loaded as the top page: given to the errand by its caller.
    may: Callable[[str], bool]
    hops: int = 0
    host: str = ""
    failed: Failed | None = None
    file: File | None = None
    status: int = 0
    #: A step's: the host a form went to, what the page asked, the address of a tab it opened.
    sent: str = ""
    asked: list[str] = field(default_factory=list)
    tab: str = ""
    loaded: asyncio.Event = field(default_factory=asyncio.Event)
    #: Every input of a step went in.
    made: bool = False
    #: Where the page went next while the password was on it (`Errand._hold`).
    onward: str = ""


#: The one errand of the app (D: one at a time).
_ERRAND: Errand | None = None


#: What a page is read with. A constant: no tool runs a script HQ or a page wrote. It runs in a
#: world of its own, where the page's changes to the browser's functions don't exist.
_READ = (
    """((linksMax, textMax, controlsMax) => {
  // Nothing is cut here: the check for secrets needs whole words.
  const say = (s) => /\\S/.test(s || "") ? String(s) : "";
  const links = [], seen = new Set();
  for (const a of document.querySelectorAll("a[href], area[href]")) {
    if (links.length >= linksMax) break;
    let u;
    try { u = new URL(a.href, document.baseURI); } catch { continue; }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    if (a.getClientRects().length === 0) continue;
    const img = a.querySelector("img[alt]");
    const text = say(a.innerText) || say(a.getAttribute("aria-label")) || say(a.title)
      || say(img && img.alt);
    const key = u.href + "\\n" + text;
    if (seen.has(key) || u.href.length > 4000) continue;
    seen.add(key);
    links.push([text, u.href]);
  }
  // The controls, kept in this world of ours for the step that names one by its number (`_AIM`).
  const first = (...all) => all.map(say).find((s) => s) || "";
  const role = (el) => el.getAttribute("role") || "";
  const box = (el) =>
    el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  // A box or a dot is often hidden and its label drawn in its place.
  const face = (el) => box(el) ? el : [...(el.labels || [])].find(box);
  const kindOf = (el) => {
    const tag = el.localName, r = role(el);
    if (tag === "select") return el.multiple ? "" : "select";
    if (tag === "textarea") return "text";
    if (tag === "input") {
      const t = el.type;
      if (["hidden", "file"].includes(t)) return "";
      if (/^cc-/.test((el.autocomplete || "").split(" ").pop())) return "payment";
      if (["password", "checkbox", "radio"].includes(t)) return t;
      if (["submit", "button", "reset", "image"].includes(t)) return "button";
      const set = ["date", "month", "week", "time", "datetime-local", "color", "range"];
      return set.includes(t) ? t : "text";
    }
    if (el.isContentEditable && tag !== "a" && tag !== "button") return "text";
    if (["checkbox", "radio", "switch"].includes(r)) return r === "radio" ? r : "checkbox";
    // Any other link is opened by its address, not pressed.
    const link = tag === "a" && !r && !/^(#|javascript:)/i.test(el.getAttribute("href") || "");
    return link ? "" : "button";
  };
  const describe = (el) => {
    const kind = kindOf(el);
    const named = (el.getAttribute("aria-labelledby") || "").split(/\\s+/)
      .map((id) => id && document.getElementById(id)).filter(Boolean)
      .map((e) => e.innerText).join(" ");
    const inner = el.localName === "input" || el.localName === "select" || kind === "text"
      ? "" : el.innerText;
    const press = kind === "button" && el.localName === "input" ? el.value : "";
    const img = el.querySelector("img[alt]");
    const label = first(inner, press, el.getAttribute("aria-label"), named,
      el.labels && el.labels[0] && el.labels[0].innerText, el.getAttribute("placeholder"),
      el.title, el.alt, img && img.alt, el.getAttribute("name"));
    let value = "", options = [];
    if (kind === "select") {
      options = [...el.options].map((o) => say(o.label));
      value = el.selectedIndex < 0 ? "" : options[el.selectedIndex];
    } else if (kind === "checkbox" || kind === "radio") {
      value = (el.localName === "input" ? el.checked : el.getAttribute("aria-checked") === "true")
        ? "on" : "off";
    } else if (!["button", "password", "payment"].includes(kind)) {
      value = say(["input", "textarea"].includes(el.localName) ? el.value : el.innerText);
    }
    return {kind, label, value, options};
  };
  const els = [], controls = [];
  for (const el of document.querySelectorAll("button, input, select, textarea, summary, a[href], "
      + "[role=button], [role=tab], [role=menuitem], [role=option], [role=checkbox], [role=radio], "
      + "[role=switch], [contenteditable=''], [contenteditable=true]")) {
    if (els.length >= controlsMax) break;
    if (!kindOf(el) || !face(el)) continue;
    if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
    els.push(el);
    controls.push(describe(el));
  }
  globalThis.battlelab = {els, describe, face};
  const root = document.body || document.documentElement;
  const text = root ? (root.innerText ?? root.textContent ?? "") : "";
  const title = say(document.title);
  const size = links.reduce((n, [t]) => n + t.length, text.length + title.length)
    + controls.reduce((n, c) => n + c.label.length + c.value.length + c.options.join("").length, 0);
  if (size > textMax) return {url: location.href, tooLong: true};
  return {url: location.href, title, text, links, controls};
})"""
    + f"({LINKS_MAX}, {TEXT_MAX}, {CONTROLS_MAX})"
)
#: What shows words that can't be read from the page: another document, or drawn dots. (An ordinary
#: image is shown: like a changed spelling, words inside one are not recognised.)
_UNREAD = frozenset(
    {"IFRAME", "FRAME", "FENCEDFRAME", "OBJECT", "EMBED", "CANVAS", "VIDEO", "PORTAL"}
)
#: Hides them for a picture. False: the page is too large to be looked through.
_HIDE = (
    """((names, most) => {
  const found = [], todo = [document];
  let size = document.documentElement.outerHTML.length;
  while (todo.length) {
    for (const el of todo.pop().querySelectorAll("*")) {
      if (names.includes(el.localName)) found.push([el, el.getAttribute("style")]);
      if (el.shadowRoot) { todo.push(el.shadowRoot); size += el.shadowRoot.innerHTML.length; }
    }
  }
  if (size > most) return false;
  for (const [el] of found) el.style.setProperty("visibility", "hidden", "important");
  globalThis.battlelabHidden = found;
  return true;
})"""
    + f"({json.dumps(sorted(n.lower() for n in _UNREAD))}, {PICTURE_PAGE_MAX})"
)
_UNHIDE = """(() => {
  for (const [el, style] of globalThis.battlelabHidden || [])
    style === null ? el.removeAttribute("style") : el.setAttribute("style", style);
  delete globalThis.battlelabHidden;
})()"""
#: Finds the control a step names, only if it is still what was shown, and makes it ready: where to
#: click, or the field with its old text selected. A list, a date and their like are set here, with
#: the events a person's hand would cause. A tab it would open is opened in this one instead.
_AIM = """function (n, kind, label, how, text, option) {
  const b = globalThis.battlelab, el = b && b.els[n - 1];
  const face = el && el.isConnected && !el.disabled && b.face(el);
  const now = face && b.describe(el);
  if (!now || now.kind !== kind || now.label !== label) return {why: "changed"};
  for (const e of [el, el.closest("a"), el.form]) if (e && e.target) e.target = "_self";
  if (el.formTarget) el.formTarget = "_self";
  const told = () => {
    for (const t of ["input", "change"]) el.dispatchEvent(new Event(t, {bubbles: true}));
    return {done: true};
  };
  face.scrollIntoView({block: "center", inline: "center", behavior: "instant"});
  if (how === "choose") {
    if (now.options[option] !== text) return {why: "changed"};
    if (el.options[option].disabled) return {why: "value"};
    el.selectedIndex = option;
    return told();
  }
  if (how === "type") {
    if (kind !== "text") {
      // A value it doesn't take would empty the field, so a copy is asked first.
      const copy = el.cloneNode();
      copy.value = text;
      if (copy.value !== text) return {why: "value"};
    }
    el.focus();
    if (kind !== "text") {
      el.value = text;
      return told();
    }
    if (document.activeElement !== el || el.readOnly) return {why: "focus"};
    if (el.select) el.select(); else getSelection().selectAllChildren(el);
    return {ready: true};
  }
  const r = [...face.getClientRects()].find((q) => q.width > 0 && q.height > 0);
  if (!r) return {why: "changed"};
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  let hit = document.elementFromPoint(x, y);
  if (!hit || !(face.contains(hit) || [...(el.labels || [])].some((l) => l.contains(hit))))
    return {why: "covered"};
  return {x, y};
}"""
#: Fills what was saved for a website into the control a step names, only on a page of the origin
#: it was saved for, and a password only into a password field whose form sends it there. Set in one
#: go, with the events typing ends with: a page can't move the cursor elsewhere in between.
_FILL = """function (n, kind, label, value, origin, secret) {
  const b = globalThis.battlelab, el = b && b.els[n - 1];
  const now = el && el.isConnected && !el.disabled && b.face(el) && b.describe(el);
  if (!now || now.kind !== kind || now.label !== label) return {why: "changed"};
  if (location.origin !== origin || window.top !== window) return {why: "form"};
  if (kind !== (secret ? "password" : "text")) return {why: "value"};
  if (el.localName !== "input" || el.readOnly) return {why: "focus"};
  const f = el.form;
  if (secret && f) {
    // By attribute: a field named "action" would hide the form's own.
    const to = (node, name) =>
      new URL(node.getAttribute(name) || location.href, document.baseURI).origin === origin;
    const ways = [...document.querySelectorAll("button, input")].filter((e) => e.form === f);
    try {
      if (!to(f, "action")
          || ways.some((e) => e.hasAttribute("formaction") && !to(e, "formaction")))
        return {why: "form"};
    } catch { return {why: "form"}; }
  }
  el.focus();
  el.value = value;
  if (el.value !== value) { el.value = ""; return {why: "value"}; }
  for (const t of ["input", "change"]) el.dispatchEvent(new Event(t, {bubbles: true}));
  return {done: true};
}"""
_LENGTH = "(document.body && document.body.innerText || '').length"


class Errand:
    """One browser, from its start to its end. ``owner``: ``(cid, turn_id)``."""

    def __init__(self, owner: tuple[str, str]) -> None:
        self.owner = owner
        self.run_id = secrets.token_hex(16)
        self.began = time.monotonic()
        self.url = ""
        self.proxy: hq_web_proxy.Proxy | None = None
        self._run: Path | None = None
        self._proc = None
        self._pipe: _Pipe | None = None
        self._session = ""
        self._frame = ""
        self._opening: _Opening | None = None
        self._world = 0  # the page as it was read last (`_AIM`)
        self._status = 0
        self._wanted = ""  # where the page wanted to go while no call was running
        self._tasks: set[asyncio.Task] = set()
        self._at: dict[str, asyncio.Event] = {k: asyncio.Event() for k in ("checked", "sandboxed")}
        self._failed = ""
        self._ended = asyncio.Event()
        self._closing: asyncio.Task | None = None
        self._deadline: asyncio.TimerHandle | None = None
        self.over = False  # its time is up
        self.site = ""  # the saved website it signs in to (`ask_web`), and stays on
        self._held = ""  # the origin of the page the saved password is on
        self._leaving: asyncio.TimerHandle | None = None  # that page is gone, its hold not yet
        self._lock = asyncio.Lock()

    @property
    def closed(self) -> bool:
        return self._closing is not None

    def _task(self, coro) -> asyncio.Task:
        t = asyncio.ensure_future(coro)
        self._tasks.add(t)
        t.add_done_callback(self._tasks.discard)
        return t

    # -- start and end --

    async def _start(self) -> None:
        from . import ptybridge

        run = self._run = ptybridge.runtime_dir() / f"web-{self.run_id[:12]}"
        await asyncio.to_thread(run.mkdir, 0o700)
        try:
            own = await hq_web_proxy.own(origins())
        except (OSError, ValueError):
            raise Failed("check") from None  # nobody knows what is at home
        self.proxy = hq_web_proxy.Proxy(own)
        await self.proxy.start(run / "proxy.sock")
        await hq_shell.PREPARE()
        canaries = await asyncio.to_thread(_Canaries)
        try:
            settings = await asyncio.to_thread(canaries.settings)
            settings |= {"binary": BINARY, "switches": list(SWITCHES)}
            argv = unit_argv(
                self.run_id, run, await asyncio.to_thread(hq_browser_install.folder().resolve)
            )
            launching = asyncio.ensure_future(LAUNCH(argv))
            try:
                self._proc = await asyncio.shield(launching)
            except asyncio.CancelledError:
                # Stopped while the unit was being created: its client is needed to end it.
                with contextlib.suppress(Exception):
                    self._proc = await launching
                raise
            self._proc.stdin.write(json.dumps(settings).encode() + b"\0")
            await self._proc.stdin.drain()
            self._task(self._statuses())
            await self._until(self._at["checked"])
        finally:
            canaries.close()
        self._pipe = _Pipe(self._proc.stdout, self._proc.stdin, self._event)
        self._task(self._read_pipe())
        await self._until(self._at["sandboxed"])
        await self._attach()

    async def _until(self, event: asyncio.Event) -> None:
        """Wait for one of the inner check's reports, or for the unit's end."""
        waits = [asyncio.ensure_future(e.wait()) for e in (event, self._ended)]
        try:
            await asyncio.wait(waits, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for w in waits:
                w.cancel()
        if self._failed:
            raise Failed("sandbox" if self._failed == "sandbox" else "check")
        if not event.is_set():
            raise Failed("container" if not self._at["checked"].is_set() else "start")

    async def _statuses(self) -> None:
        """The inner check's reports. Anything else on stderr is bwrap's or systemd's own words."""
        try:
            while line := await self._proc.stderr.readline():
                try:
                    said = json.loads(line)
                except ValueError:
                    log.warning("hq browser: %s", line.decode("utf-8", "replace").strip()[:300])
                    continue
                if not isinstance(said, dict):
                    continue
                if said.get("failed"):
                    self._failed = str(said["failed"])[:80]
                    log.warning("hq browser: the start check failed (%s)", self._failed)
                    return
                if said.get("at") in self._at:
                    self._at[said["at"]].set()
        except (OSError, ValueError):
            pass
        finally:
            self._ended.set()

    async def _read_pipe(self) -> None:
        await self._pipe.run()
        self._ended.set()
        if self._opening is not None:
            self._opening.loaded.set()

    async def _attach(self) -> None:
        got = await self._pipe.call("Target.getTargets")
        page = next((t for t in got["targetInfos"] if t["type"] == "page"), None)
        if page is None:
            raise Failed("start")
        self._frame = page["targetId"]
        got = await self._pipe.call(
            "Target.attachToTarget", {"targetId": self._frame, "flatten": True}
        )
        self._session = got["sessionId"]
        await self._pipe.call("Browser.setDownloadBehavior", {"behavior": "deny"})
        # A tab a page opens waits before its first request, and is closed without one (`_no_tab`).
        await self._pipe.call(
            "Target.setAutoAttach",
            {"autoAttach": True, "waitForDebuggerOnStart": True, "flatten": True,
             "filter": [{"type": "page"}]},
        )  # fmt: skip
        await self._page("Page.enable")
        await self._watch()

    async def _watch(self) -> None:
        """Which requests wait for :meth:`_paused`: documents, and while the password is on the page
        every one the page makes."""
        kinds = [{"resourceType": "Document"}, *([{}] if self._held else [])]
        patterns = [
            *({**k, "requestStage": "Request"} for k in kinds),
            {"resourceType": "Document", "requestStage": "Response"},
        ]
        await self._page("Fetch.enable", {"patterns": patterns})

    async def _hold(self, origin: str) -> None:
        """The saved password is about to be on the page: until the page is replaced, nothing but
        ``origin`` is reached. The proxy ends every other connection, whoever opened it (a frame, a
        worker); requests of the page itself are stopped here, those it leaves behind included."""
        self._stay()
        self._held = origin
        self.proxy.hold(urlsplit(origin).hostname)
        try:
            await self._watch()
        except _Error:
            raise Failed("stuck") from None  # and the hold stays

    def _stay(self) -> None:
        if self._leaving is not None:
            self._leaving.cancel()
            self._leaving = None

    def _left(self) -> None:
        """Another document took the place of the page the password is on. What the old one sends as
        it goes is stopped like the rest, so the hold ends a little later."""
        if self._held and self._leaving is None:
            loop = asyncio.get_running_loop()
            self._leaving = loop.call_later(LEAVE_S, self._release)

    def _release(self) -> None:
        """The page the password was on is gone, or never got it."""
        self._stay()
        if self._held:
            self._held = ""
            self.proxy.release()
            self._task(self._quiet_watch())

    async def _quiet_watch(self) -> None:
        with contextlib.suppress(Failed, _Error):
            await self._watch()

    @property
    def held(self) -> bool:
        """Whether the page the saved password was filled into is still there, or only just left."""
        return bool(self._held)

    async def _page(self, method: str, params: dict | None = None) -> dict:
        return await self._pipe.call(method, params, self._session)

    async def close(self) -> None:
        """End it: the unit with everything in it, the proxy, the socket's folder. Idempotent; a
        second caller waits for the same end. A cancelled caller doesn't stop it."""
        if self._closing is None:
            self._closing = asyncio.ensure_future(self._close())
        await asyncio.shield(self._closing)

    async def _close(self) -> None:
        global _ERRAND
        try:
            self._stay()
            if self._deadline is not None:
                self._deadline.cancel()
            if self._opening is not None:
                self._opening.loaded.set()
            if self._proc is not None:
                with contextlib.suppress(Exception):
                    await hq_shell._halt(hq_shell.browser_unit(self.run_id), self._proc)
            if self.proxy is not None:
                with contextlib.suppress(Exception):
                    await self.proxy.close()
            for t in list(self._tasks):
                t.cancel()
            await asyncio.gather(*self._tasks, return_exceptions=True)
            if self._run is not None:
                await asyncio.to_thread(shutil.rmtree, self._run, True)
        finally:
            if _ERRAND is self:
                _ERRAND = None

    def _expire(self) -> None:
        self.over = True
        self._closing = self._closing or asyncio.ensure_future(self._close())

    # -- what the browser reports --

    def _event(self, method: str, p: dict) -> None:
        if method == "Fetch.requestPaused":
            self._task(self._paused(p))
        elif method == "Page.loadEventFired" and self._opening is not None:
            self._opening.loaded.set()
        elif method == "Page.frameNavigated":
            # Only for a new document; a page that changes its own address stays the same one.
            if (p.get("frame") or {}).get("id") == self._frame:
                self._left()
        elif method == "Page.javascriptDialogOpening":
            # Nobody answers a page's question. Leaving a page is the one "yes".
            ok = p.get("type") == "beforeunload"
            if not ok and self._opening is not None and len(self._opening.asked) < 5:
                self._opening.asked.append(str(p.get("message") or "")[:TEXT_MAX])
            self._task(self._quiet("Page.handleJavaScriptDialog", {"accept": ok}, self._session))
        elif method == "Page.windowOpen":
            if self._opening is not None and not self._opening.tab:
                self._opening.tab = str(p.get("url") or "")
        elif method == "Target.attachedToTarget":
            info = p.get("targetInfo") or {}
            if info.get("type") == "page" and info.get("targetId") != self._frame:
                self._task(self._no_tab(info["targetId"], p["sessionId"]))

    async def _no_tab(self, target: str, session: str) -> None:
        """Close a tab a page opened. It waits, and the page that opened it hangs with it unless it
        goes on first: so its requests are held, then it goes on, then it ends. A tab with a process
        of its own never says that it went on, so that answer is not waited for long."""
        with contextlib.suppress(Failed, _Error, TimeoutError):
            await self._pipe.call("Fetch.enable", {}, session)
            go_on = self._pipe.call("Runtime.runIfWaitingForDebugger", {}, session)
            await asyncio.wait_for(go_on, TAB_S)
        await self._quiet("Target.closeTarget", {"targetId": target})

    async def _quiet(self, method: str, params: dict, session: str = "") -> None:
        with contextlib.suppress(Failed, _Error):
            await self._pipe.call(method, params, session)

    async def _paused(self, p: dict) -> None:
        """A document is about to be asked for, or was answered. The top page's go through the
        opening's rule; a frame's go on (the proxy decides where to), but bring no file."""
        rid = p["requestId"]
        answered = "responseStatusCode" in p or "responseErrorReason" in p
        top = p.get("frameId") == self._frame
        opening = self._opening
        try:
            document = p.get("resourceType") == "Document"
            if self._held and not (top and document) and not self._home(p["request"]["url"]):
                await self._page(
                    "Fetch.failRequest", {"requestId": rid, "errorReason": "BlockedByClient"}
                )
                return
            if not document:
                await self._page("Fetch.continueRequest", {"requestId": rid})
                return
            if top and not answered:
                why = await self._may_load(opening, p["request"])
                if why is not None:
                    onward = opening is not None and opening.onward
                    if opening is not None and opening.failed is None and not onward:
                        opening.failed = why
                        opening.loaded.set()
                    # Between two calls the open page stays: "aborted" shows no error page.
                    reason = "Aborted" if opening is None or onward else "BlockedByClient"
                    await self._page("Fetch.failRequest", {"requestId": rid, "errorReason": reason})
                    return
            elif top and opening is not None and "responseStatusCode" in p:
                headers = {h["name"].lower(): h["value"] for h in p.get("responseHeaders") or []}
                status = int(p["responseStatusCode"])
                if not (300 <= status < 400 and "location" in headers):
                    opening.status = status
                    if status < 400 and _is_file(headers):
                        await self._take(opening, rid, p["request"]["url"], headers)
                        return
            await self._page("Fetch.continueRequest", {"requestId": rid})
        except (Failed, _Error):
            pass  # the request or the browser is gone

    def _home(self, url: str) -> bool:
        """Whether ``url`` is on the origin the password is held for."""
        try:
            p = urlsplit(url)
            port = p.port or 443
        except ValueError:
            return False
        if p.scheme in ("data", "blob"):
            return True  # leads nowhere
        host = (p.hostname or "").rstrip(".").lower()
        return p.scheme == "https" and port == 443 and f"https://{host}" == self._held

    async def _may_load(self, opening: _Opening | None, request: dict) -> Failed | None:
        url = str(request.get("url") or "")
        if opening is None and request.get("method") == "GET":
            self._wanted = url
        if opening is None or opening.failed or opening.file:
            return Failed("elsewhere", url)
        opening.hops += 1
        if opening.hops > HOPS_MAX:
            return Failed("redirects")
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https"):
            return Failed("address")
        opening.host = parts.hostname or ""
        opening.status = 0
        try:
            ok = await asyncio.to_thread(opening.may, url)
        except Failed as e:
            return e
        except Exception:  # noqa: BLE001 — a rule that can't answer is a no
            log.warning("hq browser: the rule for an address failed", exc_info=True)
            return Failed("address")
        # The opening may have ended, or failed on another address, while the rule was asked.
        if not ok or self._opening is not opening or opening.failed or opening.file:
            return Failed("elsewhere", url)
        if self._held and (request.get("method") == "GET" or not self._home(url)):
            # What the page sends goes nowhere else (a redirect can pass a form on). A plain address
            # waits: the page goes first, then the address is opened afresh (`_onward`).
            if request.get("method") != "GET":
                return Failed("held", url)
            opening.onward = url
            opening.loaded.set()
            return Failed("held", url)
        if request.get("method") != "GET":
            opening.sent = opening.host
        return None

    async def _take(self, opening: _Opening, rid: str, url: str, headers: dict) -> None:
        """Read a file off the answer, up to what a conversation takes, and end the request."""
        cap = ask_attachments.MAX_FILE_BYTES
        body = bytearray()
        try:
            if headers.get("content-length", "").isdigit() and int(headers["content-length"]) > cap:
                raise Failed("too_large")
            got = await self._page("Fetch.takeResponseBodyAsStream", {"requestId": rid})
            while True:
                piece = await self._page("IO.read", {"handle": got["stream"], "size": _FILE_CHUNK})
                data = piece.get("data") or ""
                body += base64.b64decode(data) if piece.get("base64Encoded") else data.encode()
                if len(body) > cap:
                    raise Failed("too_large")
                if piece.get("eof"):
                    break
            opening.file = File(_file_name(url, headers), bytes(body), url)
        except Failed as e:
            opening.failed = e
        except (_Error, binascii.Error):
            opening.failed = Failed("file")
        finally:
            opening.loaded.set()
            await self._quiet(
                "Fetch.failRequest", {"requestId": rid, "errorReason": "Aborted"}, self._session
            )

    # -- opening --

    async def open(self, url: str, may: Callable[[str], bool]) -> Page | File:
        """Open ``url`` as the top page and read it, or take the file it delivers. ``may`` is asked
        for every address on the way, the first included, before it is requested; it may block, and
        may raise :class:`Failed` to say why not. Raises :class:`Failed`."""
        if urlsplit(url).scheme not in ("http", "https"):
            raise Failed("address")
        async with self._call(may) as opening:
            return await self._timed(self._open(url, opening))

    async def look(self, may: Callable[[str], bool]) -> Page | File:
        """Read the open page as it is now, or go where it wanted to go since it was read (``may``
        is asked, as in :meth:`open`)."""
        async with self._call(may) as opening:
            if self._wanted:
                return await self._timed(self._open(self._wanted, opening))
            return await self._timed(self._seen(opening))

    async def act(
        self, step: Step, may: Callable[[str], bool], admit: Callable[[], None]
    ) -> Outcome:
        """Make ``step`` on the open page. ``admit`` (blocking) is asked right before it, and what
        it raises comes out. Raises :class:`Failed` when nothing was done; from then on whatever
        happens is an :class:`Outcome`, because the step can't be taken back."""
        async with self._call(may) as opening:
            if not self._world:
                raise Failed("changed")
            await asyncio.to_thread(admit)
            control = step.control
            got, why = None, None
            there = self._held and self._leaving is None  # from an earlier step
            if step.secret:
                await self._hold(step.origin)  # before the page has it
            try:
                # From here on only the page's own answer says that nothing was done: `_AIM` sets
                # lists and dates itself, and the page may act on that before the answer is lost.
                if step.how == "fill":
                    aim = await self._aim(
                        _FILL, step.n, control.kind, control.label, step.text, step.origin,
                        step.secret,
                    )  # fmt: skip
                else:
                    aim = await self._aim(
                        _AIM, step.n, control.kind, control.label, step.how, step.text, step.option
                    )
                if "why" not in aim:
                    got = await self._timed(self._made(step, aim, opening))
            except Failed as e:
                why = Failed("time") if self.over else e
            except Exception:  # noqa: BLE001 — the same: nobody knows what the page did
                log.warning("hq browser: a step broke off", exc_info=True)
                why = Failed("stuck")
            else:
                if "why" in aim:
                    if step.secret and not there:
                        self._left()  # the page did not get it
                    raise Failed(aim["why"] if aim["why"] in WHY else "changed")
            return Outcome(got, why, opening.sent, tuple(opening.asked), opening.made)

    @contextlib.asynccontextmanager
    async def _call(self, may: Callable[[str], bool]):
        """One call on the top page: alone, with its rule for every address on the way."""
        async with self._lock:
            if self.over:
                raise Failed("time")
            if self.closed or self._pipe is None or self._pipe.closed.is_set():
                raise Failed("gone")
            opening = self._opening = _Opening(may)
            try:
                yield opening
            except Failed as e:
                raise (Failed("time") if self.over else e) from None
            finally:
                self._opening = None

    @staticmethod
    async def _timed(coro):
        try:
            return await asyncio.wait_for(coro, PAGE_S + 15)
        except TimeoutError:
            raise Failed("stuck") from None

    async def _aim(self, script: str, *args) -> dict:
        """The answer of `_AIM` or `_FILL`. ``{"why"}``: nothing was done. Raises when there is
        none."""
        try:
            got = await asyncio.wait_for(
                self._page(
                    "Runtime.callFunctionOn",
                    {"functionDeclaration": script, "executionContextId": self._world,
                     "arguments": [{"value": a} for a in args], "returnByValue": True},
                ),
                10,
            )  # fmt: skip
        except _Error as e:
            if "Cannot find context" in str(e):
                return {"why": "changed"}  # another page is there now: it did not run
            raise Failed("stuck") from None
        except TimeoutError:
            raise Failed("stuck") from None
        value = (got.get("result") or {}).get("value")
        if "exceptionDetails" in got or not isinstance(value, dict):
            raise Failed("stuck")
        return value

    async def _made(self, step: Step, aim: dict, opening: _Opening) -> Page | File:
        """The hand's part of the step, then what the page made of it."""
        try:
            if "x" in aim:
                at = {"x": aim["x"], "y": aim["y"], "button": "left", "clickCount": 1}
                await self._page("Input.dispatchMouseEvent", {**at, "type": "mouseMoved"})
                await self._page("Input.dispatchMouseEvent", {**at, "type": "mousePressed"})
                await self._page("Input.dispatchMouseEvent", {**at, "type": "mouseReleased"})
            elif aim.get("ready"):
                if step.text:
                    await self._page("Input.insertText", {"text": step.text})
                else:
                    await self._key("Backspace", 8)
            if step.enter:
                await self._key("Enter", 13, "\r")
        except _Error:
            raise Failed("stuck") from None
        opening.made = True
        until = time.monotonic() + REACT_S
        while time.monotonic() < until and not (
            opening.hops or opening.tab or opening.file or opening.failed
        ):
            await asyncio.sleep(0.1)
        if opening.tab and not opening.hops and urlsplit(opening.tab).scheme in ("http", "https"):
            return await self._open(opening.tab, opening)
        if opening.hops:
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(opening.loaded.wait(), PAGE_S)
        if opening.onward:
            return await self._onward(opening)
        return await self._seen(opening)

    async def _onward(self, opening: _Opening) -> Page | File:
        """Go where the page with the password on it led, once that page is gone."""
        url, opening.onward = opening.onward, ""
        opening.loaded.clear()
        await self._page("Page.navigate", {"url": "about:blank"})
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(opening.loaded.wait(), 5)
        if self._held:
            if self._leaving is None:
                raise Failed("stuck")
            await asyncio.sleep(LEAVE_S)
            self._release()
        opening.loaded.clear()
        return await self._open(url, opening)

    async def _key(self, name: str, code: int, text: str = "") -> None:
        key = {"key": name, "code": name, "windowsVirtualKeyCode": code}
        down = {"type": "keyDown", "text": text} if text else {"type": "rawKeyDown"}
        await self._page("Input.dispatchKeyEvent", {**key, **down})
        await self._page("Input.dispatchKeyEvent", {**key, "type": "keyUp"})

    async def _open(self, url: str, opening: _Opening) -> Page | File:
        until = time.monotonic() + PAGE_S
        going = self._task(self._page("Page.navigate", {"url": url}))
        await asyncio.wait({going}, timeout=PAGE_S)
        if not going.done():
            going.cancel()
            self._raise(opening)
            await self._quiet("Page.stopLoading", {}, self._session)
            raise Failed("slow")
        self._raise(opening)
        if opening.onward:
            return await self._onward(opening)
        if opening.file is not None:
            self.url = opening.file.url
            return opening.file
        try:
            said = going.result().get("errorText")
        except _Error:
            raise Failed("address") from None
        if said:
            raise Failed("certificate" if "ERR_CERT_" in said else "unreachable")
        # A page that never finishes loading is read as far as it came.
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(opening.loaded.wait(), max(1.0, until - time.monotonic()))
        return await self._seen(opening)

    async def _seen(self, opening: _Opening) -> Page | File:
        """The page as it is once it stays the same, or the file it delivered."""
        await self._settle(opening)
        self._raise(opening)
        if opening.file is not None:
            self.url = opening.file.url
            return opening.file
        self._world, self._wanted = 0, ""
        self._status = opening.status or self._status
        got = await self._evaluate(_READ, keep=True)
        if not isinstance(got, dict) or urlsplit(str(got.get("url"))).scheme not in (
            "http",
            "https",
        ):
            raise Failed("unreachable")
        self.url = got["url"]
        if got.get("tooLong"):
            raise Failed("too_long")
        return Page(
            url=got["url"],
            title=got["title"],
            text=got["text"],
            links=tuple((t, u) for t, u in got["links"]),
            status=self._status,
            controls=tuple(
                Control(c["kind"], c["label"], c["value"], tuple(c["options"]))
                for c in got["controls"]
            ),
        )

    async def picture(self, clean: Callable[[str], bool]) -> bytes | None:
        """What the open page looks like, as a JPEG of the window, or None. For the Commander's eyes
        only (`ask_web`). ``clean`` (blocking) is asked for every text the page is made of, field
        values, generated text and shadow trees included, before and after the picture is taken.
        What holds words no one can read here (:data:`_UNREAD`) is hidden in it. In doubt: None."""
        async with self._lock:
            if self.closed or self._pipe is None or self._pipe.closed.is_set() or self._held:
                return None
            try:
                return await asyncio.wait_for(self._picture(clean), PICTURE_S)
            except Exception:  # noqa: BLE001 — no picture, and the errand goes on
                return None

    async def _picture(self, clean: Callable[[str], bool]) -> bytes | None:
        if not await self._evaluate(_HIDE):
            return None
        try:
            if not await self._readable(clean):
                return None
            got = await self._page("Page.captureScreenshot", {"format": "jpeg", "quality": 70})
            if not await self._readable(clean):
                return None
        finally:
            await self._evaluate(_UNHIDE)
        body = base64.b64decode(got["data"])
        return body if body.startswith(b"\xff\xd8\xff") and len(body) <= PICTURE_MAX else None

    async def _readable(self, clean: Callable[[str], bool]) -> bool:
        """Whether all that is drawn now can be read here, and is clean."""
        got = await self._page("DOMSnapshot.captureSnapshot", {"computedStyles": ["visibility"]})
        # The first document is the page. Any other belongs to a frame, which is hidden.
        page, names = got["documents"][0], got["strings"]
        layout, nodes = page["layout"], page["nodes"]["nodeName"]
        for at, style in zip(layout["nodeIndex"], layout["styles"], strict=True):
            if names[nodes[at]].upper() in _UNREAD and names[style[0]] != "hidden":
                return False
        # What is drawn, in one go (a word can be made of several pieces), then every text the page
        # is made of: a field's value and hint are not among what is drawn.
        drawn = "".join(names[t] for t in layout["text"] if t >= 0)
        return await asyncio.to_thread(lambda: clean(drawn) and clean("\n".join(names)))

    def _raise(self, opening: _Opening) -> None:
        if self._pipe.closed.is_set():
            raise Failed("gone")
        if opening.failed is not None:
            raise opening.failed
        # The proxy's own reason, for the last address on the way.
        if opening.file is None and opening.status in (0, 403, 502, 503) and self.proxy is not None:
            code = self.proxy.refused.get(opening.host)
            if code:
                raise Failed(code)

    async def _settle(self, opening: _Opening) -> None:
        """Give a page that builds itself a moment: until its text stays the same, at most 5 s."""
        last, same = -1, 0
        for _ in range(12):
            if opening.failed or opening.file or self._pipe.closed.is_set():
                return
            n = await self._evaluate(_LENGTH)
            same = same + 1 if n == last and n else 0
            if same >= 2:
                return
            last = n
            await asyncio.sleep(0.4)

    async def _evaluate(self, script: str, keep: bool = False):
        """Run one of this module's constants in the page, in a world of its own."""
        for _ in range(3):
            try:
                world = await self._page(
                    "Page.createIsolatedWorld", {"frameId": self._frame, "worldName": "battlelab"}
                )
                got = await self._page(
                    "Runtime.evaluate",
                    {"expression": script, "contextId": world["executionContextId"],
                     "returnByValue": True, "timeout": 8000},
                )  # fmt: skip
                if "exceptionDetails" not in got:
                    if keep:
                        self._world = world["executionContextId"]
                    return got["result"].get("value")
            except _Error:
                pass  # the page moved on under it: once more, in the new one
            await asyncio.sleep(0.2)
        raise Failed("stuck")


def _is_file(headers: dict[str, str]) -> bool:
    kind = headers.get("content-type", "").split(";", 1)[0].strip().lower()
    attached = headers.get("content-disposition", "").strip().lower().startswith("attachment")
    return attached or kind not in PAGE_TYPES


def _file_name(url: str, headers: dict[str, str]) -> str:
    """The name the website gives its file, else the address's last part. Only a display name:
    `ask_attachments.clean_name` makes it one."""
    named = ""
    with contextlib.suppress(Exception):
        msg = Message()
        msg["Content-Disposition"] = headers.get("content-disposition", "")
        named = msg.get_filename() or ""
    return named or unquote(urlsplit(url).path.rsplit("/", 1)[-1]) or "file"


def running() -> Errand | None:
    """The app's one errand, if there is one."""
    return _ERRAND


async def close_running() -> None:
    """End the errand that runs, whoever's it is: websites were switched off."""
    if _ERRAND is not None:
        await _ERRAND.close()


async def start(owner: tuple[str, str]) -> Errand:
    """Start the app's one browser for ``owner``. Raises :class:`Failed`; nothing is left then."""
    global _ERRAND
    if not APPROVED:
        raise Failed("missing")
    if _ERRAND is not None:
        raise Failed("busy")
    errand = _ERRAND = Errand(owner)  # in this same step: two callers can't both have it
    try:
        why = await asyncio.to_thread(missing)
        if why:
            raise Failed(why)
        errand._deadline = asyncio.get_running_loop().call_later(ERRAND_S, errand._expire)
        try:
            await asyncio.wait_for(errand._start(), START_S)
        except (TimeoutError, OSError, _Error, hq_shell.Refused):
            log.warning("hq browser: it did not start", exc_info=True)
            raise Failed("start") from None
    except BaseException:
        await errand.close()
        raise
    return errand
