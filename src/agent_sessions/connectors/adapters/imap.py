"""The `imap` adapter (#2869): the Commander's mail folders, read-only. Everything it does is the
mail transport's (`connector_imap`), which alone holds the password and checks the ticks."""

from __future__ import annotations

from ... import connector_imap
from ...connector_http import Bound

folders = connector_imap.folders
messages = connector_imap.messages
search = connector_imap.search
message = connector_imap.message
attachment = connector_imap.attachment
news = connector_imap.news


async def probe(bound: Bound) -> dict:
    """Connect, TLS, sign in, list the folders: no mail is read."""
    return await connector_imap.probe(bound)
