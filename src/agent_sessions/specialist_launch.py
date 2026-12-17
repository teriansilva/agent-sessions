"""A session started from a specialist (#1693 S4b, D7): the launch side of the capacity ledger.

* **A new session** names ``{id, version}``. The version is re-validated where the launch happens:
  it must exist, run on THIS agent and the model this launch resolved (a client that changed the
  agent or model after choosing a specialist launches a plain session, or is refused here). Then a
  slot is reserved (`specialists_store.reserve`, one transaction against the specialist's and the
  pool's limits), the version's skills are copied into a bundle named by the reservation
  (`skill_bundles.build`, refused if a skill changed since the version was saved), and only then
  is the agent launched, with that bundle and the specialist's notebook for this project.
* **A relaunch** (a terminal reopened, a dispatch resuming it) of a session that was started from
  a specialist re-reserves the SAME version (`for_relaunch`): capacity is enforced at every seam
  where a specialist's agent is born, and the agent is never relaunched without its skills.
* **Release on every exit.** A refusal after the reservation releases it at once (`abandon`).
  After a launch, `settle` asks the session's liveness the way reconcile does: dead → released,
  live → ``live``; unknown leaves the slot ``starting`` for reconcile, never released on a guess.
  Only the attempt that created a slot (its owner token) settles it; a re-take (``created`` False)
  holds no token, so reconcile settles it on proof.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from dataclasses import dataclass

from . import model_grades, skill_bundles, specialist_capacity, specialist_scope
from . import specialists_store as store

log = logging.getLogger("agent_sessions.specialist_launch")

#: The largest version a request may name (six digits, as the version route takes).
VERSION_MAX = 999_999
#: How long a launch's watch waits for its master before leaving the slot to reconcile.
LIVE_WAIT_S = 60.0
_LIVE_POLL_S = 0.25


class Refused(Exception):
    """The launch can't start from this specialist; nothing runs. ``detail`` is for the operator.

    ``capacity`` (#2422) is the TYPED reason when a limit refused it — ``pool`` or ``specialist``
    (`specialists_store.CapacityRefused.limit`) — and None for every other refusal, so a caller
    that queues on capacity never reads the words. ``transient`` (#2479): a store this launch
    needs could not answer right now, so nothing was decided about it."""

    def __init__(
        self,
        detail: str,
        *,
        capacity: str | None = None,
        transient: bool = False,
        code: str | None = None,
    ) -> None:
        super().__init__(detail)
        self.detail = detail
        self.capacity = capacity
        self.transient = transient
        #: A closed code where one applies: ``scope_unenforceable`` (#2715).
        self.code = code


@dataclass(frozen=True)
class Claim:
    """One launch's hold on a slot."""

    reservation_id: str
    session_key: str
    specialist_id: str
    version: int
    #: The token `reserve` gave the attempt that created the slot; None on a re-take.
    owner: str | None
    #: The skill bundle's absolute path, or None for a specialist without skills.
    bundle: str | None
    #: The reservation's ``rev`` as this attempt took (or renewed) it: its equipment is issued at
    #: exactly this ``rev`` (#1951), so a slot changed since issues nothing.
    rev: int | None = None
    #: The version's scope (#2715, `specialist_scope`), or None: unconfined. Every launch seam
    #: hands it to its agent's flags; an agent that can't enforce it never got this far.
    scope: dict | None = None


def parse(raw_id: object, raw_version: object) -> tuple[str, int] | None:
    """``(id, version)`` from a request, None when neither is given, or `Refused`."""
    if raw_id in (None, "") and raw_version in (None, ""):
        return None
    if not isinstance(raw_id, str) or not store.ID_RE.fullmatch(raw_id):
        raise Refused("unknown specialist")
    if isinstance(raw_version, str) and raw_version.isascii() and raw_version.isdigit():
        raw_version = int(raw_version) if len(raw_version) <= 6 else None
    if (
        isinstance(raw_version, bool)
        or not isinstance(raw_version, int)
        or not 1 <= raw_version <= VERSION_MAX
    ):
        # Bounded before any store read: a JSON integer has no width, and SQLite's does.
        raise Refused("a specialist launch names the version it starts from")
    return raw_id, raw_version


def _version(sid: str, n: int) -> dict:
    try:
        v = store.version(sid, n)
    except store.NotFound:
        raise Refused("this specialist version no longer exists") from None
    except store.StoreError as exc:
        raise Refused(str(exc), transient=exc.transient) from None
    _enforceable(v)
    return v


def _enforceable(v: dict) -> None:
    """#2715, fail closed: a version with a scope runs only on an agent whose manifest's
    ``tools.mcp`` kind can enforce it — checked here, before any slot is taken or anything
    spawns, at every seam (each one reads its version through `_version`)."""
    scope = v.get("scope")
    if not scope:
        return
    from . import engines

    manifest = getattr(engines.get(v["engine"]), "manifest", None)
    try:
        specialist_scope.require(scope, getattr(manifest, "tools_mcp", None), v["engine"])
    except specialist_scope.ScopeRefused as exc:
        raise Refused(exc.detail, code=exc.code) from None


def for_new(engine: str, session_key: str, sid: str, n: int, *, model: str | None) -> Claim:
    """Reserve and bundle for a NEW session of ``engine`` on ``model`` (None: the agent's
    default). Off the event loop: it takes the store's write transaction and copies files."""
    v = _version(sid, n)
    if v["engine"] != engine:
        raise Refused(f"this specialist runs on {v['engine']}, not {engine}")
    if v["model"] != (model or model_grades.DEFAULT_MODEL):
        raise Refused(f"this specialist runs on the model {v['model']}; choose it to start one")
    return _take(sid, n, session_key, v)


def relaunch_model(prov, session_keys: list[str], requested: object) -> object:
    """The model a relaunch asks for. A session started from a specialist resumes on THAT version's
    model, never another: an explicit request that resolves elsewhere is `Refused`, and none asks
    for the pinned one (so the resume re-applies it, or keeps what the agent started with). Any
    other session's request passes through untouched."""
    from . import model_choice

    last = store.last_reservation(session_keys)
    if last is None:
        return requested
    v = _version(last["specialist_id"], last["version"])
    pinned = v["model"]
    if requested is not None:
        try:
            asked = model_choice.select(prov, requested).model or model_grades.DEFAULT_MODEL
        except model_choice.ModelRefused:
            asked = None
        if asked != pinned:
            raise Refused(f"this session runs as {v['title']}, on the model {pinned}")
    return pinned


def check_api(
    engine: str,
    sid: str,
    n: int,
    *,
    model: str | None,
    effort: str | None,
    carries_skills: bool = True,
) -> dict:
    """An API session's create names ``{id, version}``: re-validated against the agent, model and
    effort the create resolved, and returned as the binding its request records. No slot yet —
    every generation reserves its own (`for_generation`)."""
    v = _version(sid, n)
    if v["engine"] != engine:
        raise Refused(f"this specialist runs on {v['engine']}, not {engine}")
    if v["model"] != (model or model_grades.DEFAULT_MODEL):
        raise Refused(f"this specialist runs on the model {v['model']}; choose it to start one")
    if v["effort"] != effort:
        raise Refused(f"this specialist runs at effort {v['effort'] or 'default'}")
    if v["skills"] and not carries_skills:
        raise Refused("this agent cannot load skills")
    with contextlib.suppress(store.StoreError):
        if store.get(sid)["archived"]:
            raise Refused("this specialist is archived")
    return {"id": sid, "version": n}


def for_generation(
    session_key: str, binding: dict, slot: object = None, *, origin: str = store.ORIGIN_OTHER
) -> Claim:
    """A slot for ONE agent process of an API session recorded with ``binding`` (a create's first
    worker, or any later one), or `Refused`. ``slot``: the one its record names. Still this
    session's (its owner token), it is RENEWED — kept, with a fresh grace — so a Stop can still
    release it; otherwise the same version is re-reserved."""
    v = _version(binding["id"], binding["version"])
    if isinstance(slot, dict) and isinstance(slot.get("owner"), str):
        rid = slot.get("reservation_id")
        try:
            rev = store.renew_rev(rid, owner=slot["owner"]) if isinstance(rid, str) else None
        except store.StoreError as exc:
            raise Refused(str(exc), transient=exc.transient) from None
        if rev is not None:
            # The renew revoked the earlier generations' equipment in its transaction; the copies
            # BattleLab made for them go now, not at the broker's next pass (#1951).
            _drop_superseded_copies(rid)
            sid, n, owner = binding["id"], binding["version"], slot["owner"]
            claim = Claim(rid, session_key, sid, n, owner, None, rev)
            try:
                bundle = _bundle(rid, v["skills"])
            except BaseException:
                abandon(claim)
                raise
            return Claim(rid, session_key, sid, n, owner, bundle, rev, v.get("scope"))
    return _take(binding["id"], binding["version"], session_key, v, origin=origin)


def release_slot(slot: object) -> None:
    """Its session was PROVEN to run nothing (the caller holds that proof): release the slot a
    record names, if that record's generation created it (``{reservation_id, owner}``)."""
    if not isinstance(slot, dict) or not slot.get("owner"):
        return
    rid = slot.get("reservation_id")
    if not isinstance(rid, str):
        return
    try:
        specialist_capacity.release(rid, owner=slot["owner"])
    except Exception:  # noqa: BLE001 — reconcile releases it on its own proof
        log.warning("specialist slot %s not released", rid, exc_info=True)


def for_relaunch(session_keys: list[str], *, launch_key: str) -> Claim | None:
    """For a relaunch of an EXISTING session: None if it was never started from a specialist,
    else a slot for the same version under ``launch_key`` (the key its master runs under)."""
    last = store.last_reservation(session_keys)
    if last is None:
        return None
    v = _version(last["specialist_id"], last["version"])
    return _take(last["specialist_id"], last["version"], launch_key, v)


def _drop_superseded_copies(reservation_id: str) -> None:
    from . import grants

    grants.after_release(reservation_id)  # idempotent, never raises


def _take(
    sid: str, n: int, session_key: str, v: dict, *, origin: str = store.ORIGIN_OTHER
) -> Claim:
    limit = specialist_capacity.max_instances()
    try:
        r = store.reserve(
            sid,
            n,
            session_key,
            max_instances=limit,
            reserved=specialist_capacity.reserved_effective(limit),
            origin=origin,
        )
    except store.CapacityRefused as exc:
        raise Refused(str(exc), capacity=exc.limit) from None
    except store.StoreError as exc:
        raise Refused(str(exc), transient=exc.transient) from None
    owner = r.get("owner") if r["created"] else None
    if not r["created"]:
        # A re-take revoked the earlier attempt's equipment in its transaction: its copies go now
        # (that attempt may still run and could read a copy's path without asking the broker).
        _drop_superseded_copies(r["reservation_id"])
    claim = Claim(r["reservation_id"], r["session_key"], sid, n, owner, None, r["rev"])
    try:
        bundle = _bundle(claim.reservation_id, v["skills"])
    except BaseException:
        abandon(claim)
        raise
    return Claim(
        claim.reservation_id, claim.session_key, sid, n, owner, bundle, r["rev"], v.get("scope")
    )


def _bundle(rid: str, skills: list[dict]) -> str | None:
    if not skills:
        return None
    try:
        return str(skill_bundles.build(rid, skills))
    except skill_bundles.BundleRefused as exc:
        # A re-take finds the bundle its slot already has (the same version, the same pins; a
        # build never replaces one): it reuses that one — but only while the library still holds
        # every pinned revision, so it is refused exactly when a fresh bundle would be.
        try:
            path = skill_bundles.verify(str(skill_bundles.path_of(rid)))
        except skill_bundles.BundleRefused:
            raise Refused(str(exc), transient=exc.transient) from None
        try:
            skill_bundles.prove_pins(skills)
        except skill_bundles.BundleRefused as changed:
            raise Refused(str(changed), transient=changed.transient) from None
        return path


def abandon(claim: Claim | None, *, wake: bool = True) -> None:
    """Nothing was launched for ``claim``: release the slot this attempt created, with its bundle.
    A re-take holds no token and frees nothing (reconcile settles it on proof). ``wake=False``:
    the automation queue giving back its own speculative hold, which must not wake itself."""
    if claim is None or claim.owner is None:
        return
    try:
        specialist_capacity.release(claim.reservation_id, owner=claim.owner, wake=wake)
    except Exception:  # noqa: BLE001 — reconcile releases it once its session is proven dead
        log.warning("specialist slot %s not released", claim.reservation_id, exc_info=True)


async def settle(claim: Claim | None) -> None:
    """After a launch's connection ends: dead → released, live → ``live``, unknown → left for
    reconcile. Asked exactly the way reconcile asks (`specialist_capacity.liveness`)."""
    if claim is None or claim.owner is None:
        return
    try:
        verdict, _why = await specialist_capacity.liveness(claim.session_key)
        if verdict == specialist_capacity.DEAD:
            await asyncio.to_thread(abandon, claim)
        elif verdict == specialist_capacity.LIVE:
            await asyncio.to_thread(store.activate, claim.reservation_id, owner=claim.owner)
    except Exception:  # noqa: BLE001 — reconcile settles it
        log.warning("specialist slot %s not settled", claim.reservation_id, exc_info=True)


async def activate_once_live(claim: Claim, is_live) -> None:
    """``starting`` → ``live`` once ``is_live()`` (a blocking probe) says the launched agent runs;
    past `LIVE_WAIT_S` the slot is left to `settle` / reconcile, never released here."""
    if claim.owner is None:
        return
    deadline = time.monotonic() + LIVE_WAIT_S
    while time.monotonic() < deadline:
        with contextlib.suppress(Exception):
            if await asyncio.to_thread(is_live):
                await asyncio.to_thread(store.activate, claim.reservation_id, owner=claim.owner)
                return
        await asyncio.sleep(_LIVE_POLL_S)
