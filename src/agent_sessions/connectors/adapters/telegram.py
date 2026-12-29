"""The `telegram-bot` adapter (#1832): a bot the Commander created, read for two facts only.

* ``GET /getMe`` — the probe: the bot's username, which `tested.login` keeps and the recipient
  allowlist is bound to (a different bot is a new consent).
* ``GET /getUpdates?limit=100`` — recipient discovery: the chats that recently wrote to the bot.

The transport writes the token into the path (`/bot<token>/…`); this module names only the method.

**Metadata only.** From each update only its ``chat`` is taken: the id, the type, and a title or
name. Message text, captions, files and the sender's other fields are never copied out of the
parsed reply, never logged and never stored; the reply itself goes out of scope when this returns.
**Discovery acknowledges nothing:** `candidates` never sends an ``offset``, so another consumer of
the same bot still receives every update. HQ inbound (#2739, `updates`) is the one reader that does:
once the Commander turns it on, an update is acknowledged after `hq_inbound` stored it, so
discovery then lists only the chats that wrote since the last poll. A bot with a webhook can't be
read this way; Telegram answers 409, reported as ``webhook_active``.
"""

from __future__ import annotations

import re

from ... import brand, connector_http
from ...connector_http import Bound, ConnectorError
from ...error_text import said
from .common import text

UPDATES_LIMIT = 100
CANDIDATES_MAX = 50
#: The update fields that carry a chat, in the order checked.
CHAT_FIELDS = (
    "message",
    "edited_message",
    "channel_post",
    "edited_channel_post",
    "my_chat_member",
    "chat_member",
    "chat_join_request",
)
KINDS = {
    "private": "private chat",
    "group": "group",
    "supergroup": "supergroup",
    "channel": "channel",
}


async def _get(bound: Bound, method: str, params: dict | None = None) -> object:
    try:
        got = await connector_http._request(bound, "GET", f"/{method}", params)
    except ConnectorError as e:
        if e.status == 409:
            raise ConnectorError(
                "webhook_active",
                said(
                    brand.named(
                        "This bot has a webhook, so {product} can't see its chats. Use a "
                        "separate bot for {product}."
                    ),
                    "errorsConnectorAdapters.telegram.webhookActive",
                    product=brand.current().name,
                ),
                status=409,
            ) from None
        raise
    if not isinstance(got, dict) or got.get("ok") is not True:
        raise ConnectorError(
            "bad_reply",
            said(
                "the address did not answer as Telegram does",
                "errorsConnectorAdapters.telegram.notTelegram",
            ),
        )
    return got.get("result")


async def probe(bound: Bound) -> dict:
    me = await _get(bound, "getMe")
    username = me.get("username") if isinstance(me, dict) else None
    if not isinstance(username, str) or not me.get("is_bot"):
        raise ConnectorError(
            "bad_reply",
            said("that token does not belong to a bot", "errorsConnectorAdapters.telegram.notABot"),
        )
    return {"login": username, "repos": 0}


def _chat_of(update: object) -> dict | None:
    if not isinstance(update, dict):
        return None
    for field in CHAT_FIELDS:
        holder = update.get(field)
        chat = holder.get("chat") if isinstance(holder, dict) else None
        if isinstance(chat, dict):
            return chat
    return None


def _label(chat: dict) -> str:
    title = text(chat.get("title"), 100)
    if title:
        return title
    name = " ".join(
        p for p in (text(chat.get("first_name"), 60), text(chat.get("last_name"), 60)) if p
    )
    user = text(chat.get("username"), 40)
    if name and user:
        return f"{name} (@{user})"[:100]
    return name or (f"@{user}" if user else "")


async def candidates(bound: Bound) -> list[dict]:
    """``[{id, label, kind}]``: the distinct chats of the recent updates, newest first."""
    updates = await _get(bound, "getUpdates", {"limit": UPDATES_LIMIT})
    seen: dict[str, dict] = {}
    for update in reversed(updates if isinstance(updates, list) else []):
        chat = _chat_of(update)
        if chat is None:
            continue
        cid = chat.get("id")
        if not isinstance(cid, int) or isinstance(cid, bool):
            continue
        key = str(cid)
        kind = KINDS.get(chat.get("type"))
        label = _label(chat)
        if key in seen or kind is None or not label or not label.isprintable():
            continue
        seen[key] = {"id": key, "label": label, "kind": kind}
        if len(seen) >= CANDIDATES_MAX:
            break
    return list(seen.values())


# ---- HQ inbound (#2739) -------------------------------------------------------------------------

#: How long one `getUpdates` waits for a message, in seconds: under the transport's read deadline.
POLL_TIMEOUT_S = 6
POLL_LIMIT = 50
#: A file path as `getFile` names one: ``<dir>/<name>``, nothing that could change the URL.
FILE_PATH_RE = re.compile(r"[A-Za-z0-9_.-]{1,64}/[A-Za-z0-9_.-]{1,128}")


async def updates(bound: Bound, offset: int | None) -> list[dict]:
    """The bot's new updates from ``offset`` (#2739), waiting up to `POLL_TIMEOUT_S` for one.
    Passing ``offset`` ACKNOWLEDGES every earlier update to Telegram, so the caller stores what it
    read before it asks again with the next offset. Only messages are asked for (an edit too, so
    it can be logged and dropped). Bound to the inbound fence (``for_notify="inbound"``)."""
    params: dict = {
        "timeout": POLL_TIMEOUT_S,
        "limit": POLL_LIMIT,
        "allowed_updates": '["message","edited_message"]',
    }
    if offset is not None:
        params["offset"] = offset
    got = await _get(bound, "getUpdates", params)
    return [u for u in got if isinstance(u, dict)] if isinstance(got, list) else []


async def file_bytes(bound: Bound, file_id: str, limit: int) -> bytes:
    """One file the Commander sent (#2739): `getFile`, then its bytes, at most ``limit``. Raises
    `ConnectorError` (``too_large`` past the limit, ``bad_reply`` for a path it won't follow)."""
    if not (isinstance(file_id, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,200}", file_id)):
        raise ConnectorError("refused", "not a Telegram file id")
    info = await _get(bound, "getFile", {"file_id": file_id})
    path = info.get("file_path") if isinstance(info, dict) else None
    size = info.get("file_size") if isinstance(info, dict) else None
    if isinstance(size, int) and not isinstance(size, bool) and size > limit:
        raise ConnectorError("too_large", "that file is larger than HQ takes")
    if not isinstance(path, str) or not FILE_PATH_RE.fullmatch(path):
        raise ConnectorError("bad_reply", "Telegram named no file to read")
    data = await connector_http._request(bound, "GET", f"/file/{path}", reply="text")
    if not isinstance(data, bytes) or len(data) > limit:
        raise ConnectorError("too_large", "that file is larger than HQ takes")
    return data
