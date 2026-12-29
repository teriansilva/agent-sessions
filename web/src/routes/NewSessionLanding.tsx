import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
} from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useConfig, useConfigRefresh } from "../app/config";
import { MAP_PATH, useMapWindows } from "../app/workspaceWindows";
import { ApiError, api } from "../lib/api";
import { mintNewSessionId } from "../lib/newSession";
import {
  readLandingRestore,
  type NewSessionDraft,
  type WizardEntryState,
} from "../lib/newProject";
import { NEW_PROJECT_PATH, PROJECTS_PATH, projectPath } from "../lib/routes";
import {
  engineInfo,
  engineLabel,
  engineName,
  familyMark,
  familyOf,
  mintsOwnId,
  offeredModels,
  pickInFamily,
  resolveDefault,
  useEngineRoster,
} from "../app/engineRoster";
import { reloadRoster } from "../app/reloadRoster";
import { readFamilyChoices, rememberFamilyChoice, rememberedFor } from "../lib/familyChoice";
import { unavailableDefaultNotice } from "../lib/agentDefaults";
import { levelsOf, resolveSessionDefault } from "../lib/sessionDefaults";
import { describeLaunchDefaults } from "../lib/launchDefaults";
import type { SessionDefault } from "../types/api";
import { agentPath } from "./settingsTabs";
import { owningProjectId } from "../lib/projectTree";
import { shortCwd } from "../lib/format";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { useProjectPicker } from "../app/useProjectPicker";
import { usePrefetchStructuredModels, useStructuredModels } from "../app/useStructuredModels";
import { listAgeMinutes, structuredModelsStore } from "../lib/structuredModelsStore";
import { AgentTiles, ProjectList } from "../components/newSession/NewSessionControls";
import { groupFamilies } from "../components/newSession/agentFamilies";
import {
  createStructuredSession,
  isStoredAttempt,
  readPendingCreate,
  writePendingCreate,
  type PendingCreate,
} from "../lib/structuredCreate";
import { isSessionLimit, openSessionLimit } from "../lib/sessionLimit";
import {
  bindingHolds,
  bindingNote,
  bindingOf,
  restoreBinding,
  specialistOptions,
  type SpecialistBinding,
} from "../lib/specialistLaunch";
import type { SpecialistList } from "../types/specialists";
import { SkillsField } from "../components/skills/SkillsField";
import { skillChoices, type SkillChoice } from "../lib/sessionSkills";
import type { WindowSeed } from "../components/overview/useWorkspace";
import type { FreshSession } from "../lib/termUrl";
import { openFullScreen, type LaunchOutcome } from "../lib/newSessionLaunch";
import { STALE_DEFAULT_STATE } from "../components/terminal/SessionOpening";
import { setupPath } from "../components/plugins/model";
import button from "../components/ui/actionButton.module.css";
import styles from "./NewSessionLanding.module.css";
import { asIs } from "../lib/i18n/asIs";

/** Landing at "/" — no session selected. Pick an engine + project and start a new session: a
 *  project owns the launch folder (#448), and the form takes it — there is no folder definition
 *  here (#1458). The start summary names the folder it resolved; a missing one is fixed on the
 *  project (HQ → Projects), never from this form. We mint a client-side id, navigate to
 *  /s/:engine/:id carrying the fresh-launch params (cwd + bypass).
 *
 *  Unless the map sent us (#936): pressing "+ New session" with the workspace up carries
 *  `returnTo: "/overview"` in router state, and then the launch goes back to the MAP as a window
 *  rather than taking over the screen. The form itself stays a page either way — it wants the
 *  room, and a 720×480 window has none to spare. */
/** A create refused because the family's automatic default moved (#1728): the server's 409
 *  carries the new default. */
function isStaleDefault(record: unknown): boolean {
  const d = (record as { default?: unknown } | undefined)?.default;
  return !!d && typeof d === "object" && "reason" in d;
}

/** "12 min old" — how old a kept model list is (#1503). */
function ageText(minutes: number, t: ReturnType<typeof useT>): string {
  return minutes < 1 ? t("newSession.form.ageUnderMinute") : t("newSession.form.ageMinutes", { minutes });
}

/** The page host (`/new`, #1648): today's behaviour. Back to the map as a window when the map
 *  sent the operator here (`returnTo`, which the New project wizard's round trip carries) AND the
 *  workspace has room; otherwise full screen. The map's modal is the other host
 *  (`NewSessionModal`). */
export function NewSessionLanding() {
  const navigate = useNavigate();
  const location = useLocation();
  const workspace = useMapWindows();
  // Note it is NOT `mapReady`: this form replaced the map, so the map is unmounted and `mapReady`
  // is already false. The request survives that because it is queued on the provider above the
  // router, and the canvas drains it when it comes back. The `hasRoom` half is not a nicety: at
  // capacity the map would refuse the open, and the launch — with the choices just made on this
  // form — would only come back through the drain's hand-back (Hermes on #939, finding 2).
  const returnToMap = (location.state as { returnTo?: string } | null)?.returnTo === MAP_PATH;
  const onLaunched = (outcome: LaunchOutcome) => {
    if (returnToMap && workspace?.requestOpen && workspace.hasRoom) {
      if (outcome.fresh) workspace.requestOpen(outcome.seed, outcome.fresh);
      else workspace.requestOpen(outcome.seed);
      navigate(MAP_PATH);
      return;
    }
    openFullScreen(navigate, outcome);
  };
  return <NewSessionForm host="page" onLaunched={onLaunched} />;
}

/** The New session form (#1648): one form, two hosts — the page (`NewSessionLanding`) and the
 *  map's modal (`NewSessionModal`). The create, its operation id, its single-flight guard and its
 *  recovery slot live HERE and are the same for both. The form never decides where a launched
 *  session opens: it emits the outcome (`onLaunched`) and its host decides. `host` only changes
 *  the presentation (the modal drops the page's display heading, says when the map is full, and
 *  marks the detours that leave the map). `onBusy` reports a create in flight, so the modal
 *  cannot be closed under it. */
export function NewSessionForm({
  host = "page",
  onLaunched,
  onBusy,
}: {
  host?: "page" | "map";
  onLaunched: (outcome: LaunchOutcome) => void;
  onBusy?: (busy: boolean) => void;
}) {
  const t = useT();
  const config = useConfig();
  const navigate = useNavigate();
  const location = useLocation();
  const workspace = useMapWindows();
  const inModal = host === "map";
  // Where the operator pressed the button, recorded in router state by the sidebar. Note it is
  // NOT `mapReady`: this form replaced the map, so by the time it renders the map is unmounted
  // and `mapReady` is already false. The request survives that because it is queued on the
  // provider above the router, and the canvas drains it when it comes back. In the modal the
  // map is right there, so the map is where it returns (a detour to the wizard carries it).
  const returnToMap =
    inModal || (location.state as { returnTo?: string } | null)?.returnTo === MAP_PATH;
  // In the modal the map is mounted, so `mapReady` is the live answer to "can it host a window",
  // and `hasRoom` to "is there room". Full = a map that could host one but has no room: Start then
  // says it opens full screen, before anything is created (#1648).
  const mapFull = inModal && !!workspace?.mapReady && !workspace.hasRoom;
  // Back from the New project wizard (#1187): its router state restores this form as the operator
  // left it, and — on finish only — selects the project just created. Read ONCE, on mount.
  const [restore] = useState(() => readLandingRestore(location.state));
  // A terminal launch the server refused because its automatic default moved (4412, #1728) comes
  // back here with the server's words: the form explains it, reloads the agents, and Start is the
  // operator's deliberate retry. Read ONCE, on mount.
  const [arrivedStale] = useState(() => {
    const v = (location.state as Record<string, unknown> | null)?.[STALE_DEFAULT_STATE];
    return typeof v === "string" && v ? v.slice(0, 300) : null;
  });
  const refreshConfig = useConfigRefresh();
  const [engineChoice, setEngineChoice] = useState(
    restore.draft?.engineChoice ?? "",
  );
  // `null` = untouched: the stored default applies (#1128), and `true` — today's behaviour — until
  // the config has loaded. The operator's choice on this form always wins, for this session.
  const [bypassChoice, setConsoleBypass] = useState<boolean | null>(
    restore.draft?.bypassChoice ?? null,
  );
  // An API client's skip choice is SEPARATE and BOUND to the engine it was made for (#1339,
  // Hermes on #1341): a console choice never carries into an API client, switching agents drops
  // it (back to the stored default, #1473), and it is never restored from a draft. It is never
  // replayed — not on reload, not for a retry (Hermes on #1341, rounds 1–2): an unresolved create
  // is resolved by ASKING THE SERVER below, never by re-sending a skip.
  // The one exception is GUARDED (#1505): "New session" after a guarded create failed asks for
  // that client guarded again, whatever the stored default — never a skip it did not choose.
  const [apiBypassChoice, setApiBypassChoice] = useState<{ engine: string; value: boolean } | null>(
    () => {
      const guarded = restore.apiGuardedEngine ?? restore.draft?.apiGuardedEngine;
      return guarded ? { engine: guarded, value: false } : null;
    },
  );
  // An earlier create that the server DID make, found on load (its operation id is its session id).
  const [recovered, setRecovered] = useState<PendingCreate | null>(null);
  useEffect(() => {
    const p = readPendingCreate();
    if (!p) return;
    if (p.bypass) {
      writePendingCreate(null); // a slot from an older build: skip creates keep none (#1339)
      return;
    }
    let live = true;
    // A lookup proves only that the record exists, not that its worker started. Offer it only
    // while its pointer is current; opening or explicitly dismissing it discharges that pointer.
    // A lookup callback itself never clears storage (Hermes 5920, #1373).
    api
      .structuredSnapshot(`${p.engine}:${p.id}`)
      .then(() => {
        if (live && isStoredAttempt(p)) setRecovered(p);
      })
      .catch(() => {
        // Never made (or not yet): the guarded attempt keeps its id for a harmless same-form retry.
      });
    return () => {
      live = false;
    };
  }, []);

  // Project entities own the default launch folder (#448). projectChoice === null = untouched
  // (use the default selection); "" = no project; else an entity id. The list paints from the
  // picker's cache and revalidates on every mount (#1436); `projectsFresh` = that revalidation
  // has settled, and nothing starts before it does (see `canStart`).
  const picker = useProjectPicker();
  const entities = picker.projects ?? [];
  const projectsFresh = picker.fresh;
  // A created project wins; otherwise the draft's own choice comes back in all three states.
  const [projectChoice, setProjectChoice] = useState<string | null>(
    restore.selectProjectId ?? restore.draft?.projectChoice ?? null,
  );
  // An explicit choice the CONFIRMED list no longer has (archived or deleted since it was cached,
  // or since the draft was saved) is void: the selection falls back to the default resolution and
  // the folder follows it — before Start, never after (#1436). Until the list is confirmed, or if
  // confirming it failed, the choice stands (a just-created project is not in the old cache yet,
  // and an unreachable server proves nothing; the server still refuses an unknown id on stamp).
  const choiceVanished =
    !!projectChoice &&
    projectsFresh &&
    !picker.failed &&
    !entities.some((p) => p.id === projectChoice);
  // The operator's starred project (#615 Phase 2). `entities` is already archived-filtered, so an
  // id naming an archived — or since-deleted — project simply isn't found, and we fall back to the
  // first project rather than pre-selecting nothing. Before #615 there was no pref at all: the
  // preselection was `entities[0]`, i.e. whichever project sorted first by name.
  const starredId = config?.default_project_id ?? "";
  const starredExists = entities.some((p) => p.id === starredId);
  const defaultProjectId = (starredExists ? starredId : entities[0]?.id) ?? "";
  const projectSel = (choiceVanished ? null : projectChoice) ?? defaultProjectId;
  const selectedProject = entities.find((p) => p.id === projectSel);
  // The selected project's session defaults (#1508) PRESELECT — between the operator's own choice
  // on this form (which always wins) and the global agent defaults. Never sent as such: the create
  // carries what the form shows. Switching project re-reads them for every field not chosen here.
  const projectDefaults = selectedProject?.launch_defaults ?? {};

  const roster = useEngineRoster();
  const engines = config?.new_session_engines ?? [];
  // The stored default agent, resolved through THE resolver (#1128): used when it can start a new
  // session here, else the first engine that can — and the notice below says so.
  const defaultChoice = resolveDefault(
    roster.engines.filter((e) => engines.includes(e.id)),
    config?.agent_defaults?.default_engine,
    "new",
  );
  // The project's agent, when it can start a session here; otherwise the global default applies
  // (and its own unavailable-default notice), never a guess.
  const projectEngine =
    projectDefaults.engine &&
    resolveDefault(
      roster.engines.filter((e) => engines.includes(e.id)),
      projectDefaults.engine,
      "new",
    ).engine === projectDefaults.engine
      ? projectDefaults.engine
      : null;
  // API first (#1728): the default agent picks a FAMILY, and the server's family decision picks
  // its client — a ready API client, else the console — unless this device remembers the
  // operator's own pick for that family (`remembered_explicit`; a remembered client that can no
  // longer start is ignored, `remembered_stale`). A tile picked here, a project's own agent or a
  // specialist are explicit choices and are never replaced. An older server sends no families:
  // then nothing here applies and the default is exactly the one before.
  const [remembered, setRemembered] = useState(() => readFamilyChoices());
  // Whether the agent on the form was picked by a tile here (rather than a specialist or a draft):
  // only such a pick is remembered for its family once it starts.
  const [tilePicked, setTilePicked] = useState(false);
  // The agent TILE tapped on this form (#2282): a family key, never a client. A tile chooses the
  // agent, not its mode, so its client is resolved LIVE from the family decision below: a roster
  // refresh that moves the family's default moves the form with it, visibly, and the create keeps
  // stating that family's own provenance (`automatic`, or `explicit` for a remembered pick) —
  // never an operator override the operator did not make. Kept through the New project detour.
  const [familyTap, setFamilyTap] = useState<string | null>(restore.draft?.familyChoice ?? null);
  // The roster is loaded once per app; readiness moves (a sign-in, an update), so the form asks
  // again on arrival. The create re-checks anyway, and refuses a default that moved (409 / 4412).
  useEffect(() => {
    void reloadRoster();
  }, []);
  // The CONFIGURED agent's family decides first: a stored default whose own client cannot start
  // (an unready API client) stands in with another client of the SAME family (its console), never
  // with whatever agent happens to come first in roster order. Only when no client of that family
  // can start does the cross-family fallback (`resolveDefault`) choose — and then its family.
  const storedDefault = config?.agent_defaults?.default_engine ?? null;
  const storedFamily = storedDefault ? familyOf(storedDefault) : undefined;
  const pickFor = (fam: NonNullable<ReturnType<typeof familyOf>>) =>
    pickInFamily(fam, engines, rememberedFor(remembered, fam.family));
  const storedPick = storedFamily ? pickFor(storedFamily) : null;
  const fallbackFamily = defaultChoice.engine ? familyOf(defaultChoice.engine) : undefined;
  const globalPick = storedPick?.engine ? storedPick : fallbackFamily ? pickFor(fallbackFamily) : null;
  // The global default as it resolves here: the family's client, else the plain resolver's.
  const globalEngine = globalPick?.engine ?? defaultChoice.engine;
  const runtimeOf = (id: string) => engineInfo(id)?.runtime;
  const unavailable = config?.unavailable_clients ?? [];
  // What a tap on each agent tile selects: the family's preselected client (API first where it can
  // start, else the device's remembered pick or the console standing in) — and with no family
  // decision (an older server), its first offered API client, else its first client.
  const familyDefaults: Record<string, string> = {};
  for (const group of groupFamilies(engines, unavailable)) {
    const fam = group.offered.length ? familyOf(group.offered[0]) : undefined;
    const picked = fam ? pickFor(fam).engine : null;
    const target =
      (picked && group.offered.includes(picked) ? picked : null) ??
      group.offered.find((id) => runtimeOf(id) === "api") ??
      group.offered[0];
    if (target) familyDefaults[group.key] = target;
  }
  // The tapped tile's family decision, resolved now (not when it was tapped).
  const tapFamily = familyTap ? roster.families.find((f) => f.family === familyTap) : undefined;
  const tapPick = !engineChoice && tapFamily ? pickFor(tapFamily) : null;
  const tapEngine = engineChoice || !familyTap ? "" : (familyDefaults[familyTap] ?? "");
  const familyPick =
    !engineChoice && !tapEngine && !projectEngine && globalPick?.engine ? globalPick : null;
  const engine =
    engineChoice ||
    tapEngine ||
    projectEngine ||
    familyPick?.engine ||
    defaultChoice.engine ||
    engines[0] ||
    "";
  // The family decision the form is showing, for its remembered / stale hints: a tapped tile's, else
  // the global default's.
  const shownPick = tapPick?.engine === engine ? tapPick : familyPick;
  // What the create states about the client it names: the family's automatic default (refused by
  // the server if that default has moved since this screen) or the operator's explicit choice
  // (honoured while it can start). Unsaid when the server gave no families (an older server).
  const createChoice: "automatic" | "explicit" | undefined = !familyOf(engine)
    ? undefined
    : engineChoice
      ? "explicit"
      : tapEngine
        ? tapPick?.engine === engine
          ? tapPick.choice
          : "explicit"
        : projectEngine
          ? "explicit"
          : familyPick?.engine === engine
            ? familyPick.choice
            : undefined;
  // Each family's preselected client carries its mark on its tile (#1728 mockup).
  const familyMarks: Record<string, { word: string; sub?: string }> = {};
  for (const fam of roster.families) {
    const pick = pickInFamily(fam, engines, rememberedFor(remembered, fam.family));
    const mark = familyMark(pick);
    if (pick.engine && mark) familyMarks[pick.engine] = mark;
  }
  // A pick made on a tile here is remembered for its family once it starts, so an explicit
  // Terminal pick keeps overriding the API preselection — also when the API client becomes ready
  // LATER (a Terminal pick made while it stood in as the default is still the operator's choice).
  // Only an explicit pick of the family's API default forgets it: the default applies again.
  const noteExplicitPick = () => {
    if (!tilePicked) return;
    const fam = familyOf(engine);
    if (!fam || !fam.clients.some((c) => engineInfo(c)?.runtime === "api")) return;
    const apiDefault =
      engine === fam.interactive_default.engine && engineInfo(engine)?.runtime === "api";
    rememberFamilyChoice(fam.family, apiDefault ? null : engine);
    setRemembered(readFamilyChoices());
  };
  const forgetFamilyPick = (family: string) => {
    rememberFamilyChoice(family, null);
    setRemembered(readFamilyChoices());
  };
  const isApi = runtimeOf(engine) === "api";
  const apiSource = engineInfo(engine)?.api?.source ?? "";
  const apiCanBypass = isApi && engineInfo(engine)?.api?.can_bypass === true;
  // An API client follows the SAME stored default as a console agent (#1473, operator
  // decision superseding #1339's "unticked by default"): the form's own choice, bound to the engine
  // it was made for, wins for this one create. Only a client whose adapter maps it can skip at all.
  // FAIL CLOSED (adopted from #1457): until a loaded config SAYS the default is on (`=== true` —
  // the server always sends the stored boolean), an API client starts guarded. A missing or
  // late config can never turn a Start already on screen into a skip.
  //
  // A project's permission default (#1508) sits between the two. Its `false` always applies (it is
  // the narrower value). Its `true` applies only from a CONFIRMED project list and a loaded config —
  // a cached list may name a project whose default has since changed, and a form on screen before
  // either has settled must never turn into a skip. `fresh` alone is not confirmation: a FAILED
  // revalidation settles it too and keeps the cached list, which then lets Start go ahead (Hermes
  // on #1532) — so a failed read is no confirmation either.
  const projectBypass =
    projectDefaults.bypass === false ||
    (projectDefaults.bypass === true && projectsFresh && !picker.failed && !!config)
      ? projectDefaults.bypass
      : undefined;
  const bypass = isApi
    ? apiCanBypass &&
      (apiBypassChoice?.engine === engine
        ? apiBypassChoice.value
        : projectBypass !== undefined
          ? projectBypass
          : config?.agent_defaults?.bypass === true)
    : (bypassChoice ?? projectBypass ?? config?.agent_defaults?.bypass ?? true);
  const bypassFromProject =
    projectBypass !== undefined &&
    (isApi ? apiBypassChoice?.engine !== engine : bypassChoice === null);
  const setBypass = (value: boolean) =>
    isApi ? setApiBypassChoice({ engine, value }) : setConsoleBypass(value);

  // The model (#1189), BOUND to the engine it was chosen for: switching engine — by the select or
  // by the default resolving differently — reads as `default` again, never as a model the other
  // engine happens to share a name with. A choice the server no longer offers is sent as chosen and
  // refused there (4422), never quietly swapped for `default` here.
  const [modelChoice, setModelChoice] = useState<{ engine: string; model: string } | null>(
    restore.draft?.modelChoice ?? null,
  );
  // A native API client's models come from its own CLI (#1313); a console agent's from the
  // roster. Each option is what is sent (`id`) and what is shown. Every API client's list is
  // asked for on arrival and kept above the router (#1503), so choosing one paints its last list
  // at once and revalidates behind it; only a client never answered shows "asking…".
  usePrefetchStructuredModels(engines.filter((id) => runtimeOf(id) === "api"));
  const apiModels = useStructuredModels(isApi ? engine : null);
  const apiList = isApi ? apiModels.list : null;
  // The operator's new-session defaults for this API client (#1407) only PRESELECT: what the form
  // shows is what is sent, and a value the client stopped offering is named, never preselected.
  //
  // A project's model (#1508) belongs to the project's OWN agent: it applies only while that agent
  // is the one on the form, and then replaces the global per-client default as the preselection —
  // through the same resolver, so a model the client stopped offering is named, never preselected.
  const projectModel: SessionDefault | null =
    projectEngine && projectEngine === engine && projectDefaults.model
      ? { model: projectDefaults.model, effort: projectDefaults.effort ?? null }
      : null;
  const savedDefault = isApi
    ? (projectModel ?? config?.agent_defaults?.session_defaults?.[engine])
    : undefined;
  const preset = resolveSessionDefault(savedDefault, apiList);
  // The saved defaults as the hint names them: `model · effort`.
  const savedSummary = savedDefault
    ? `${savedDefault.model}${savedDefault.effort ? ` · ${savedDefault.effort}` : ""}`
    : "";
  // A terminal agent's project model preselects only while the roster still offers it.
  const consolePreset =
    !isApi && projectModel && offeredModels(engine).some((m) => m.id === projectModel.model)
      ? projectModel.model
      : null;
  const model =
    modelChoice?.engine === engine
      ? modelChoice.model
      : ((isApi ? preset.model : consolePreset) ?? "default");
  const modelFromProject =
    !!projectModel && modelChoice?.engine !== engine && model === projectModel.model;
  // The level (#1407) is bound to the engine AND model it was chosen for: a model change reads as
  // that model's preselection (or its own level) again, never a level another model offers.
  const [effortChoice, setEffortChoice] = useState<
    { engine: string; model: string; effort: string } | null
  >(restore.draft?.effortChoice ?? null);
  const levels = isApi ? levelsOf(apiList, model) : [];
  const presetEffort = model === preset.model ? preset.effort : null;
  const effort =
    effortChoice?.engine === engine && effortChoice.model === model
      ? effortChoice.effort
      : (presetEffort ?? "default");
  const effortFromProject =
    modelFromProject &&
    !(effortChoice?.engine === engine && effortChoice.model === model) &&
    !!projectModel?.effort &&
    effort === projectModel.effort;
  // Where the saved defaults come from, said in the defaults hint below.
  const defaultsProject = projectModel ? (selectedProject?.name ?? t("newSession.form.projectFallback")) : null;
  const changedFromDefaults =
    preset.model !== null &&
    (model !== preset.model || effort !== (presetEffort ?? "default"));
  const models: { id: string; text: string }[] = isApi
    ? (apiList?.models ?? []).map((m) => ({
        id: m.id,
        text: m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id,
      }))
    : offeredModels(engine).map((m) => ({
        id: m.id,
        text: m.aliases.length ? `${m.id} (${m.aliases.join(", ")})` : m.id,
      }));
  const modelSelect = engineInfo(engine)?.model_select;

  // Start from a specialist (#1693 S4b): choosing one preselects its agent, model and effort as
  // this form's own choices (so they outrank the project's and the global defaults). The binding
  // holds only while the form still shows exactly those: any change and the launch is a plain
  // session — each agent, model or effort change drops the choice, and a binding the form no
  // longer matches is never sent (the server would refuse it).
  const [specialists, setSpecialists] = useState<SpecialistList | null>(null);
  const [poolFailed, setPoolFailed] = useState(false);
  useEffect(() => {
    let live = true;
    // Any failure — a refused read, or a client that throws before it even asks — is "no pool":
    // the form is a plain New session, as before. It never takes the form down with it.
    Promise.resolve()
      .then(() => api.specialists())
      .then((l) => {
        if (!live) return;
        // Only a pool that is one: anything else (an older server, a stub) is "no pool".
        if (Array.isArray(l?.specialists)) setSpecialists(l);
        else setPoolFailed(true);
      })
      .catch(() => {
        if (live) setPoolFailed(true);
      });
    return () => {
      live = false;
    };
  }, []);
  const [specialistChoice, setSpecialistChoice] = useState<SpecialistBinding | null>(null);
  // A choice carried through the New project detour: honoured only as it was (the same version,
  // still startable) once the pool has answered; until then Start waits for it.
  const [restoredSpecialist, setRestoredSpecialist] = useState(
    restore.draft?.specialistChoice ?? null,
  );
  // Only an agent whose launch carries the binding can host one: a chat conversation can't.
  const specialistChoices = specialistOptions(
    specialists,
    engines,
    engines.filter((id) => runtimeOf(id) !== "chat"),
  );
  const restoredBinding =
    restoredSpecialist && specialists ? restoreBinding(specialistChoices, restoredSpecialist) : null;
  const awaitingRestoredSpecialist = !!restoredSpecialist && !specialists && !poolFailed;
  const restoredSpecialistLost =
    !!restoredSpecialist && (poolFailed || (!!specialists && !restoredBinding));
  const chosenSpecialist = specialistChoice ?? restoredBinding;
  const specialist =
    chosenSpecialist && bindingHolds(chosenSpecialist, { engine, model, effort, isApi })
      ? chosenSpecialist
      : null;
  const dropSpecialist = () => {
    setSpecialistChoice(null);
    setRestoredSpecialist(null);
  };
  const chooseSpecialist = (id: string) => {
    const option = specialistChoices.find((o) => o.id === id);
    setRestoredSpecialist(null);
    if (!option || option.blocked) {
      setSpecialistChoice(null);
      return;
    }
    const b = bindingOf(option.spec);
    setEngineChoice(b.engine);
    setFamilyTap(null);
    setTilePicked(false); // the specialist chose this agent, not the operator's own pick
    setModelChoice({ engine: b.engine, model: b.model });
    setEffortChoice({ engine: b.engine, model: b.model, effort: b.effort ?? "default" });
    setApiBypassChoice(null);
    setSpecialistChoice(b);
  };


  // Library skills for a plain session (#2849). A Library that can't be read, or is empty, shows no
  // field; an id that left the Library is dropped (until it answers, a restored choice stands and
  // the server checks it). Kept, and not sent, while the form can't use it.
  const [librarySkills, setLibrarySkills] = useState<SkillChoice[] | null>(null);
  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => api.localSkills())
      .then((l) => {
        if (live) setLibrarySkills(Array.isArray(l?.skills) ? skillChoices(l.skills) : []);
      })
      .catch(() => {
        if (live) setLibrarySkills([]);
      });
    return () => {
      live = false;
    };
  }, []);
  const [skillIds, setSkillIds] = useState<string[]>(restore.draft?.skills ?? []);
  const chosenSkills = skillIds.filter(
    (id) => !librarySkills || librarySkills.some((s) => s.id === id),
  );
  const skillsBlocked = specialist
    ? t("newSession.skills.withSpecialist")
    : engineInfo(engine)?.tools?.mcp
      ? null
      : t("newSession.skills.cannotLoad", { agent: engineLabel(engine) });
  const skills = skillsBlocked ? [] : chosenSkills;

  // The restore is one-shot: drop it from the history entry (keeping the map return), so a later
  // Back/Forward onto this entry does not re-select the project or re-apply the draft.
  useEffect(() => {
    if (!restore.draft && !restore.selectProjectId && !arrivedStale) return;
    navigate(location.pathname, {
      replace: true,
      state: returnToMap ? { returnTo: MAP_PATH } : null,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on mount
  }, []);
  // Folder: the project's default, else the legacy global default — never a per-session choice
  // (#1458). `||`, not `??`, between the project's folder and the legacy pref: a folderless project
  // stores "" (#448 back-compat), and "" is a *missing* folder, not a chosen one — fall through to
  // the legacy cwd (#615 Phase 2 edge case). A stale draft's old `cwdOverride` is not even read
  // (`readDraft` drops it): invisible state never picks the launch directory.
  const cwd = selectedProject?.default_folder || config?.default_project || "";
  // The "using your global default" note (#1436) lives in the start summary (#1458): the folder
  // the project does not own needs saying, and that line is where the launch is read.
  const usingGlobalDefault = !!cwd && !selectedProject?.default_folder;

  // Creating a project is the New project wizard's job (#1187). It carries this form's draft so
  // finishing — or cancelling — brings the form back exactly as it is now.
  const draft: NewSessionDraft = {
    engineChoice,
    // A tapped agent tile survives the detour as the FAMILY (#2282), resolved again on return.
    ...(familyTap && !engineChoice ? { familyChoice: familyTap } : {}),
    bypassChoice,
    returnTo: returnToMap ? MAP_PATH : null,
    projectChoice,
    ...(modelChoice ? { modelChoice } : {}),
    ...(effortChoice ? { effortChoice } : {}),
    // A GUARDED API choice survives the detour (#1505); a skip choice never does.
    ...(apiBypassChoice?.value === false ? { apiGuardedEngine: apiBypassChoice.engine } : {}),
    // The chosen specialist survives the detour, re-checked on the way back (#1693).
    ...(specialist ? { specialistChoice: { id: specialist.id, version: specialist.version } } : {}),
    ...(skillIds.length ? { skills: skillIds } : {}),
  };
  const wizardState: WizardEntryState = { from: "new-session", draft };
  // …and the browser's Back too: before pushing the wizard, the draft is written into THIS entry's
  // state, so returning to it (Back, a phone's back gesture) restores the form as well. The replace
  // is awaited — under the data router `navigate` resolves once it commits — because a push issued
  // in the same tick would interrupt it.
  const openWizard = async (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    await navigate(location.pathname, {
      replace: true,
      state: {
        ...(returnToMap ? { returnTo: MAP_PATH } : {}),
        restoreDraft: draft,
      },
    });
    await navigate(NEW_PROJECT_PATH, { state: wizardState });
  };

  // Nothing launches on a guessed capability (#853 P4): until the roster says whether this engine
  // pins or adopts its id, Start waits. `roster` is read so this re-evaluates when it lands.
  const mintKnown = roster.loaded && mintsOwnId(engine) !== undefined;
  // A saved API default is shown while the client's list is still answering, but nothing starts
  // on it until that list has vouched for it (#1407 PR review): a quick Start must never send the
  // value the screen would then have called stale. Only with NO list for the client (#1503): a
  // cached one vouches, and its background refresh never holds Start.
  const awaitingDefaults = isApi && !!savedDefault && preset.pending && modelChoice?.engine !== engine;
  const checkingSaved = awaitingDefaults && apiList === null && model !== "default";
  const refreshing = isApi && apiList?.status === "ok" && !!apiList.stale && !apiList.refresh_error;
  const refreshFailed =
    isApi && apiList?.status === "ok" && !!(apiList.refresh_error || apiModels.error);
  // A project selection is launched only from a CONFIRMED list (#1436): until this mount's
  // revalidation settles, Start waits — a few ms with the count-free read. "No project", chosen
  // explicitly, has nothing to confirm.
  //
  // Keyed on the operator's CHOICE, not on `projectSel`: before the first list lands `projectSel` is
  // "" only because nothing is known yet, and launching then would skip the starred project that
  // is about to appear (Hermes on #1437, finding 1). Only an explicit "No project" skips the wait.
  const awaitingProjects = !projectsFresh && projectChoice !== "";
  // An explicit choice the list cannot vouch for — not in it, and the refresh failed — has no known
  // folder, so it never launches: not into the global default, not stamped onto an unrelated
  // folder (Hermes on #1437, finding 2). A project the wizard just created is not this case: its
  // create put it in the picker's cache (`api.createProject`).
  const unconfirmedChoice =
    !!projectChoice && picker.failed && !entities.some((p) => p.id === projectChoice);
  // A skip-capable API agent waits for the config (Hermes on #1473): its skip choice starts at the
  // stored default, so until that is known the box would read guarded and then flip — Start must
  // only ever send what the screen has settled on.
  const awaitingConfig = isApi && apiCanBypass && !config;
  const canStart = Boolean(
    engine &&
      cwd &&
      mintKnown &&
      !awaitingDefaults &&
      !awaitingProjects &&
      !awaitingConfig &&
      !unconfirmedChoice &&
      !awaitingRestoredSpecialist,
  );

  const [startError, setStartError] = useState<Said | null>(() =>
    arrivedStale ? keep("newSession.form.staleDefault", { reason: arrivedStale }) : null,
  );
  useEffect(() => {
    if (!arrivedStale) return;
    void reloadRoster();
    refreshConfig();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on arrival
  }, []);
  // Chat creation is single-flight (Hermes on #1219): each `/api/chat/new` mints and persists a
  // conversation, so a second click while one is pending would create a duplicate. The ref is
  // the reservation (set before the await, so a same-tick double click is caught); the state
  // disables the button. `mounted` stops a late completion from navigating after the operator
  // has left the form.
  const chatStarting = useRef(false);
  const [startingChat, setStartingChat] = useState(false);
  // A create in flight holds the modal open (#1648): closing it would drop the outcome's window.
  useEffect(() => onBusy?.(startingChat), [startingChat, onBusy]);
  // ...and so does every route-leaving link in this form (Hermes on #1717): a detour (New
  // project, Settings, a previous session) unmounts the form, and the create's answer would then
  // open nothing although the server made the session. Caught on the way DOWN, so neither the
  // link's own handler nor its navigation runs; a keyboard Enter on a link is a click too.
  // The one exception is "Open previous session" (`data-during-create`): it opens the very create
  // this one is retrying, under the same operation id, and its recovery slot outlives the form
  // (#1373), so leaving loses nothing.
  const holdLinksWhileCreating = (e: MouseEvent<HTMLDivElement>) => {
    if (!startingChat) return;
    const link = (e.target as Element).closest?.("a[href]");
    if (!link || link.hasAttribute("data-during-create")) return;
    e.preventDefault();
    e.stopPropagation();
  };
  const forgetRecovered = () => {
    // Opening may navigate during a retry, but its identity must survive a lost response.
    if (!recovered || chatStarting.current) return;
    if (isStoredAttempt(recovered)) writePendingCreate(null);
    setRecovered(null);
  };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A `chat` engine (#1209) launches nothing: its conversation is created on the server, which
  // mints the id, and the session opens like any other.
  const startChat = async () => {
    if (chatStarting.current) return;
    chatStarting.current = true;
    setStartingChat(true);
    setStartError(null);
    try {
      const { id: key } = await api.chatNew(engine, cwd);
      noteExplicitPick();
      if (!mounted.current) return;
      const id = key.slice(key.indexOf(":") + 1);
      openLaunched({ key, engine, id, title: t("newSession.form.newSessionTitle") });
      const owningId = owningProjectId(cwd, entities);
      if (projectSel && projectSel !== owningId) {
        api.setSessionProject(key, projectSel).catch(() => {});
      }
    } catch (e) {
      if (!mounted.current) return;
      setStartError(
        e instanceof ApiError && e.message ? e.message : keep("newSession.form.chatFailed"),
      );
    } finally {
      chatStarting.current = false;
      if (mounted.current) setStartingChat(false);
    }
  };

  // A native API client (#1311) is created on the server too, through the structured route — the
  // shared `createStructuredSession` (#1739), which owns the operation id, its recovery slot and the
  // two-phase skip start. The model (#1313), level (#1407), specialist (#1693) and permission mode
  // (#1339) are part of the create's identity: choosing another one is another create.
  const latestStart = useRef<() => Promise<void>>(async () => {});
  const startStructured = async () => {
    if (chatStarting.current) return;
    chatStarting.current = true;
    setStartingChat(true);
    setStartError(null);
    const skip = apiCanBypass && bypass;
    try {
      const key = await createStructuredSession({
        engine,
        cwd,
        model,
        effort,
        bypass: skip,
        ...(specialist ? { specialist: { id: specialist.id, version: specialist.version } } : {}),
        ...(skills.length ? { skills } : {}),
        ...(createChoice ? { choice: createChoice } : {}),
      });
      noteExplicitPick();
      if (!mounted.current) return;
      const id = key.slice(key.indexOf(":") + 1);
      openLaunched({ key, engine, id, title: t("newSession.form.newSessionTitle") });
      const owningId = owningProjectId(cwd, entities);
      if (projectSel && projectSel !== owningId) {
        api.setSessionProject(key, projectSel).catch(() => {});
      }
    } catch (e) {
      // A refusal has released its slot (the helper); the server's reason is shown below. It may
      // mean the client's list moved on (a CLI upgrade), so the cached list is asked again rather
      // than offered as it was (#1503).
      if (e instanceof ApiError && e.status === 422) {
        void structuredModelsStore.revalidate(engine, { force: true });
      }
      if (!mounted.current) return;
      if (isSessionLimit(e)) {
        setStartError(e instanceof Error ? e.message : keep("newSession.form.limitReached"));
        // Asks the form as it is THEN, not this attempt's closure: a Skip choice covers one create
        // and was just reset (below), and a retry must not spend it behind a guarded form.
        openSessionLimit(() => {
          if (mounted.current) void latestStart.current();
        });
        return;
      }
      // The automatic default moved between this screen and Start (#1728): nothing was started.
      // Ask the roster again, so the form shows the new default, and say so — never launch it
      // without the operator seeing it.
      if (e instanceof ApiError && e.status === 409 && isStaleDefault(e.record)) {
        refreshAgents();
        setStartError(keep("newSession.form.staleDefault", { reason: e.message }));
        return;
      }
      const reason = e instanceof ApiError && e.message ? e.message : keep("newSession.form.startFailed");
      setStartError(
        skip && !(e instanceof ApiError && e.status < 500)
          ? keep("newSession.form.startFailedThenSkip", { reason, skip: keep("newSession.form.startFailedSkip") })
          : reason,
      );
    } finally {
      chatStarting.current = false;
      if (mounted.current) {
        setStartingChat(false);
        // A choice on this form covers ONE create (Hermes on #1341, review 5876): after any skip
        // attempt, whatever its outcome, the form falls back to the stored default (#1473).
        if (skip) setApiBypassChoice(null);
      }
    }
  };

  /** The launched session, handed to the host, which decides where it opens (#1648). */
  const openLaunched = (seed: WindowSeed, fresh?: FreshSession) =>
    onLaunched(fresh ? { seed, fresh } : { seed });

  // The agents changed under the form (#1728): ask the server again for the roster AND the startable
  // list, so the form shows the default it would now choose.
  const refreshAgents = () => {
    void reloadRoster();
    refreshConfig();
  };
  useEffect(() => {
    latestStart.current = startStructured;
  });
  const staleWords = (fam: NonNullable<ReturnType<typeof familyOf>>): Said => {
    const now = fam.interactive_default.engine;
    return now
      ? keep("newSession.form.defaultMoved", { family: fam.family, agent: engineLabel(now) })
      : keep("newSession.form.defaultGone", { family: fam.family });
  };
  // A terminal launch opens its session page BEFORE the socket is admitted, so an automatic default
  // is confirmed against the server's CURRENT family decision first (#1728): if it moved, the form
  // stays, says so, and Start is the operator's deliberate retry. The socket still refuses a
  // default that moves in the instant between (4412), and that refusal comes back to this form.
  const startConsoleChecked = async () => {
    if (chatStarting.current) return;
    chatStarting.current = true;
    setStartingChat(true);
    setStartError(null);
    try {
      const fresh = await reloadRoster();
      if (!mounted.current) return;
      const fam = familyOf(engine);
      if (fresh === "ok" && fam && fam.interactive_default.engine !== engine) {
        refreshConfig();
        setStartError(staleWords(fam));
        return;
      }
    } finally {
      chatStarting.current = false;
      if (mounted.current) setStartingChat(false);
    }
    launchConsole();
  };

  const start = () => {
    if (!canStart) return;
    if (engineInfo(engine)?.runtime === "api") {
      void startStructured();
      return;
    }
    if (engineInfo(engine)?.runtime === "chat") {
      void startChat();
      return;
    }
    if (createChoice === "automatic") {
      void startConsoleChecked();
      return;
    }
    launchConsole();
  };

  const launchConsole = () => {
    const id = mintNewSessionId(engine);
    if (!id) return;
    const fresh = {
      cwd,
      bypass,
      ...(model === "default" ? {} : { model }),
      ...(specialist ? { specialist: { id: specialist.id, version: specialist.version } } : {}),
      ...(skills.length ? { skills } : {}),
      ...(createChoice ? { choice: createChoice } : {}),
    };
    noteExplicitPick();
    // Back to the map as a window, when that is where this came from AND the workspace has room
    // under the operator's cap. The request is queued on the workspace and drained by the canvas
    // once it has mounted and measured — the anchor and the overlay box are facts only the map
    // has, so it is the map that opens the window.
    //
    // The `hasRoom` half is not a nicety: at capacity the map would refuse the open and raise a
    // notice, and the launch — with the cwd and bypass choice just made on this form — would be
    // gone (Hermes on #939, finding 2). Starting the session is the operator's actual intent, so
    // a full workspace falls back to the ordinary full-screen launch rather than losing it. On the
    // page it does NOT consult `mapReady` (this form replaced the map, so that is already false);
    // in the map's modal it does, since the map is right there (#1648, `openLaunched`).
    openLaunched({ key: `${engine}:${id}`, engine, id, title: t("newSession.form.newSessionTitle") }, fresh);
    // Stamp the project only when it's an explicit choice folder-resolution wouldn't already
    // produce (#361): a redundant owning entity isn't stamped; "" never stamps.
    const owningId = owningProjectId(cwd, entities);
    if (projectSel && projectSel !== owningId) {
      api.setSessionProject(`${engine}:${id}`, projectSel).catch(() => {});
    }
  };

  // Any explicit project choice settles a vanished one; the folder follows the new project.
  const chooseProject = (id: string) => setProjectChoice(id);

  // Ctrl/⌘+Enter starts — but only with focus INSIDE the form (#1437 review). A document-wide
  // listener fired from the sidebar, the top bar or a dialog beside the form, launching an agent
  // the operator never asked for (and Ctrl+Enter on a link is the browser's background-tab
  // gesture). A held key's auto-repeat is ignored: the console path has no in-flight guard of its
  // own.
  const onFormKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || e.repeat || e.defaultPrevented) return;
    // A focused link keeps its own Ctrl+Enter — the browser's open-in-background-tab.
    if ((e.target as Element).closest?.("a[href]")) return;
    // Nothing starts while a modal is up — whatever has focus: a dialog renders outside this form,
    // and until it moves focus into itself the focus can still sit on a control in here (#1437).
    // The modal that HOSTS this form (#1648) is not such a dialog: any other one still blocks.
    const own = e.currentTarget.closest('[aria-modal="true"]');
    const modals = Array.from(document.querySelectorAll('[aria-modal="true"]'));
    if (modals.some((m) => m !== own)) return;
    e.preventDefault();
    start();
  };

  const permissionNote =
    runtimeOf(engine) === "chat"
      ? ""
      : isApi && !apiCanBypass
        ? t("newSession.form.asks")
        : bypass
          ? t("newSession.form.skips")
          : t("newSession.form.asks");

  return (
    <div className={styles.landing}>
      <div
        className={styles.form}
        data-new-session-form
        data-creating={startingChat || undefined}
        onKeyDown={onFormKeyDown}
        onClickCapture={holdLinksWhileCreating}
      >
        <div className={styles.scroll}>
        <div className={styles.card}>
        {!inModal && (
          <>
            <div className={styles.brandHero}>
              <div className={styles.wordmark}>
                {asIs("Battle")}
                <b>{asIs("Lab")}</b>
              </div>
              <p className={styles.tagline}>{asIs("Command & Code")}</p>
            </div>
            <h1>{t("newSession.form.heading")}</h1>
          </>
        )}

        {/* Two columns on a wide screen (#1473): what runs on the left, where it runs on
            the right. A narrower pane stacks them; Start stays in the pane's footer. */}
        <div className={styles.columns}>
        <div className={styles.column}>
        {specialistChoices.length > 0 && (
          <section className={styles.section} aria-labelledby="new-session-specialist-head">
            <h2 id="new-session-specialist-head" className={styles.sectionHead}>
              {t("newSession.form.specialistHead")}
            </h2>
            <label className={styles.field}>
              <span>{t("newSession.form.specialist")}</span>
              <select
                aria-label={t("newSession.form.specialist")}
                data-testid="new-session-specialist"
                value={specialist?.id ?? ""}
                onChange={(e) => chooseSpecialist(e.target.value)}
              >
                <option value="">{t("newSession.form.specialistNone")}</option>
                {specialistChoices.map((o) => (
                  <option key={o.id} value={o.id} disabled={o.blocked !== null}>
                    {o.text}
                  </option>
                ))}
              </select>
            </label>
            {specialist && (
              <p className={styles.hint} data-testid="new-session-specialist-note">
                {bindingNote(specialist)}
              </p>
            )}
          </section>
        )}
        {restoredSpecialistLost && (
          <p className={styles.hint} role="status" data-testid="new-session-specialist-dropped">
            {t("newSession.form.specialistDropped")}
          </p>
        )}
        {(engines.length > 1 || unavailable.length > 0) && (
          <section className={styles.section} aria-labelledby="new-session-agent-head">
            <h2 id="new-session-agent-head" className={styles.sectionHead}>
              {t("newSession.form.agentHead")}
            </h2>
            <AgentTiles
              engines={engines}
              familyDefaults={familyDefaults}
              onFamily={(key) => {
                // Another agent: its family's preselected client, resolved live — not an explicit
                // mode pick, so nothing is remembered for it.
                setEngineChoice("");
                setFamilyTap(key);
                setTilePicked(false);
                dropSpecialist();
                setModelChoice(null);
                setApiBypassChoice(null);
              }}
              unavailable={unavailable}
              value={engine}
              defaultEngine={globalEngine ?? ""}
              projectEngine={projectEngine ?? ""}
              marks={familyMarks}
              onReaffirm={(id) => {
                // Choosing the preselected client explicitly: remembered once it starts, and sent
                // as `explicit`. Model, effort and permission choices stay as they are.
                setEngineChoice(id);
                setFamilyTap(null);
                setTilePicked(true);
              }}
              onChange={(id) => {
                setEngineChoice(id);
                setFamilyTap(null);
                setTilePicked(true);
                dropSpecialist(); // another agent: a plain session
                setModelChoice(null); // a model belongs to the engine it was chosen for
                setApiBypassChoice(null); // a skip choice never survives an agent change (Hermes 5913)
              }}
            />
            {shownPick?.reason === "remembered_explicit" && (
              <p className={styles.hint} data-testid="new-session-remembered">
                {rich(
                  t("newSession.form.remembered", protect({
                    agent: engineLabel(shownPick.engine ?? ""),
                    family: shownPick.family.family,
                  })),
                  [(x) => <b>{x}</b>],
                )}{" "}
                <button
                  type="button"
                  className={styles.linkButton}
                  data-testid="new-session-use-default"
                  onClick={() => forgetFamilyPick(shownPick.family.family)}
                >
                  {engineInfo(shownPick.family.interactive_default.engine ?? "")?.runtime === "api"
                    ? t("newSession.form.useApi")
                    : t("newSession.form.useDefault")}
                </button>
              </p>
            )}
            {shownPick?.stale && (
              <p className={styles.hint} role="status" data-testid="new-session-remembered-stale">
                {rich(
                  t("newSession.form.rememberedStale", protect({
                    family: shownPick.family.family,
                    agent: engineLabel(shownPick.stale.engine),
                    why: shownPick.stale.why,
                  })),
                  [(x) => <b>{x}</b>],
                )}
                {shownPick.engine
                  ? ` ${t("newSession.form.startingInstead", { agent: engineLabel(shownPick.engine) })}`
                  : ""}
              </p>
            )}
          </section>
        )}
        {/* The agent catalog, one tap away (#1739): the same Add-agent flow as Settings → Agents. */}
        <div className={styles.addAgentRow}>
          <Link className={`${button.ghost} ${styles.addAgent}`} to={setupPath()} data-testid="new-session-add-agent">
            {t("newSession.form.addAgent")}
          </Link>
        </div>

        {/* A chosen model whose list has since gone (discovery failed, or a restored draft) keeps
            its select, so what will be sent stays visible and `default` stays one click away. */}
        {isApi && apiList && apiList.status !== "ok" && (
          <p className={styles.hint} data-testid="new-session-model-api">
            {t("newSession.form.modelsUnavailable", {
              reason: apiList.reason ?? t("newSession.form.noModelsListed"),
            })}
          </p>
        )}
        {models.length > 0 || model !== "default" ? (
          <label className={styles.field}>
            <span>
              {t("newSession.form.model")}
              {modelFromProject && <ProjectBadge />}
              {/* The server is refreshing the list behind this one (#1503): said, never waited on. */}
              {refreshing && (
                <span className={styles.fieldStatus} data-testid="new-session-model-refreshing">
                  {t("newSession.form.refreshing")}
                </span>
              )}
            </span>
            <select
              aria-label={t("newSession.form.model")}
              data-testid="new-session-model"
              value={model}
              onChange={(e) => {
                dropSpecialist(); // another model: a plain session
                setModelChoice({ engine, model: e.target.value });
              }}
            >
              <option value="default">{t("newSession.form.modelDefault")}</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.text}
                </option>
              ))}
              {/* A restored choice the roster no longer lists stays visible, so what is shown is
                  what will be sent — and refused, rather than silently becoming `default`. */}
              {model !== "default" && !models.some((m) => m.id === model) && (
                <option value={model}>
                  {model}{" "}
                  {isApi && apiList === null ? t("newSession.form.checking") : t("newSession.form.noLongerOffered")}
                </option>
              )}
            </select>
          </label>
        ) : isApi ? (
          apiList === null ? (
            <p className={styles.hint} data-testid="new-session-model-loading">
              {t("newSession.form.modelAsking")}
            </p>
          ) : null
        ) : modelSelect?.configured_elsewhere && engineInfo(engine)?.runtime !== "chat" ? (
          <p className={styles.hint} data-testid="new-session-model-elsewhere">
            {t("newSession.form.modelElsewhere", { agent: engineName(engine) })}
          </p>
        ) : null}

        {checkingSaved && (
          // A saved default no list has confirmed yet (#1503, state d): Start waits for it — but
          // the select stays, so `default` (which needs no list) is one pick away, and any pick
          // ends the wait (#1503 PR review).
          <p className={styles.hint} data-testid="new-session-model-checking">
            {rich(t("newSession.form.checkingSaved", protect({ model })), [(x) => <code>{x}</code>])}
          </p>
        )}
        {refreshFailed && (
          <p
            className={`${styles.hint} ${styles.degraded}`}
            role="status"
            data-testid="new-session-model-refresh-failed"
          >
            <span className={styles.led} aria-hidden="true" />
            {t("newSession.form.refreshFailed", { age: ageText(listAgeMinutes(apiModels), t) })}
          </p>
        )}
        {isApi && (levels.length > 0 || effort !== "default") && (
          <label className={styles.field}>
            <span>
              {t("newSession.form.effort")}
              {effortFromProject && <ProjectBadge />}
            </span>
            <select
              aria-label={t("newSession.form.effort")}
              data-testid="new-session-effort"
              value={effort}
              onChange={(e) => {
                dropSpecialist();
                setEffortChoice({ engine, model, effort: e.target.value });
              }}
            >
              <option value="default">{t("newSession.form.effortDefault")}</option>
              {levels.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
              {effort !== "default" && !levels.includes(effort) && (
                <option value={effort}>
                  {effort}{" "}
                  {apiList === null ? t("newSession.form.checking") : t("newSession.form.noLongerOffered")}
                </option>
              )}
            </select>
          </label>
        )}
        {isApi && savedDefault && (
          <p className={`${styles.hint} ${styles.defaultsHint}`} data-testid="new-session-defaults">
            {`${
              preset.modelStale
                ? t("newSession.form.modelStale", {
                    model: preset.modelStale,
                    agent: engineLabel(apiSource || engine),
                  })
                : preset.unverified
                  ? t("newSession.form.modelUnverified")
                  : preset.effortStale
                    ? t("newSession.form.effortStale", { effort: preset.effortStale, model })
                    : changedFromDefaults
                      ? projectModel
                        ? t("newSession.form.changedProject", { defaults: savedSummary })
                        : t("newSession.form.changedYours", { defaults: savedSummary })
                      : defaultsProject !== null
                        ? preset.pending
                          ? t("newSession.form.fromProject", { project: defaultsProject })
                          : t("newSession.form.fromProjectEdit", { project: defaultsProject })
                        : preset.pending
                          ? t("newSession.form.fromAgent", { agent: engineLabel(engine) })
                          : t("newSession.form.fromAgentEdit", { agent: engineLabel(engine) })
            } `}
            {changedFromDefaults ? (
              <button
                type="button"
                className={styles.linkButton}
                onClick={() => {
                  dropSpecialist();
                  setModelChoice(null);
                  setEffortChoice(null);
                }}
              >
                {t("newSession.form.resetDefaults")}
              </button>
            ) : (
              <Link to={projectModel ? (selectedProject ? projectPath(selectedProject.id, "defaults") : PROJECTS_PATH) : agentPath(engine)}>
                {t("newSession.form.editDefaults")}
              </Link>
            )}
          </p>
        )}

        {roster.loaded && defaultChoice.unavailableDefault && (
          <p className={styles.hint} role="status">
            {unavailableDefaultNotice(defaultChoice.unavailableDefault, globalEngine)}
          </p>
        )}

        </div>
        <div className={styles.column}>
        {/* Project FIRST (#448): it owns the launch folder — each row shows it, and the start
            summary names the one this session resolves to (#1458). */}
        <section className={styles.section} aria-labelledby="new-session-project-head">
          <h2 id="new-session-project-head" className={styles.sectionHead}>
            {t("newSession.form.projectHead")}
          </h2>
          <ProjectList
            projects={picker.projects}
            // With no list at all yet, an untouched choice checks NOTHING: "No project" would only
            // be standing in for a default not known yet — and a checked row cannot be clicked to
            // choose it (#1437 review). A cached list already knows the default.
            value={picker.projects === null && !projectsFresh && projectChoice === null ? null : projectSel}
            starredId={starredId}
            loading={!projectsFresh}
            failed={picker.failed}
            newProjectTo={NEW_PROJECT_PATH}
            newProjectState={wizardState}
            onNewProject={(e) => void openWizard(e)}
            onChange={chooseProject}
            leavesMap={inModal}
          />

          {/* What the project's sessions start with (#1508) — the fields it fills are badged. */}
          {selectedProject && Object.keys(projectDefaults).length > 0 && (
            <p className={styles.hint} data-testid="new-session-project-defaults">
              {rich(
                t("newSession.form.projectDefaults", protect({
                  project: selectedProject.name,
                  defaults: describeLaunchDefaults(projectDefaults, {
                    engine: globalEngine,
                    bypass: config?.agent_defaults?.bypass ?? true,
                  }),
                })),
                [(x) => <b>{x}</b>],
              )}{" "}
              <Link to={projectPath(selectedProject.id, "defaults")}>{t("newSession.form.editProjectDefaults")}</Link>
            </p>
          )}
        </section>

        {!!librarySkills?.length && (
          <section className={styles.section} aria-labelledby="new-session-skills-head">
            <h2 id="new-session-skills-head" className={styles.sectionHead}>
              {t("newSession.skills.head")}
            </h2>
            <SkillsField
              skills={librarySkills}
              chosen={chosenSkills}
              onChange={setSkillIds}
              blocked={skillsBlocked}
            />
          </section>
        )}

        {/* A `chat` agent (#1209) has no tools, so there are no permission prompts to skip. An
            `api` client (#1339) offers it only when the server says its adapter maps it
            (`api.can_bypass`); the create route re-checks. */}
        {runtimeOf(engine) !== "chat" && (!isApi || apiCanBypass) && (
        <label className={styles.checkbox}>
          <input
            type="checkbox"
            checked={bypass}
            onChange={(e) => setBypass(e.target.checked)}
          />
          <span>
            {t("newSession.form.skipPrompts")}
            {bypassFromProject && <ProjectBadge />}
          </span>
        </label>
        )}
        {isApi && apiCanBypass && bypass && (
          <p className={styles.hint} data-testid="api-bypass-warning">
            {t("newSession.form.bypassWarning", { agent: engineLabel(apiSource) })}
          </p>
        )}
        {isApi && recovered?.engine === engine && isStoredAttempt(recovered) && (
          <div className={styles.recovery} role="status" data-testid="api-recovered-create">
            <p>{t("newSession.form.recovered", { agent: engineLabel(recovered.engine) })}</p>
            <div className={styles.recoveryActions}>
              <Link
                to={`/s/${recovered.engine}/${recovered.id}`}
                onClick={forgetRecovered}
                data-during-create=""
              >
                {t("newSession.form.openPrevious")}
              </Link>
              <button
                type="button"
                disabled={startingChat}
                onClick={forgetRecovered}
              >
                {t("newSession.form.dismiss")}
              </button>
            </div>
            <p>{t("newSession.form.dismissNote")}</p>
          </div>
        )}
        </div>
        </div>

        <p className={styles.hint}>
          {t("newSession.form.orOpen")}
        </p>
        {startError && (
          <p className={styles.startError} role="alert" data-testid="start-error">
            {said(t, startError)}
          </p>
        )}
        </div>
        </div>
        <div className={styles.startBar}>
          <p className={styles.summary} data-testid="new-session-summary" data-cwd={cwd}>
            {checkingSaved ? (
              t("newSession.form.summaryCheckingSaved")
            ) : awaitingProjects ? (
              t("newSession.form.summaryCheckingProjects")
            ) : awaitingConfig ? (
              t("newSession.form.summaryLoadingSettings")
            ) : unconfirmedChoice ? (
              t("newSession.form.summaryUnconfirmed")
            ) : engine && cwd ? (
              <>
                {rich(t("newSession.form.summaryStart", protect({ agent: engineLabel(engine), folder: shortCwd(cwd) })), [
                  (x) => <b>{x}</b>,
                  (x) => <code>{x}</code>,
                ])}
                <br />
                {[
                  selectedProject
                    ? t("newSession.form.summaryProject", { project: selectedProject.name })
                    : t("newSession.form.summaryNoProject"),
                  usingGlobalDefault ? t("newSession.form.summaryGlobalFolder") : "",
                  permissionNote,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </>
            ) : selectedProject ? (
              rich(
                inModal
                  ? t("newSession.form.noFolderMap", protect({ project: selectedProject.name }))
                  : t("newSession.form.noFolder", protect({ project: selectedProject.name })),
                [
                  (x) => <Link to={projectPath(selectedProject.id)}>{x}</Link>,
                  (x) => <span className={styles.leavesMap}>{x}</span>,
                ],
              )
            ) : (
              t("newSession.form.pickProject")
            )}
          </p>
          {mapFull && (
            <p className={styles.mapFull} role="status" data-testid="new-session-map-full">
              {rich(t("newSession.form.mapFull"), [(x) => <b>{x}</b>])}
            </p>
          )}
          <button
            type="button"
            className={`${styles.start} shine`}
            disabled={!canStart || startingChat}
            onClick={start}
            aria-keyshortcuts="Control+Enter Meta+Enter"
          >
            {startingChat
              ? t("newSession.form.starting")
              : mapFull
                ? t("newSession.form.startFullScreen")
                : t("newSession.form.startSession")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Marks a field the selected project's session defaults filled (#1508). */
function ProjectBadge() {
  const t = useT();
  return (
    <span className={styles.projectBadge} data-testid="project-badge">
      {t("newSession.form.projectBadge")}
    </span>
  );
}
