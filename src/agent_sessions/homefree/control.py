"""Local relay control channel. Public viewer handles bear no relation to relay session IDs."""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import secrets
import stat
import time
from pathlib import Path

from .peerpipe import _peer_uid


class ViewerControl:
    def __init__(self, directory: Path):
        self.path = directory / "viewers.sock"
        self.online = False
        self.viewers: dict[str, tuple[int, asyncio.Task]] = {}

    @contextlib.contextmanager
    def connected(self):
        handle = secrets.token_hex(12)
        self.viewers[handle] = (int(time.time()), asyncio.current_task())
        try:
            yield
        finally:
            self.viewers.pop(handle, None)

    async def command(self, action: str) -> dict:
        if action != "status":
            if action == "disconnect-all":
                tasks = [t for _, t in self.viewers.values()]
            elif action.startswith("disconnect ") and action[11:] in self.viewers:
                tasks = [self.viewers[action[11:]][1]]
            else:
                return {"error": "unknown viewer or action"}
            for t in tasks:
                t.cancel()
            if tasks:
                _, pending = await asyncio.wait(tasks, timeout=2)
                if pending:
                    return {"error": "disconnect pending"}
        return {
            "online": self.online,
            "viewers": [{"id": key, "since": since} for key, (since, _) in self.viewers.items()],
        }

    async def client(self, reader, writer):
        try:
            if _peer_uid(writer) != os.getuid():
                return
            async with asyncio.timeout(4):
                line = await reader.readuntil(b"\n")
                result = await self.command(line[:-1].decode("ascii"))
                writer.write(json.dumps(result).encode() + b"\n")
                await writer.drain()
        except (OSError, UnicodeError, asyncio.LimitOverrunError, asyncio.IncompleteReadError):
            pass
        finally:
            writer.close()

    async def serve(self):
        st = self.path.parent.lstat()
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
            raise PermissionError("Expected private Home Free directory")
        if self.path.is_socket():
            self.path.unlink()
        old = os.umask(0o177)
        try:
            server = await asyncio.start_unix_server(self.client, path=str(self.path), limit=96)
        finally:
            os.umask(old)
        inode = self.path.lstat().st_ino
        try:
            async with server:
                await server.serve_forever()
        finally:
            with contextlib.suppress(FileNotFoundError):
                if self.path.lstat().st_ino == inode:
                    self.path.unlink()


async def request(directory: Path, action: str) -> dict:
    async with asyncio.timeout(5):
        reader, writer = await asyncio.open_unix_connection(str(directory / "viewers.sock"))
        try:
            if _peer_uid(writer) != os.getuid():
                raise PermissionError
            writer.write(action.encode("ascii") + b"\n")
            await writer.drain()
            return json.loads(await reader.readuntil(b"\n"))
        finally:
            writer.close()
