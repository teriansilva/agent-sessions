"""The steps of a mission's plan, one API session per agent step (#1581 S1, #1613 D15).

* ``GET  /api/missions/{id}/steps``                       — each step, its runs, can it start now
* ``GET  /api/missions/{id}/steps/{step}/values``        — what a round got and handed over (#3054)
* ``POST /api/missions/{id}/steps/{step}/start``          — ``{revision, expect_cwd, alternate?}``
* ``POST /api/missions/{id}/steps/{step}/stop``           — ``{episode}``
* ``POST /api/missions/{id}/steps/{step}/hold``           — ``{hold}`` (#1951 slice B)
* ``POST /api/missions/{id}/budget``   — ``{turns_cap, seconds_cap, expect_revision}``
* ``POST /api/missions/{id}/steps/pause`` ``{interrupt?}``, ``…/continue``, ``…/stop-all``

The operator's own routes: a session for reads, the session AND ``csrf_guard`` (which carries the
Origin/Referer check) for writes, exact-key bounded bodies, ``no-store``. Start is the operator's
tap (`mission_steps.Authority("operator")`); every fence lives in `mission_steps.start_step`, the
one seam #1951 slice B also launches through. Stop only reduces an effect.
"""

from __future__ import annotations

import asyncio
import json

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from .. import error_text, mission_steps, mission_values, missions, view_text
from ..error_text import said

NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}
BODY_MAX = 4 * 1024
START_KEYS = frozenset({"revision", "expect_cwd", "alternate"})
STOP_KEYS = frozenset({"episode"})
BUDGET_KEYS = frozenset({"turns_cap", "seconds_cap", "expect_revision"})


def _json(payload: object, status: int = 200) -> JSONResponse:
    # A step run's detail and a budget's hold are stored sentences (#2614 L2 T2): in the reader's
    # language.
    return JSONResponse(view_text.localize(payload), status_code=status, headers=NO_STORE)


def _fail(e: missions.MissionError) -> JSONResponse:
    body: dict = {"detail": error_text.of(e)}
    if isinstance(e, missions.StepRefused):
        body["code"] = e.code
        body.update({k: v for k, v in e.extra.items() if k != "detail"})
    return _json(body, e.status)


async def _body(request: Request, keys: frozenset[str]) -> dict:
    declared = request.headers.get("content-length", "")
    if declared.isascii() and declared.isdigit() and int(declared) > BODY_MAX:
        raise missions.MissionError(
            said("request body is too large", "errorsAutomations.route.bodyTooLarge"), status=413
        )
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > BODY_MAX:
            raise missions.MissionError(
                said("request body is too large", "errorsAutomations.route.bodyTooLarge"),
                status=413,
            )
        chunks.append(chunk)
    try:
        payload = json.loads(b"".join(chunks) or b"{}")
    except (ValueError, UnicodeDecodeError, RecursionError):
        raise missions.MissionError(
            said("request body is not valid JSON", "errorsAutomations.route.bodyNotJson"),
            status=422,
        ) from None
    if not isinstance(payload, dict):
        raise missions.MissionError(
            said("request body must be a JSON object", "errorsAutomations.route.bodyObject"),
            status=422,
        )
    extra = sorted(set(payload) - keys)
    if extra:
        raise missions.MissionError(
            said(
                f"unknown field {extra[0]!r}",
                "errorsMissions.routeSteps.unknownField",
                field=repr(extra[0]),
            ),
            status=422,
        )
    return payload


def _int(value: object, what: str, *, upper: int = 999_999) -> int:
    if type(value) is not int or not 1 <= value <= upper:
        raise missions.MissionError(
            said(
                f"{what} must be a positive whole number",
                "errorsMissions.routeSteps.positiveWholeNumber",
                what=str(what),
            ),
            status=422,
        )
    return value


def register(app: FastAPI, *, logged_in, csrf_guard, registry=None) -> None:
    @app.get("/api/missions/{mission_id}/steps")
    async def mission_steps_view(mission_id: str, _user: str = Depends(logged_in)) -> JSONResponse:
        try:
            missions.validate_id(mission_id)
            # A read: no reconcile here (it stops sessions). The supervisor's pass and every start
            # reconcile; this shows the store as it is.
            return _json(await missions.run_admitted(lambda: mission_steps.view_sync(mission_id)))
        except missions.MissionError as e:
            return _fail(e)

    @app.get("/api/missions/{mission_id}/steps/{step_id}/values")
    async def mission_step_values(
        mission_id: str, step_id: str, episode: str = "", _user: str = Depends(logged_in)
    ) -> JSONResponse:
        """One step's values, stored secrets removed: the only read that carries any (#3054)."""
        try:
            n = None
            if episode:
                if not (episode.isascii() and episode.isdigit() and len(episode) <= 6):
                    _int(None, "episode")
                n = _int(int(episode), "episode")
            return _json(
                await missions.run_admitted(lambda: mission_values.read(mission_id, step_id, n))
            )
        except missions.MissionError as e:
            return _fail(e)

    @app.post("/api/missions/{mission_id}/steps/pause")
    async def mission_steps_pause(
        mission_id: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """Pause new steps (#1581 S4); ``interrupt`` also interrupts running turns."""
        try:
            missions.validate_id(mission_id)
            body = await _body(request, frozenset({"interrupt"}))
            interrupt = body.get("interrupt", False)
            if type(interrupt) is not bool:
                raise missions.MissionError(
                    said(
                        "interrupt is true or false", "errorsMissions.routeSteps.interruptTrueFalse"
                    ),
                    status=422,
                )
            return _json(await mission_steps.pause(mission_id, interrupt=interrupt))
        except missions.MissionError as e:
            return _fail(e)

    @app.post("/api/missions/{mission_id}/steps/continue")
    async def mission_steps_continue(
        mission_id: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        try:
            missions.validate_id(mission_id)
            await _body(request, frozenset())
            return _json(await mission_steps.resume(mission_id))
        except missions.MissionError as e:
            return _fail(e)

    @app.post("/api/missions/{mission_id}/steps/stop-all")
    async def mission_steps_stop_all(
        mission_id: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """Pause, then Stop every open step run (each a fenced, proved stop)."""
        try:
            missions.validate_id(mission_id)
            await _body(request, frozenset())
            return _json(await mission_steps.stop_all(mission_id))
        except missions.MissionError as e:
            return _fail(e)

    @app.post("/api/missions/{mission_id}/steps/{step_id}/start")
    async def mission_step_start(
        mission_id: str,
        step_id: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        try:
            missions.validate_id(mission_id)
            missions.validate_step_id(step_id)
            body = await _body(request, START_KEYS)
            revision = _int(body.get("revision"), "revision")
            expect_cwd = body.get("expect_cwd")
            if not isinstance(expect_cwd, str) or not expect_cwd.strip():
                raise missions.MissionError(
                    said(
                        "expect_cwd is required and names the folder you approved",
                        "errorsMissions.routeSteps.expectCwdRequiredNames",
                    ),
                    status=422,
                )
            alt = body.get("alternate")
            if alt is None:
                use = mission_steps.PRIMARY
            elif type(alt) is int and 0 <= alt < 3:
                use = mission_steps.Use.alternate(alt, "")
            else:
                raise missions.MissionError(
                    said(
                        "alternate is an alternate's index",
                        "errorsMissions.routeSteps.alternateAlternateIndex",
                    ),
                    status=422,
                )
            out = await mission_steps.start_step(
                mission_id,
                step_id,
                revision=revision,
                use=use,
                expect_cwd=expect_cwd.strip(),
                registry=registry,
            )
        except missions.MissionError as e:
            return _fail(e)
        from .. import mission_runner

        if mission_runner.wrote_run(out):
            # The operator started a step whose launch the approval refused: its notification no
            # longer stands (#1951 slice B), whether the run started or then failed (#2023).
            await asyncio.to_thread(mission_runner.retract_sync, mission_id, step_id=step_id)
        return _json(out)

    @app.post("/api/missions/{mission_id}/steps/{step_id}/stop")
    async def mission_step_stop(
        mission_id: str,
        step_id: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        try:
            missions.validate_id(mission_id)
            missions.validate_step_id(step_id)
            body = await _body(request, STOP_KEYS)
            episode = _int(body.get("episode"), "episode")
            run = await mission_steps.stop_step(mission_id, step_id, episode)
        except missions.MissionError as e:
            return _fail(e)
        return _json({"run": run})

    @app.post("/api/missions/{mission_id}/steps/{step_id}/hold")
    async def mission_step_hold(
        mission_id: str,
        step_id: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """ "Ask me before this step starts" (#1951 slice B, D-1581-10): the runner that starts
        steps under an approval never starts a held step; the operator's own Start still does.
        Setting or clearing it starts nothing."""
        try:
            missions.validate_id(mission_id)
            missions.validate_step_id(step_id)
            body = await _body(request, frozenset({"hold"}))
            hold = body.get("hold")
            if type(hold) is not bool:
                raise missions.MissionError(
                    said("hold is true or false", "errorsMissions.routeSteps.holdTrueFalse"),
                    status=422,
                )
            out = await missions.run_admitted(
                lambda: missions.set_step_hold(mission_id, step_id, hold=hold)
            )
        except missions.MissionError as e:
            return _fail(e)
        return _json({"step_id": step_id, "held": out})

    @app.post("/api/missions/{mission_id}/budget")
    async def mission_budget_set(
        mission_id: str,
        request: Request,
        _user: str = Depends(logged_in),
        _csrf: None = Depends(csrf_guard),
    ) -> JSONResponse:
        """The operator's caps (#1581 S3). Raising one lifts a `paused: budget` hold only when it
        leaves room; nothing restarts by itself."""
        try:
            missions.validate_id(mission_id)
            body = await _body(request, BUDGET_KEYS)
            if set(body) != BUDGET_KEYS:
                raise missions.MissionError(
                    said(
                        "turns_cap, seconds_cap and expect_revision are required",
                        "errorsMissions.routeSteps.turnsCapSecondsCap",
                    ),
                    status=422,
                )
            out = await missions.run_admitted(
                lambda: missions.set_budget(
                    mission_id,
                    turns_cap=body["turns_cap"],
                    seconds_cap=body["seconds_cap"],
                    expect_revision=body["expect_revision"],
                )
            )
        except missions.MissionError as e:
            return _fail(e)
        return _json({"budget": out})
