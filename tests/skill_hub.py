"""A stand-in for GitHub's public API and raw files (#2849): one repository from a dict of files,
served through `httpx.MockTransport`. Nothing here opens a socket."""

from __future__ import annotations

import hashlib
from urllib.parse import unquote

import httpx

from agent_sessions import skill_sources as src

PDF = (
    "---\nname: Fill a PDF\ndescription: >-\n  Fill in a PDF form\n  exactly as printed.\n"
    "license: MIT\nauthor: Acme\nplatforms: [linux, macos]\n"
    "prerequisites:\n  commands: [pdftk]\n  env_vars: [PDF_KEY]\n"
    "metadata:\n  hermes:\n    requires_toolsets: [terminal, browser]\n---\n"
    "Use `browser_exec` and `delegate_task`, then run `hermes doctor`.\n"
)
RECEIPT = (
    "---\nname: file-a-receipt\ndescription: File a receipt.\nlicense: Apache-2.0\n---\nDo it.\n"
)
FILES = {
    "README.md": "# not a skill\n",
    "skills/productivity/pdf-forms/SKILL.md": PDF,
    "skills/productivity/pdf-forms/scripts/fill.py": "print('fill')\n",
    "skills/productivity/pdf-forms/run": ("100755", "echo hi\n"),
    "skills/productivity/DESCRIPTION.md": "a category, not a skill\n",
    "optional-skills/finance/file-a-receipt/SKILL.md": RECEIPT,
    "optional-skills/finance/with-a-form/SKILL.md": RECEIPT.replace(
        "file-a-receipt", "with-a-form"
    ),
    "optional-skills/finance/with-a-form/form.pdf": b"%PDF\x00\x01",
}


def _streamed(r: httpx.Response) -> httpx.Response:
    """The same answer, not read yet: the reader takes a body in pieces."""
    return httpx.Response(r.status_code, headers=r.headers, stream=httpx.ByteStream(r.content))


class Hub:
    """``files`` is path → text, bytes or (mode, text). ``answers`` overrides a URL's answer:
    path → a response, or a list of responses used up one by one."""

    def __init__(self, files: dict | None = None):
        self.asked: list[httpx.Request] = []
        self.answers: dict[str, object] = {}
        self.push(files or FILES)

    def push(self, files: dict) -> str:
        self.blobs: dict[str, tuple[str, bytes]] = {}
        for path, value in files.items():
            mode, data = value if isinstance(value, tuple) else ("100644", value)
            self.blobs[path] = (mode, data.encode() if isinstance(data, str) else data)
        self.commit = hashlib.sha1(repr(sorted(self.blobs.items())).encode()).hexdigest()
        return self.commit

    def _tree(self, folder: str) -> list[dict]:
        out, dirs = [], set()
        for path, (mode, data) in self.blobs.items():
            if not path.startswith(f"{folder}/"):
                continue
            rel = path[len(folder) + 1 :]
            parts = rel.split("/")
            dirs |= {"/".join(parts[:n]) for n in range(1, len(parts))}
            out.append(
                {"path": rel, "mode": mode, "type": "blob", "sha": src.blob_id(data),
                 "size": len(data)}
            )  # fmt: skip
        return out + [
            {"path": d, "mode": "040000", "type": "tree", "sha": "0" * 40} for d in sorted(dirs)
        ]

    def _answer(self, request: httpx.Request) -> httpx.Response:
        host, path = request.headers["host"], unquote(request.url.path)
        repo = "/NousResearch/hermes-agent/"
        if host == "raw.githubusercontent.com":
            commit, _, name = path.removeprefix(repo).partition("/")
            if commit != self.commit or name not in self.blobs:
                return httpx.Response(404)
            return httpx.Response(200, content=self.blobs[name][1])
        assert host == "api.github.com", host
        rest = path.removeprefix(f"/repos{repo}")
        if rest == "commits/main":
            return httpx.Response(200, json={"sha": self.commit})
        tops = {p.split("/")[0] for p in self.blobs if "/" in p}
        ids = {t: hashlib.sha1(f"{self.commit}{t}".encode()).hexdigest() for t in tops}
        sha = rest.removeprefix("git/trees/")
        if sha == self.commit:
            tree = [{"path": t, "mode": "040000", "type": "tree", "sha": i} for t, i in ids.items()]
        else:
            tree = self._tree(next(t for t, i in ids.items() if i == sha))
        return httpx.Response(200, json={"sha": sha, "tree": tree, "truncated": False})

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        self.asked.append(request)
        for part, answer in self.answers.items():
            if part in unquote(str(request.url)):
                if isinstance(answer, list):
                    if not answer:
                        continue
                    answer = answer.pop(0)
                if isinstance(answer, Exception):
                    raise answer
                return _streamed(answer)
        return _streamed(self._answer(request))

    def calls(self, host: str) -> int:
        return sum(r.headers["host"] == host for r in self.asked)


def install(monkeypatch, files: dict | None = None, address: str = "140.82.121.4") -> Hub:
    hub = Hub(files)

    async def resolve(_host, _port):
        return [address]

    async def no_wait(_s):
        return None

    monkeypatch.setattr(src, "_TRANSPORT", httpx.MockTransport(hub))
    monkeypatch.setattr(src, "_resolve", resolve)
    monkeypatch.setattr(src, "_pause", no_wait)
    forget()
    return hub


def forget() -> None:
    """What a restart forgets."""
    src._LISTINGS.clear()
    src._LOCKS.clear()
    src._FILES.clear()
