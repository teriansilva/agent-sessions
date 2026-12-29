"""Anonymous bounded reads at the public gallery origin; no remote URL authority.

The origin is BattleLab's (`BASE`) in the stock edition, or the brand's own `gallery` endpoint
(#2551 W6), whose index is verified against the brand's `feed-signers`; a renamed instance that
names none has no gallery."""

from __future__ import annotations

import asyncio
import re

import httpx

from .. import brand
from ..error_text import said
from ..plugins import freshness, freshness_client, process
from . import contract, trust

BASE = "https://relay.battlelab.superstatus.io/catalogs/gallery/v1"
_TRANSPORT = None
UNREACHABLE = "The public gallery can't be reached right now."


class Unreachable(contract.GalleryError):
    """The origin did not answer with a publication (unlike content that fails verification)."""


def base() -> str:
    """The gallery origin this instance reads (``brand.endpoint``), else :class:`GalleryError`."""
    try:
        return (brand.endpoint("gallery") or BASE).rstrip("/")
    except brand.ServiceOff as e:
        raise contract.GalleryError(f"{e}.") from None


async def _get(client, url, limit):
    # Every request is checked again (#2551 W0/W6): only the origin this instance reads, never
    # BattleLab's from a renamed one (`base` raises), before a byte is sent.
    origin = base()
    if url != origin and not url.startswith(origin + "/"):
        raise contract.GalleryError(
            said(
                "Gallery request outside its origin.",
                "errorsGallery.client.galleryRequestOutsideOrigin",
            )
        )
    client.cookies.clear()
    async with client.stream("GET", url) as response:
        if response.status_code != 200:
            raise Unreachable(said(UNREACHABLE, "errorsGallery.client.unreachable"))
        if response.headers.get("content-encoding", "identity").strip().lower() != "identity":
            raise contract.GalleryError(
                said(
                    "Encoded gallery responses are not supported.",
                    "errorsGallery.client.encodedGalleryResponsesSupported",
                )
            )
        body = bytearray()
        async for chunk in response.aiter_raw(chunk_size=min(65536, limit + 1)):
            if len(chunk) > limit - len(body):
                raise contract.GalleryError(
                    said(
                        "Gallery response exceeded its limit.",
                        "errorsGallery.client.galleryResponseExceededLimit",
                    )
                )
            body.extend(chunk)
        return bytes(body)


async def _finish(fn, *args):
    task = asyncio.create_task(asyncio.to_thread(fn, *args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await process.drain(task)
        raise


async def refresh():
    try:
        async with asyncio.timeout(30):
            async with httpx.AsyncClient(
                timeout=10,
                follow_redirects=False,
                trust_env=False,
                transport=_TRANSPORT,
                headers={"Accept-Encoding": "identity"},
            ) as client:
                origin = base()
                selected = contract.decode(await _get(client, origin + "/current.json", 1024))
                if (
                    set(selected) != {"sequence", "digest"}
                    or type(selected["sequence"]) is not int
                    or not 0 < selected["sequence"] <= 9999999999999999
                    or not isinstance(selected["digest"], str)
                    or not re.fullmatch(r"[0-9a-f]{64}", selected["digest"])
                ):
                    raise contract.GalleryError(
                        said(
                            "Invalid gallery descriptor.",
                            "errorsGallery.client.invalidGalleryDescriptor",
                        )
                    )
                url = (
                    f"{origin}/releases/{selected['sequence']}-{selected['digest']}"
                    "/gallery-index.json"
                )
                data = await _get(client, url, contract.MAX_BYTES)
                signature = await _get(client, url + ".sig", 16384)
                # A long cut's freshness statement (#1730). A short cut needs none, so none
                # is fetched: the legacy path is unchanged.
                statement = None
                try:
                    long = freshness.needs_statement(contract.decode(data))
                except ValueError:
                    long = False  # acceptance refuses it on its own terms
                if long:
                    statement = await freshness_client.fetch(client, "gallery")
        return await _finish(trust.accept, data, signature, selected, statement)
    except (httpx.HTTPError, TimeoutError):
        raise Unreachable(said(UNREACHABLE, "errorsGallery.client.unreachable")) from None
