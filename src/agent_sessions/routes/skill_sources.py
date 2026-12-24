"""Library → Skills → Outside libraries (#2849): list a reviewed source, read a skill, import it.

A request only ever names a source by id and a skill by a path of the current listing; the browser
sends no address and no file content. An import re-reads the files the page showed (same digest)
and saves them through the Library's own create, so the free-id rule, the text rules and the size
limits are the Library's.
"""

from __future__ import annotations

import asyncio
import contextlib

from fastapi import Depends, Request

from .. import skill_repo, skill_sources
from ..gallery import gallery_client, library
from ..playbooks import store
from .gallery import body, response

PREFIX = "/api/library/skill-sources"
#: Reads of the outside hosts the whole app runs at once from this page.
CONCURRENT = 4
#: A refusal's status by its code; anything else is a bad gateway.
_STATUS = {
    "unknown_source": 404,
    "unknown_path": 404,
    "changed": 409,
    "not_importable": 422,
    "rate_limited": 503,
    "unreachable": 503,
    "timeout": 503,
}


def _skill_view(listing: skill_sources.Listing, skill: skill_sources.Skill) -> dict:
    return {
        **skill.row,
        "source": skill_sources.describe(listing.source),
        "commit": skill.commit,
        "refused": skill.read.reasons,
        "uses": skill.uses,
        "contents": [{**r, "text": skill.texts.get(r["path"])} for r in skill.read.rows],
    }


def register(app, *, logged_in, csrf_guard):
    slots = asyncio.Semaphore(CONCURRENT)

    @contextlib.asynccontextmanager
    async def slot():
        try:
            await asyncio.wait_for(slots.acquire(), 0.1)
        except TimeoutError:
            raise store.StoreError("Too many reads at once; try again.", status=503) from None
        try:
            yield
        finally:
            slots.release()

    @app.middleware("http")
    async def refusals(request, handler):
        if not request.url.path.startswith(PREFIX):
            return await handler(request)
        try:
            result = await handler(request)
        except skill_repo.Refused as e:
            said = str(e)
            return response(
                {"detail": said[:1].upper() + said[1:] + ".", "reason": e.code},
                _STATUS.get(e.code, 502),
            )
        except store.StoreError as e:
            return response({"detail": e.detail, **e.extra}, e.status)
        except (ValueError, UnicodeError, TypeError, KeyError, RecursionError) as e:
            return response({"detail": str(e) or "The request was refused."}, 422)
        except OSError:
            return response({"detail": "The Library's storage is unavailable."}, 503)
        return result

    async def listed(source_id: str) -> skill_sources.Listing:
        listing = await skill_sources.last(skill_sources.source(source_id))
        if listing is None:
            raise skill_repo.Refused("read the library's list first", "changed")
        return listing

    @app.get(PREFIX, dependencies=[Depends(logged_in)])
    async def sources():
        return response(
            {"sources": [skill_sources.describe(s) for s in skill_sources.SOURCES.values()]}
        )

    @app.get(PREFIX + "/{source}", dependencies=[Depends(logged_in)])
    async def listing(source: str):
        """The listing at hand, which asks the outside host nothing. None before the first read."""
        src = skill_sources.source(source)
        held = await skill_sources.last(src)
        return response(
            {"source": skill_sources.describe(src), "listing": held.view() if held else None}
        )

    @app.post(PREFIX + "/{source}/refresh", dependencies=[Depends(csrf_guard)])
    async def refresh(source: str):
        src = skill_sources.source(source)
        async with slot():
            held = await skill_sources.refresh(src, if_older=skill_sources.REPEAT_S)
        return response({"source": skill_sources.describe(src), "listing": held.view()})

    @app.get(PREFIX + "/{source}/skill", dependencies=[Depends(logged_in)])
    async def skill(source: str, path: str):
        held = await listed(source)
        async with slot():
            return response(_skill_view(held, await skill_sources.read(held, path)))

    @app.post(PREFIX + "/{source}/import", dependencies=[Depends(csrf_guard)])
    async def import_skill(source: str, request: Request):
        value = await body(request, {"path", "digest", "new_id"})
        if not isinstance(value["digest"], str):
            raise ValueError("digest must be the one the page showed")
        store.skill_id(value["new_id"])
        held = await listed(source)
        async with slot():
            found = await skill_sources.read(held, value["path"], value["digest"])
            if found.read.reasons:
                raise skill_repo.Refused(
                    "this skill can't be imported: " + "; ".join(found.read.reasons[:12]),
                    "not_importable",
                )
            saved = await gallery_client._finish(
                library.create_skill,
                value["new_id"],
                found.read.files,
                skill_sources.origin(held, found.row["path"]),
            )
        return response(saved, 201)
