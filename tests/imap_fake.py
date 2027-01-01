"""A fake IMAP server for #2869's tests: real sockets on 127.0.0.1 and real TLS (`smtp_fake`'s
certificates). It records every command it was given, so a test can say what was never asked, and
can be told to misbehave."""

from __future__ import annotations

import base64
import re
import socket
import socketserver
import ssl
import threading
from pathlib import Path

from smtp_fake import NAME, make_certs

ACCOUNT = "hq@example.com"
PASSWORD = "app-password-123456"


class FakeIMAP:
    """``mode``: ``imaps`` (implicit TLS) or ``starttls``. ``boxes``: ``{wire name: {uid: raw
    message}}``. Knobs, all off by default:

    * ``offer_starttls`` / ``inject`` (bytes sent in the clear right after STARTTLS's OK);
    * ``login`` (False: LOGINDISABLED), ``plain`` (AUTH=PLAIN offered);
    * ``hang``: a verb it never answers; ``raw``: ``{verb: bytes}`` said instead of the answer.
    """

    def __init__(self, tmp: Path, *, mode: str = "imaps", name: str = NAME) -> None:
        self.ca, cert, key = make_certs(tmp, name)
        self.ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.ctx.load_cert_chain(cert, key)
        self.mode = mode
        self.offer_starttls = True
        self.inject = b""
        self.login = True
        self.plain = False
        self.password = PASSWORD
        self.boxes: dict[str, dict[int, bytes]] = {"INBOX": {}}
        self.validity: dict[str, int] = {}
        self.noselect: set[str] = set()
        self.uses: dict[str, str] = {}  # {folder: the server's own mark, as "\\Junk"}
        self.extended = True  # marks are said only when they are asked for
        self.closed: set[str] = set()  # listed, and refused when opened
        self.silent: set[str] = set()  # listed, and never answered for
        self.hang: str | None = None
        self.raw: dict[str, bytes] = {}
        self.commands: list[str] = []
        self.auths: list[tuple[str, str]] = []
        self.release = threading.Event()
        fake = self

        class Handler(socketserver.BaseRequestHandler):
            def handle(self) -> None:
                fake._serve(self.request)

        class Server(socketserver.ThreadingTCPServer):
            daemon_threads = True
            allow_reuse_address = True

        self.server = Server(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    @property
    def origin(self) -> str:
        return f"{'imaps' if self.mode == 'imaps' else 'imap'}://{NAME}:{self.port}"

    @property
    def verbs(self) -> set[str]:
        return {
            " ".join(c.split(" ")[: 2 if c.upper().startswith("UID ") else 1]).upper()
            for c in self.commands
        }

    def close(self) -> None:
        self.release.set()
        self.server.shutdown()
        self.server.server_close()

    # ---- the session ----

    def _serve(self, sock: socket.socket) -> None:
        try:
            self._session(sock)
        except (OSError, ValueError):
            pass
        finally:
            sock.close()

    def _session(self, sock: socket.socket) -> None:
        sock.settimeout(30)
        # Two small writes per answer: without this, each waits 40 ms for the client's ACK.
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        tls = self.mode == "imaps"
        if tls:
            sock = self.ctx.wrap_socket(sock, server_side=True)
        f = sock.makefile("rb")
        box = ""
        sock.sendall(b"* OK fake ready\r\n")
        while raw := f.readline(65536):
            line = raw.rstrip(b"\r\n")
            while m := re.search(rb"\{(\d+)\}$", line):  # a literal argument
                sock.sendall(b"+ go on\r\n")
                line = line[: m.start()] + b'"' + f.read(int(m.group(1))) + b'"'
                line += f.readline(65536).rstrip(b"\r\n")
            tag, _, rest = line.partition(b" ")
            text = rest.decode("utf-8", "replace")
            verb = text.split(" ")[0].upper()
            two = " ".join(text.split(" ")[:2]).upper()
            self.commands.append(verb if verb == "LOGIN" else text)
            if self.hang in (verb, two):
                self.release.wait(120)
                return
            said = self.raw.get(verb) or self.raw.get(two)
            if said is not None:
                sock.sendall(said.replace(b"TAG", tag))
                continue

            def ok(tag: bytes = tag, words: bytes = b"done", sock: socket.socket = sock) -> None:
                sock.sendall(tag + b" OK " + words + b"\r\n")

            def no(tag: bytes = tag, sock: socket.socket = sock) -> None:
                sock.sendall(tag + b" NO sorry\r\n")

            if verb == "CAPABILITY":
                caps = ["IMAP4rev1"]
                if self.auths and self.uses and self.extended:
                    caps += ["SPECIAL-USE", "LIST-EXTENDED"]
                if self.mode == "starttls" and not tls and self.offer_starttls:
                    caps.append("STARTTLS")
                if not self.login:
                    caps.append("LOGINDISABLED")
                if self.plain:
                    caps.append("AUTH=PLAIN")
                sock.sendall(f"* CAPABILITY {' '.join(caps)}\r\n".encode())
                ok()
            elif verb == "STARTTLS":
                sock.sendall(tag + b" OK go ahead\r\n" + self.inject)
                sock = self.ctx.wrap_socket(sock, server_side=True)
                tls = True
                f = sock.makefile("rb")
            elif verb == "LOGIN":
                m = re.fullmatch(r'LOGIN "(.*?)" "(.*)"', text)
                self.auths.append((m.group(1), m.group(2)))
                ok() if tls and self.auths[-1] == (ACCOUNT, self.password) else no()
            elif verb == "AUTHENTICATE":
                sock.sendall(b"+ \r\n")
                _, user, pw = base64.b64decode(f.readline().strip()).decode().split("\0")
                self.auths.append((user, pw))
                ok() if tls and (user, pw) == (ACCOUNT, self.password) else no()
            elif verb == "LIST":
                for name in self.boxes:
                    flag = b"\\Noselect" if name in self.noselect else b"\\HasNoChildren"
                    if name in self.uses and (not self.extended or "SPECIAL-USE" in text):
                        flag += b" " + self.uses[name].encode()
                    sock.sendall(b"* LIST (" + flag + b') "/" "' + name.encode() + b'"\r\n')
                ok()
            elif verb == "EXAMINE":
                box = re.fullmatch(r'EXAMINE "(.*)"', text).group(1)
                if box in self.silent:
                    self.release.wait(120)
                    return
                if box not in self.boxes or box in self.closed:
                    no()
                    continue
                sock.sendall(
                    b"* %d EXISTS\r\n* OK [UIDVALIDITY %d] valid\r\n"
                    % (len(self.boxes[box]), self.validity.get(box, 7))
                )
                ok(words=b"[READ-ONLY] done")
            elif two == "UID SEARCH":
                uids = self._find(self.boxes[box], text[len("UID SEARCH ") :])
                sock.sendall(b"* SEARCH" + b"".join(b" %d" % u for u in uids) + b"\r\n")
                ok()
            elif two == "UID FETCH":
                self._fetch(sock, self.boxes[box], text)
                ok()
            elif verb == "LOGOUT":
                sock.sendall(b"* BYE\r\n")
                ok()
                return
            else:
                sock.sendall(tag + b" BAD what\r\n")

    @staticmethod
    def _find(messages: dict[int, bytes], asked: str) -> list[int]:
        uids = sorted(messages)
        if m := re.fullmatch(r"(\d+):(\d+)", asked):
            return uids[int(m.group(1)) - 1 : int(m.group(2))]
        if m := re.fullmatch(r"UID (\d+):(\d+)", asked):
            return [u for u in uids if int(m.group(1)) <= u <= int(m.group(2))]
        if m := re.fullmatch(r"UID (\d+):\*", asked):
            # As RFC 3501 has it: `*` is the last message, so it is always in the range.
            return [u for u in uids if u >= int(m.group(1)) or u == uids[-1]]
        m = re.fullmatch(r'(?:CHARSET UTF-8 )?TEXT "(.*)"', asked)
        want = m.group(1).replace('\\"', '"').replace("\\\\", "\\").lower().encode()
        return [u for u in uids if want in messages[u].lower()]

    @staticmethod
    def _fetch(sock: socket.socket, messages: dict[int, bytes], text: str) -> None:
        uids = [int(u) for u in text.split(" ")[2].split(",")]
        for n, uid in enumerate(uids, 1):
            raw = messages.get(uid)
            if raw is None:
                continue
            head = b"* %d FETCH (UID %d" % (n, uid)
            if "RFC822.SIZE" in text:
                head += b" RFC822.SIZE %d" % len(raw)
            if "HEADER.FIELDS" in text:
                block = raw.split(b"\r\n\r\n")[0] + b"\r\n\r\n"
                head += b" BODY[HEADER.FIELDS (FROM TO SUBJECT DATE)] {%d}\r\n" % len(block) + block
            elif "BODY.PEEK[]" in text:
                head += b" BODY[] {%d}\r\n" % len(raw) + raw
            sock.sendall(head + b")\r\n")
