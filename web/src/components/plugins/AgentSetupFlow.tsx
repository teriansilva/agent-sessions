import { AgentCatalogStatus } from "../agents/AgentCatalogStatus";
import { useCallback, useEffect, useId, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useBrand } from "../../app/brand";
import { useConfigRefresh } from "../../app/config";
import { reloadRoster } from "../../app/reloadRoster";
import { useEngineRoster } from "../../app/engineRoster";
import { NEW_SESSION_PATH } from "../../lib/routes";
import { AgentEndpointCard } from "../settings/AgentEndpointCard";
import { manifestVersion, olderThanInstalled, setupChanges, staleAgainst, updateEligible } from "../agents/agentStatus";
import { agentPicker } from "./agentPicker";
import { SignInTerminal } from "./SignInTerminal";
import { pluginSignIn } from "./signInTarget";
import { SetupBar } from "./SetupBar";
import { DONE, phaseOf, phaseStatus, screenOf, type Screen } from "./setupPhase";
import { AGENTS_PATH, keptError, pendingOperation, pluginSaid, rejectedOperation, missingOperation, busyOperation, SETUP_STEP, SETUP_STEP_SIGNIN, setupPath, verifiedGeneration } from "./model";
import { api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { PluginActivationPreview, PluginCatalog, PluginGeneration, PluginOperation, PluginReview } from "../../types/plugins";
import button from "../ui/actionButton.module.css";
import s from "./PluginSetup.module.css";
import { asIs } from "../../lib/i18n/asIs";

type Current = <T>(promise: Promise<T>) => Promise<T>;
type Binding = { active: string | null; revision: string | null };

/** The screens in a fixed order: the frame moves focus to the heading whenever the index changes. */
const SCREENS: readonly Screen[] = ["pick", "update", "progress", "signin", "error", "resume", "turnon", "done"];

/** What a host draws around the flow: the route draws `WizardShell` (no step rail) with its leave
 *  guard; the setup wizard's Agents step draws the compact embedded frame below. The flow's own
 *  actions are in `body`. */
export interface SetupFrame {
  /** The screen shown (an index into a fixed order): the heading takes focus when it changes. */
  at: number;
  heading: string;
  /** Something would be lost by leaving: the route's leave guard. */
  dirty: boolean;
  leaveTitle: string;
  leaveMessage: string;
  /** The installation is enabled: there is nothing left to do here. */
  enabled: boolean;
  body: ReactNode;
}

/** THE Add-agent flow (#1739, one bar since #2619): pick an agent, one Install click, and a bar
 *  that runs Download → Check → Turn on through the existing server operations (review + install,
 *  verify, activation preview + activate). Sign in appears only when the check fails and the agent
 *  has a sign-in command; an error stops the bar where it failed and offers Try again from there.
 *  Update (`?update=1`) is one confirmation, then the same bar.
 *
 *  The chain lives in this mount only: leaving never enables anything, and a reload reads the
 *  operation back and continues nothing on its own (Finish setup is one click again). Every
 *  activation is bound to the roster state read at the operator's click (#1741), and the server
 *  still requires a full verification before it.
 *
 *  Its state is a setup QUERY (`?plugin=…&generation=…&operation=…`). Query IDs locate durable
 *  server records: opening a query only reads, it never replays work. The route passes the URL's
 *  query (`search`) and replaces it on every pin (`onNavigate`), so a reload or Back reads the same
 *  operation; an embedded host passes nothing and the flow keeps the query in its own state, while
 *  the server keeps the operation (readable later from Settings → Agents). */
export function AgentSetupFlow({
  plugin,
  query,
  search: hostSearch,
  onNavigate,
  onDone,
  onCancel,
  exitTo,
  onSigninLive,
  autoStart = false,
  hold = false,
  onActivity,
  frame: Frame = EmbeddedFrame,
}: {
  /** Embedded: the operator already pressed Install on this agent's row. That click is the
   *  Install click, so the flow opens on the bar instead of asking again. */
  autoStart?: boolean;
  /** Embedded: another agent's setup holds the server's one operation slot. This flow starts
   *  nothing until it is free. */
  hold?: boolean;
  /** Embedded: what this flow is doing, for the host's queue. */
  onActivity?: (state: "working" | "queued" | "idle") => void;
  /** Open on this agent. Embedded, the agent is fixed: the pick screen offers no other. */
  plugin?: string;
  /** Embedded: the setup query to open with (a status action's), e.g. `?operation=…`. */
  query?: string;
  /** Route: the URL's query, which this flow then follows (Back / Forward is a fresh view). */
  search?: string;
  /** Route: replace the URL with this setup path. Absent ⇒ the query lives in this flow's state. */
  onNavigate?: (path: string) => void;
  /** Called once the installation has been enabled here. */
  onDone?: () => void;
  /** Embedded: told whether a sign-in terminal is live. Unmounting the flow then closes the
   *  terminal and interrupts the vendor's sign-in, so a host confirms before it leaves (#1739). */
  onSigninLive?: (live: boolean) => void;
  /** Embedded: close the flow. The server operation, if any, continues. */
  onCancel?: () => void;
  /** Route: where Cancel / Back to agents leads (a link, so the page's leave guard applies). */
  exitTo?: string;
  /** The host frame drawn around the flow (the route's `WizardShell`). Absent ⇒ the embedded frame. */
  frame?: ComponentType<SetupFrame>;
}) {
  const t = useT();
  const product = useBrand().name;
  const [ownSearch_, setOwnSearch] = useState(() => query ?? (plugin ? `?${new URLSearchParams({ plugin })}` : ""));
  const search = hostSearch ?? ownSearch_;
  // Embedded, the agent is the host's (the row's) — fixed for the flow's whole life, whatever the
  // query says: a "View operation" query names no agent, and a retry after a failure must not
  // turn one agent's row into a picker for another (Hermes 7251).
  const lockedPlugin = hostSearch === undefined ? plugin : undefined;
  const locked = !!lockedPlugin;
  const radioName = useId();
  const refreshConfig = useConfigRefresh();
  const roster = useEngineRoster();
  const [catalog, setCatalog] = useState<PluginCatalog | null>(null);
  const [selected, setSelected] = useState(() => lockedPlugin ?? new URLSearchParams(search).get("plugin") ?? "");
  const [local, setLocal] = useState("");
  const [adopted, setAdopted] = useState("");
  const [reviewDraft, setReview] = useState<PluginReview | null>(null);
  const [generation, setGeneration] = useState<string | null>(null);
  const [operation, setOperation] = useState<PluginOperation | null>(null);
  const [unknownOperation, setUnknownOperation] = useState<string | null>(() => new URLSearchParams(search).get("operation"));
  const [localConfirmed, setLocalConfirmed] = useState(false);
  const [adoptConfirmed, setAdoptConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  // The row's Install click is carried out once per mount; a failure falls back to the pick screen.
  const [autoStarted, setAutoStarted] = useState(false);
  // An auto-started setup the server refused because another one holds its slot (two rows pressed
  // at once, or one resumed after a restart): it waits its turn and starts again, never an error.
  const [waitsTurn, setWaitsTurn] = useState(false);
  const autoTried = useRef(false);
  const [signinTried, setSigninTried] = useState(false);
  const sending = useRef(false);
  const routeEpoch = useRef(0);
  const ownSearch = useRef<string | null>(null);
  const navigateSetup = useCallback((path: string) => {
    const next = path.includes("?") ? path.slice(path.indexOf("?")) : "";
    ownSearch.current = next;
    if (onNavigate) onNavigate(path);
    else setOwnSearch(next);
  }, [onNavigate]);
  useEffect(() => () => { routeEpoch.current += 1; }, []);
  // Kept, never translated (#2614): rendered with `said()` in the language active when shown.
  const [error, setError] = useState<Said>("");
  const [connected, setConnected] = useState<string | null>(null);
  // The sign-in terminal outlives its command (its last screen is the only diagnosis), so "a
  // terminal is shown" and "a sign-in is running" are separate facts, keyed by the operation.
  const [signinEnded, setSigninEnded] = useState<string | null>(null);
  const signinLive = !!connected && signinEnded !== connected;
  useEffect(() => {
    onSigninLive?.(signinLive);
  }, [signinLive, onSigninLive]);
  useEffect(() => () => onSigninLive?.(false), [onSigninLive]);
  // The sign-in panel: opened by Sign in on a failed check (then setup continues by itself once
  // the sign-in completes) or by a `step=signin` link (then Finish setup is the operator's click).
  const [signinOpen, setSigninOpen] = useState(false);
  const [signinChain, setSigninChain] = useState(false);
  const [enabled, setEnabled] = useState(false);
  // `?update=1` opens on ONE confirmation for the catalog entry shown (#1741).
  const updateMode = new URLSearchParams(search).get("update") === "1";
  // The chain (#1741, every install since #2619): the operator's Install / Update / Finish setup
  // click carried through install → verify → enable, in memory only — a reload reads the operation
  // back and continues nothing — stopping at the first step that does not pass.
  const [auto, setAuto] = useState(false);
  const [origin, setOrigin] = useState<"install" | "update" | "finish">("install");
  const [updateFrom, setUpdateFrom] = useState<string | null>(null);
  const [binding, setBinding] = useState<Binding | null>(null);
  // The roster moved since the click was confirmed (another tab disabled, removed or changed the
  // agent): turning on shows what it is now and needs its own confirmation against THAT.
  const [reconfirm, setReconfirm] = useState<{ active: string | null; revision: string | null; enabled: boolean; version: string | null; since: boolean } | null>(null);
  const chained = useRef<string | null>(null);
  const review = (operation && operation.kind !== "install" ? catalog?.plugins
    .find(p => p.id === operation.plugin_id)?.generations?.find(g => g.id === operation.generation_id)?.review : null) ?? reviewDraft;
  const pinned: PluginGeneration | undefined = catalog?.plugins
    .find(p => p.id === review?.plugin_id)?.generations?.find(g => g.id === generation);
  const installation = catalog?.plugins.find(p => p.id === review?.plugin_id);
  const endpointFrozen = !!generation && (installation?.active === generation || !!catalog?.operations.some(op =>
    op.plugin_id === review?.plugin_id && op.generation_id === generation && op.kind === "activate" && op.state === "complete"));
  const isEnabled = enabled || installation?.enabled === true && installation.active === generation;
  const pending = pendingOperation(operation);
  const isChat = review?.entry.manifest.runtime?.kind === "chat";
  // A native API client (#1311) drives an already-installed console agent: nothing to sign in to
  // or run of its own, and its one check is the adapter's readiness against that agent.
  const apiSource = review?.entry.manifest.runtime?.kind === "api" ? review.entry.manifest.api?.source ?? "its console agent" : null;
  const hasSignin = ["cli-subcommand", "auth-login", "interactive"].includes(review?.entry.manifest.signin?.kind ?? "none");
  // Sign-in only ever runs on a generation that isn't the enabled, active one (the server's
  // `_require_inactive`): a disabled agent's own generation can sign in again before it turns on.
  const canSignin = hasSignin && !isChat && !apiSource && !!generation && !(installation?.enabled === true && installation.active === generation);
  // #2591: an agent whose providers are set on its settings page (OpenCode 2: it checks on its free
  // built-in models) is told where its providers go once it is on.
  const providersLater = !!review?.entry.manifest.providers && !hasSignin && !isChat && !apiSource;
  // What turning on would change (#1852), read from the server before it is sent — again whenever
  // the generation or the roster moves. The floor rule lives on the server only; this shows its
  // answer, and `activate` re-checks it when it commits.
  const [preview, setPreview] = useState<{ key: string; value: PluginActivationPreview | null } | null>(null);
  const [previewTry, setPreviewTry] = useState(0);
  const previewRevision = catalog?.roster_revision ?? null;
  const previewKey = review && generation && verifiedGeneration(pinned) && !isEnabled
    ? `${review.plugin_id}/${generation}/${previewRevision ?? ""}/${previewTry}` : null;
  const previewPlugin = review?.plugin_id;
  useEffect(() => {
    if (!previewKey || !previewPlugin || !generation) return;
    let alive = true;
    api.pluginActivationPreview(previewPlugin, generation)
      .then(value => { if (alive) setPreview({ key: previewKey, value }); })
      .catch(() => { if (alive) setPreview({ key: previewKey, value: null }); });
    return () => { alive = false; };
  }, [previewKey, previewPlugin, generation]);
  const shownPreview = preview?.key === previewKey ? preview : null;
  const refusals = shownPreview?.value?.refusals ?? [];
  // Every turn-on — the chain's, the plain one and the moved-roster confirmation (Hermes 7701) —
  // waits for a SUCCESSFUL preview of this generation against the roster revision on screen. A
  // failed read offers Try again, never an unseen enable.
  const previewReady = !!shownPreview?.value;
  // The chain holds before turning on when the versions need the operator's look (#1852): an
  // unreadable preview, a refusal or a downgrade — or when no click in this mount bound it.
  const chainHeld = auto && operation?.kind === "verify" && operation.state === "verified" && verifiedGeneration(pinned) && !!shownPreview
    && (!binding || !shownPreview.value || shownPreview.value.refusals.length > 0 || shownPreview.value.older);
  const chainOn = auto && !chainHeld;
  // A copy installed from a catalog recipe that is no longer the catalog's (#1852): marked, with
  // the catalog's version offered first; turning it on stays an informed, secondary choice.
  const staleEntry = !isEnabled && !chainOn ? staleAgainst(review, generation, catalog) : null;

  const accept = useCallback((op: PluginOperation) => {
    setOperation(op); setUnknownOperation(null);
    if (op.review) setReview(op.review);
    if (op.generation_id) setGeneration(op.generation_id);
    if (op.kind === "activate" && op.state === "complete") setEnabled(true);
    // A completed sign-in closes its panel: the check runs next (chained) or on Finish setup.
    if (op.kind === "signin" && op.state === "complete") { setSigninOpen(false); setConnected(null); }
    // A chat runtime can't be checked before its endpoint is set: the chain stops at that card.
    if (op.kind === "install" && op.state === "installed" && op.review?.entry.manifest.runtime?.kind === "chat") setAuto(false);
    // The chain continues only through passes; any other settled outcome ends it.
    const passed = op.kind === "install" ? op.state === "installed" : op.kind === "verify" ? op.state === "verified"
      : op.kind === "signin" ? op.state === "complete" : false;
    if (!pendingOperation(op) && !passed) setAuto(false);
  }, []);
  const loadCatalog = useCallback(async () => {
    const epoch = routeEpoch.current;
    const result = await api.plugins();
    if (epoch === routeEpoch.current) setCatalog(result);
    return result;
  }, []);
  const forgetMissing = useCallback((plugin: string, gen: string | null) => {
    setUnknownOperation(null); setOperation(null); setConnected(null); setEnabled(false); setAuto(false);
    if (!gen) {
      setGeneration(null); setReview(null);
      setLocalConfirmed(false); setAdoptConfirmed(false);
    } else {
      const epoch = routeEpoch.current;
      void api.plugins().then(result => {
        if (epoch !== routeEpoch.current) return;
        setCatalog(result);
        const found = result.plugins.find(p => p.id === plugin)?.generations?.find(g => g.id === gen);
        if (found) { setGeneration(gen); setReview(found.review); }
      }).catch(error => { if (epoch === routeEpoch.current) setError(pluginSaid(error)); });
    }
    setError(keep("plugins.flow.nothingStarted"));
    navigateSetup(setupPath({ ...(plugin ? { plugin } : {}), ...(gen ? { generation: gen } : {}) }));
  }, [navigateSetup]);
  useEffect(() => {
    // Only our own operation-ID replacement belongs to the pending request. Back/Forward
    // to any other query starts a fresh view, even while that request is still running.
    const owned = ownSearch.current === search;
    ownSearch.current = null;
    if (owned) return;
    routeEpoch.current += 1;
    sending.current = false; setBusy(false);
    let alive = true;
    const query = new URLSearchParams(search);
    const op = query.get("operation"), gen = query.get("generation"), id = query.get("plugin");
    setSelected(lockedPlugin ?? id ?? ""); setLocal(""); setAdopted("");
    setOperation(null); setUnknownOperation(op); setGeneration(null); setReview(null);
    setConnected(null); setEnabled(false); setError(""); setSigninOpen(false); setSigninChain(false);
    setLocalConfirmed(false); setAdoptConfirmed(false); setAuto(false); setOrigin("install"); setUpdateFrom(null); setBinding(null); setReconfirm(null);
    void api.plugins().then(result => {
      if (!alive) return;
      setCatalog(result);
      if (!op && gen && id) {
        const row = result.plugins.find(p => p.id === id);
        const found = row?.generations?.find(g => g.id === gen);
        if (!found) { setError(keep("plugins.flow.installationUnavailable")); return; }
        // A Sign in link (a failed turn's login expired) opens on the sign-in panel even for a
        // verified copy; sign-in never runs on the enabled, active generation (as `canSignin`).
        setGeneration(gen); setReview(found.review);
        setSigninOpen(query.get(SETUP_STEP) === SETUP_STEP_SIGNIN && !(row?.enabled === true && row.active === gen));
      }
    }).catch(e => alive && setError(pluginSaid(e)));
    if (op) {
      void api.pluginOperation(op).then(result => { if (alive) accept(result); })
        .catch(error => {
          if (!alive) return;
          if (missingOperation(error)) forgetMissing(id ?? "", gen);
          else setError(keep("plugins.flow.operationUnreadable"));
        });
    }
    return () => { alive = false; };
  }, [search, accept, forgetMissing, lockedPlugin]);
  useEffect(() => {
    if (!operation || !pendingOperation(operation)) return;
    let alive = true;
    const epoch = routeEpoch.current;
    const timer = setInterval(() => {
      void api.pluginOperation(operation.id).then(async op => {
        if (!alive || epoch !== routeEpoch.current) return;
        // A settled step and its own evidence arrive together: accepting the step first drew one
        // frame of "didn't finish" before its checks said the next step is to sign in.
        let fresh: PluginCatalog | null = null, unread: ReturnType<typeof pluginSaid> | "" = "";
        if (!pendingOperation(op)) try { fresh = await api.plugins(); } catch (e) { unread = pluginSaid(e); }
        if (!alive || epoch !== routeEpoch.current) return;
        if (fresh) setCatalog(fresh);
        accept(op); setError(unread);
      }).catch(e => alive && epoch === routeEpoch.current && setError(pluginSaid(e)));
    }, 1200);
    return () => { alive = false; clearInterval(timer); };
  }, [operation, accept]);

  const failed = (e: unknown) => {
    if (autoStart && locked && busyOperation(e)) {
      setAutoStarted(false); setWaitsTurn(true);
    } else { setAuto(false); setError(pluginSaid(e)); }
  };
  const run = async (work: (current: Current) => Promise<void>) => {
    if (sending.current) return;
    const epoch = routeEpoch.current;
    const current: Current = async promise => {
      try {
        const result = await promise;
        if (epoch !== routeEpoch.current) throw new Error(asIs("Setup target changed"));
        return result;
      } catch (error) {
        if (epoch !== routeEpoch.current) throw new Error(asIs("Setup target changed"), { cause: error });
        throw error;
      }
    };
    sending.current = true; setBusy(true); setError("");
    try { await work(current); } catch (e) { if (epoch === routeEpoch.current) failed(e); }
    finally { if (epoch === routeEpoch.current) { sending.current = false; setBusy(false); } }
  };
  const pinOperation = (id: string, plugin: string, gen?: string) => {
    setUnknownOperation(id);
    navigateSetup(setupPath({ plugin, ...(gen ? { generation: gen } : {}), operation: id }));
  };
  const submit = async (current: Current, id: string, plugin: string, gen: string | undefined, post: () => Promise<PluginOperation>) => {
    pinOperation(id, plugin, gen);
    try { return await current(post()); } catch (error) {
      if (rejectedOperation(error)) {
        // A 409 can also follow a committed operation whose roster refresh failed. Read first.
        try { return await current(api.pluginOperation(id)); } catch (lookup) {
          if (missingOperation(lookup)) forgetMissing(plugin, gen ?? null);
        }
      }
      throw error;
    }
  };
  const readOperation = () => run(async current => {
    const id = unknownOperation ?? operation?.id;
    if (!id) return;
    try { accept(await current(api.pluginOperation(id))); await current(loadCatalog()); }
    catch (error) {
      if (!missingOperation(error)) throw error;
      const query = new URLSearchParams(search);
      forgetMissing(review?.plugin_id ?? operation?.plugin_id ?? query.get("plugin") ?? selected,
        generation ?? query.get("generation"));
    }
  });
  /** The roster state a click confirms (#1741): read now, and refused when it is no longer the one
   *  on screen — a disable, removal or other activation in another tab stops here. */
  const bindNow = async (current: Current, id: string) => {
    const shown = catalog?.plugins.find(p => p.id === id);
    const fresh = await current(api.plugins());
    setCatalog(fresh);
    const row = fresh.plugins.find(p => p.id === id);
    if ((row?.active ?? null) !== (shown?.active ?? null) || !!row?.enabled !== !!shown?.enabled) {
      throw keptError(keep("plugins.flow.changedSinceShown"));
    }
    setBinding({ active: row?.active ?? null, revision: fresh.roster_revision });
  };
  /** Install: review → install with the confirmations ticked on screen, bound to the roster read
   *  at this click; the chain then checks and turns it on. */
  const installNow = () => run(async current => {
    const target = selected || review?.plugin_id || "";
    const fromLocal = !locked && !!local.trim();
    setAutoStarted(true);
    setOrigin("install"); setUpdateFrom(null); setBinding(null); setReconfirm(null); chained.current = null; setAuto(true);
    const reviewed = await current(api.pluginReview({ ...(fromLocal ? { local: JSON.parse(local) as unknown } : { plugin_id: target }), ...(!locked && adopted.trim() ? { adopted_path: adopted.trim() } : {}) }));
    // The click covered what was ticked on screen: a local source or an adopted binary needs its own tick.
    if (reviewed.source === "local" && !localConfirmed || reviewed.adopted_path && !adoptConfirmed) {
      throw keptError(keep("plugins.flow.needsConfirmation"));
    }
    await bindNow(current, reviewed.plugin_id);
    setReview(reviewed); setGeneration(null); setOperation(null);
    const id = crypto.randomUUID();
    accept(await submit(current, id, reviewed.plugin_id, undefined, () => api.pluginInstall({ request_id: id, review_id: reviewed.id, digest: reviewed.digest,
      confirm_local: localConfirmed, confirm_adopted: adoptConfirmed })));
    await current(loadCatalog());
  });
  const begin = async (current: Current, kind: "signin" | "verify" | "activate", bound?: Binding) => {
    if (!review || !generation) return;
    const id = crypto.randomUUID();
    const body = { request_id: id, plugin_id: review.plugin_id, generation_id: generation };
    // Every activation from this flow is bound (#1741): there is no unconditioned enable path. A
    // disable, removal or other activation since the click makes the server refuse it.
    if (kind === "activate" && !bound) throw keptError(keep("plugins.flow.needsBinding"));
    const activation = bound ? { ...body, expected_active: bound.active, expected_revision: bound.revision } : body;
    const op = await submit(current, id, review.plugin_id, generation, () => kind === "signin" ? api.pluginSignin(body) : kind === "verify" ? api.pluginVerify(body) : api.pluginActivate(activation));
    accept(op);
    if (kind === "signin" && op.state === "ready") setConnected(id);
    if (kind === "activate") { await current(api.pluginReload()); await current(reloadRoster()); refreshConfig(); }
    await current(loadCatalog());
    if (kind === "activate" && op.state === "complete") onDone?.();
  };
  const start = (kind: "signin" | "verify" | "activate", bound?: Binding) =>
    run(current => begin(current, kind, bound));
  /** Finish setup: check (verify) and turn on an installed copy. The click is the consent; it
   *  reuses a binding confirmed in this mount (the Install / Update click's), else binds now. */
  const finishSetup = () => run(async current => {
    if (!review || !generation) return;
    if (!binding) await bindNow(current, review.plugin_id);
    if (!updateFrom) setOrigin("finish");
    chained.current = null; setReconfirm(null); setAuto(true);
    await begin(current, "verify");
  });
  /** Sign in from a failed check (`chain`: setup continues by itself once it completes) or from a
   *  `step=signin` link (then Finish setup is the operator's click). */
  const signIn = (chain: boolean) => run(async current => {
    if (!review) return;
    setSigninOpen(true); setSigninChain(chain); setSigninTried(true);
    if (chain) {
      if (!binding) await bindNow(current, review.plugin_id);
      chained.current = null; setAuto(true);
    }
    await begin(current, "signin");
  });
  const closeSignin = () => { setConnected(null); setSigninOpen(false); };
  // Turn on (#1741, Hermes 7290) is never unconditioned: it re-reads the roster and binds the
  // activation to what it finds. For an update candidate that state must still be the one
  // confirmed in this mount — if it moved, nothing is sent until the operator confirms again
  // against the new state.
  const enableNow = () => run(async current => {
    if (!review || !previewReady || refusals.length > 0) return;
    const shownAt = previewRevision;
    const fresh = await current(api.plugins());
    setCatalog(fresh);
    const row = fresh.plugins.find(p => p.id === review.plugin_id);
    const now = { active: row?.active ?? null, revision: fresh.roster_revision };
    // THE rule (#1741, Hermes 7290/7299): an UPDATE candidate — the agent already has another
    // generation as its current one — is turned on only with a binding the operator confirmed in
    // THIS mount, against the state shown then, and only while that state still holds. No binding
    // (a reload, a resumed or recovered operation) or a moved state always asks again, showing the
    // state as it is now. A first installation, or re-enabling the very generation that is
    // current, has nothing to replace: it is bound to the state just read.
    const updateCandidate = !!row?.active && row.active !== generation;
    if (updateCandidate && (!binding || !row?.enabled || now.active !== binding.active || now.revision !== binding.revision)) {
      const gen = row?.generations?.find(g => g.id === row.active);
      setReconfirm({ ...now, enabled: !!row?.enabled, version: manifestVersion(gen?.review.entry.manifest), since: !!binding });
      return;
    }
    // The versions on screen were read against another roster (Hermes 7701): send nothing; the
    // preview re-reads for the new revision and the operator turns it on against what it shows.
    if (now.revision !== shownAt) throw keptError(keep("plugins.flow.versionsMoved"));
    await begin(current, "activate", updateCandidate ? binding! : now);
  });
  const enableAgain = () => {
    if (!reconfirm || !previewReady || refusals.length > 0) return;
    const bound = { active: reconfirm.active, revision: reconfirm.revision };
    setBinding(bound);
    setReconfirm(null);
    void start("activate", bound);
  };
  const entryShown = catalog?.catalog.find(c => c.manifest.identity.id === selected);
  const picker = agentPicker(catalog, roster);
  const selectedRow = catalog?.plugins.find(p => p.id === selected);
  const activeGen = selectedRow?.generations?.find(g => g.id === selectedRow.active);
  const versionNow = manifestVersion(activeGen?.review.entry.manifest);
  const versionNext = manifestVersion(entryShown?.manifest);
  // Same version, new setup (BattleLab changed how it installs, launches or wires the agent): the
  // confirmation says so instead of "2.1.317 → 2.1.317".
  const setupOnly = setupChanges(entryShown, activeGen, product);
  // An update exists only for an ENABLED agent the catalog entry is an update for (`updateEligible`:
  // a different recipe, never an older version, #1861): a stale or hand-made `?update=1` (the agent
  // was disabled or removed meanwhile, is already current, or the catalog is older) offers nothing.
  const updatable = !!selectedRow?.enabled && updateEligible(entryShown, activeGen);
  const olderCatalog = olderThanInstalled(entryShown?.manifest, activeGen?.review.entry.manifest);
  const update = () => run(async current => {
    if (!entryShown) return;
    setReview(null);
    // Confirmed against what is on screen — re-read now, so a disable or removal in another tab
    // since the page loaded stops here, before anything is installed.
    const fresh = await current(api.plugins());
    setCatalog(fresh);
    const row = fresh.plugins.find(p => p.id === selected);
    const now = row?.generations?.find(g => g.id === row.active);
    const freshEntry = fresh.catalog.find(c => c.manifest.identity.id === selected);
    if (!row?.enabled || !now || row.active !== activeGen?.id || freshEntry?.digest !== entryShown.digest || !updateEligible(freshEntry, now)) {
      throw keptError(keep("plugins.flow.changedSinceUpdate"));
    }
    setBinding({ active: now.id, revision: fresh.roster_revision });
    const reviewed = await current(api.pluginReview({ plugin_id: selected }));
    // The confirmation covered the entry on screen. A server review of anything else — a newer
    // cut landed meanwhile, or a source that would need its own consent — installs nothing.
    if (reviewed.recipe_digest !== entryShown.digest || reviewed.source === "local" || reviewed.adopted_path) {
      throw keptError(keep("plugins.flow.catalogChanged"));
    }
    setReview(reviewed);
    setUpdateFrom(versionNow); setOrigin("update"); chained.current = null;
    setAuto(true);
    const id = crypto.randomUUID();
    accept(await submit(current, id, reviewed.plugin_id, undefined, () => api.pluginInstall({ request_id: id, review_id: reviewed.id, digest: reviewed.digest,
      confirm_local: false, confirm_adopted: false })));
    await current(loadCatalog());
  });
  // Each passed step of the chain starts the next — once per operation, never while another
  // request is in flight. Anything but a pass ends the chain where it stands.
  useEffect(() => {
    if (!auto || busy || !operation || chained.current === operation.id) return;
    if (operation.kind === "install" && operation.state === "installed" && generation) {
      if (isChat) return; // stopped at its endpoint card (`accept`)
      chained.current = operation.id;
      void start("verify");
    } else if (operation.kind === "signin" && operation.state === "complete") {
      chained.current = operation.id;
      void start("verify");
    } else if (operation.kind === "verify" && operation.state === "verified") {
      // Its results or the preview are still being read, or the chain holds for the operator.
      if (!verifiedGeneration(pinned) || !shownPreview || chainHeld || !binding) return;
      chained.current = operation.id;
      void start("activate", binding);
    }
    // `start` is re-made every render from the state listed here; the guard above runs it once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto, busy, operation, generation, pinned, binding, shownPreview, isChat, chainHeld]);
  // Install pressed on the row: start as soon as the catalog names the agent. Never for a copy that
  // would replace a running version, which keeps its own confirmation on the pick screen.
  const opensOnBar = autoStart && locked && !autoStarted && !operation && !generation && !unknownOperation && !error;
  useEffect(() => {
    if (!opensOnBar || busy || !catalog || hold || waitsTurn || autoTried.current) return;
    autoTried.current = true;
    if (entryShown && entryShown.installable !== false && !selectedRow?.active) void installNow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opensOnBar, busy, catalog, entryShown, selectedRow, hold, waitsTurn]);
  useEffect(() => {
    if (!waitsTurn) return;
    const timer = setTimeout(() => { autoTried.current = false; setWaitsTurn(false); }, 2500);
    return () => clearTimeout(timer);
  }, [waitsTurn]);
  // A freshly installed agent nobody has signed in to: its check says so, and sign-in is simply
  // the next step, one press away.
  // The first copy of an agent on this host has never been signed in, so a first conversation
  // that fails there is read as "sign in first", even when the agent just never answered. Only
  // that: a copy that can't be verified, can't start, or already answered once has a real fault,
  // and it is shown. Once a sign-in was tried here, only the check's own sentence counts.
  const failedCheck = pinned?.verification?.results.find(r => !r.passed);
  // A check's cause is data (#2934); a result stored before it was recorded is read by its words.
  const saysSignedOut = failedCheck?.cause !== undefined
    ? failedCheck.cause === "not_signed_in" : /not signed in/i.test(failedCheck?.detail ?? "");
  const startFailed = (r: { cause?: string; detail: string }) =>
    r.cause !== undefined ? r.cause === "start_failed" : /could not be started/.test(r.detail);
  const neverAnswered = (rows => rows.every(r => r.passed || !["binary", "version"].includes(r.check))
    && rows.some(r => r.check === "new" && !r.passed && !startFailed(r)))(pinned?.verification?.results ?? []);
  const needsSignin = saysSignedOut || !installation?.active && !signinTried && neverAnswered;
  const recover = () => run(async current => {
    setCatalog(await current(api.pluginRecover()));
    if (operation) accept(await current(api.pluginOperation(operation.id)));
  });
  const reset = () => {
    setReview(null); setGeneration(null); setOperation(null); setUnknownOperation(null); setReconfirm(null);
    setLocalConfirmed(false); setAdoptConfirmed(false); setError(""); setAuto(false); setSigninOpen(false);
    navigateSetup(setupPath(selected ? { plugin: selected } : {}));
  };
  // A failed download is tried again as a new install; a local manifest or an adopted binary goes
  // back to the pick screen first, for a fresh tick against what is on screen.
  const retryInstall = () => {
    if (review?.source === "local" || review?.adopted_path || !(selected || review?.plugin_id)) reset();
    else void installNow();
  };
  const installInstead = () => { reset(); void installNow(); };

  const unresolved = pending || !!unknownOperation;
  const facts = {
    generation: !!generation, verified: verifiedGeneration(pinned), enabled: isEnabled, operation,
    unknownOperation: !!unknownOperation, chain: chainOn, error: !!error,
    signin: signinOpen && canSignin || operation?.kind === "signin" && pending,
    updateConfirm: updateMode && !operation && !unknownOperation && !chainOn && !!selected && !generation,
    refused: refusals.length > 0, reconfirm: !!reconfirm,
  };
  const screen = opensOnBar && catalog === null || opensOnBar && !!entryShown && entryShown.installable !== false && !selectedRow?.active ? "progress" : screenOf(facts);
  const phase = phaseOf(facts);
  const activity = opensOnBar && hold || waitsTurn ? "queued" : screen === "progress" || screen === "signin" && (signinLive || pending) ? "working" : "idle";
  useEffect(() => { onActivity?.(activity); }, [activity, onActivity]);
  const label = review?.entry.manifest.identity.label ?? entryShown?.manifest.identity.label ?? (selected || t("plugins.flow.theAgent"));
  const version = manifestVersion(review?.entry.manifest ?? entryShown?.manifest);
  const activeHere = !!generation && installation?.active === generation;
  // What the installed copy would replace, said before the click that turns it on.
  const replacing = installation?.active && installation.active !== generation
    ? manifestVersion(installation.generations?.find(g => g.id === installation.active)?.review.entry.manifest) : null;
  // Finish setup pressed on the row of an installed copy: the press was the consent, so the check
  // starts at once instead of asking again. Never for a copy that would replace another version or
  // that the catalog has moved past, which keep their own screen.
  const resumesOnBar = autoStart && locked && screen === "resume" && !isChat && !staleEntry && !replacing
    && !operation && !!generation && !unresolved && !error;
  useEffect(() => {
    if (!resumesOnBar || busy || hold || waitsTurn || autoTried.current) return;
    autoTried.current = true;
    void finishSetup();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resumesOnBar, busy, hold, waitsTurn]);
  const dirty = !isEnabled && (busy || unresolved || chainOn || signinLive || !!local.trim() || !!adopted.trim());

  const exitLabel = screen === "update" ? t("plugins.flow.exit.notNow") : exitTo
    ? (isEnabled || screen === "progress" ? t("plugins.flow.exit.backToAgents") : t("plugins.flow.exit.cancel"))
    : isEnabled ? t("plugins.flow.exit.done") : t("plugins.flow.exit.close");
  const exit = exitTo ? <Link className={button.ghost} to={exitTo}>{exitLabel}</Link>
    : onCancel ? <button type="button" className={button.ghost} onClick={onCancel}>{exitLabel}</button> : null;
  const alert = error ? <div role="alert" className={`${s.note} ${s.error}`}>{said(t, error)}</div> : null;
  const access = !entryShown && !local.trim() ? null
    : local.trim() && !entryShown ? t("plugins.flow.access.local")
      : entryShown?.manifest.runtime?.kind === "chat" ? t("plugins.flow.access.chat", { label })
        : entryShown?.manifest.runtime?.kind === "api" ? t("plugins.flow.access.api", { label, source: entryShown.manifest.api?.source ?? t("plugins.flow.access.consoleAgent") })
          : t("plugins.flow.access.console", { label, publisher: entryShown?.manifest.identity.publisher ?? t("plugins.flow.access.theVendor") });
  const sourceLine = entryShown && <>{entryShown.manifest.install?.authority ?? entryShown.manifest.identity.publisher}{" · "}{entryShown.source === "bundled" ? t("plugins.flow.source.bundled", { product })
    : catalog?.feed.sequence ? t("plugins.flow.source.signedCut", { sequence: String(catalog.feed.sequence) }) : t("plugins.flow.source.signed")}</>;
  const installedIds = new Set([...(catalog?.plugins.filter(p => p.enabled).map(p => p.id) ?? []), ...roster.engines.filter(e => e.present).map(e => e.id)]);
  const staleVersion = staleEntry ? manifestVersion(staleEntry.manifest) ?? t("plugins.flow.catalogsVersion") : null;
  const staleNote = staleEntry && review && <section className={s.note} aria-label={t("plugins.flow.stale.aria")} data-testid="setup-stale">
    <p>{t("plugins.flow.stale.body", { label: review.entry.manifest.identity.label, version: manifestVersion(review.entry.manifest) ?? "",
      next: manifestVersion(staleEntry.manifest) ?? t("plugins.flow.stale.newerRecipe") })}</p>
  </section>;
  const refusalText = refusals.length > 0 && review ? t("plugins.flow.refusal.body", {
    needs: refusals.map(r => t("plugins.flow.refusal.needs", { agent: r.label, label: review.entry.manifest.identity.label, floor: r.floor })).join("; "),
    next: shownPreview?.value?.next ?? t("plugins.flow.thisVersion"),
    agents: refusals.map(r => r.label).join(t("plugins.flow.refusal.and")),
  }) : null;
  const endpointCard = isChat && review && generation ? <AgentEndpointCard engine={review.plugin_id} generation={generation} readOnly={endpointFrozen} onSaved={async () => {
    setCatalog(current => current && ({ ...current, plugins: current.plugins.map(p => ({ ...p, generations: p.generations?.map(g => g.id === generation ? { ...g, verification: null } : g) })) }));
    setEnabled(false); await loadCatalog();
  }} /> : null;
  const providersNote = providersLater && review && <p className={s.note} data-testid="setup-providers-later">
    {t("plugins.flow.providersLater", { label: review.entry.manifest.identity.label })}</p>;
  // What turning on changes (#1852): `current → next`, and a downgrade said in words.
  const versionsList = shownPreview?.value && <dl className={s.kv} aria-label={t("plugins.flow.versions.aria")}>
    <dt>{t("plugins.flow.kv.version")}</dt><dd data-testid="enable-versions">{shownPreview.value.current ?? t("plugins.flow.versions.currentUnknown")} → <b>{shownPreview.value.next ?? t("plugins.flow.versions.unknown")}</b>
      {shownPreview.value.older && <> <b className={s.older}>{t("plugins.flow.versions.older")}</b></>}</dd>
    {shownPreview.value.older && <><dt>{t("plugins.flow.versions.running")}</dt><dd>{t("plugins.flow.versions.keep", { current: shownPreview.value.current ?? "", next: shownPreview.value.next ?? "" })}</dd></>}
  </dl>;
  const failure = error ? said(t, error) : (refusals.length > 0 && phase === 2 ? t("plugins.flow.fail.refused")
    : phase === 1 && operation?.kind === "verify" && failedCheck ? failedCheck.detail
      : operation?.error ?? (phase === 0 ? t("plugins.flow.fail.download") : phase === 1 ? operation?.kind === "signin" ? t("plugins.flow.fail.signin") : t("plugins.flow.fail.check") : t("plugins.flow.fail.turnOn")));
  const tryAgain = () => {
    if (phase === 0) retryInstall();
    else if (phase === 1) void finishSetup();
    else if (refusals.length > 0 || shownPreview && !shownPreview.value) { setError(""); setPreviewTry(n => n + 1); }
    else void enableNow();
  };

  let heading: string;
  let body: ReactNode;
  if (screen === "pick") {
    heading = locked ? t("plugins.flow.pick.headingLocked", { label }) : t("plugins.flow.pick.heading");
    const installDisabled = busy || unresolved || !catalog || (!locked && local.trim()
      ? !localConfirmed : !selected || entryShown?.installable === false) || (!locked && !!adopted.trim() && !adoptConfirmed);
    body = <>
      <p className={s.sub}>{locked ? t("plugins.flow.pick.subLocked", { product }) : t("plugins.flow.pick.sub", { product })}</p>
      {alert}
      {catalog?.feed.error && <p className={`${s.note} ${s.error}`} role="alert">{catalog.feed.error}</p>}
      {locked ? entryShown && <section className={s.panel} aria-label={t("plugins.flow.pick.agentAria")}>
        <h2>{entryShown.manifest.identity.label}</h2>
        <p>{manifestVersion(entryShown.manifest)} · {entryShown.manifest.identity.publisher}</p>
      </section> : <>
        {/* #2245: the cards offer what this host can install; what it can't is a disabled card
            (still findable), its reason explained below — a disabled card can't be picked to read it. */}
        <div role="radiogroup" aria-label={t("plugins.flow.pick.agentAria")} className={s.cards}>
          {[...picker.offered, ...picker.blocked].map(c => {
            const id = c.manifest.identity.id;
            const off = c.installable === false;
            const on = selected === id;
            return <label key={id} className={`${s.card}${on ? ` ${s.cardOn}` : ""}${off ? ` ${s.cardOff}` : ""}`}>
              <input type="radio" name={radioName} value={id} checked={on} disabled={off} onChange={() => setSelected(id)} />
              <span className={s.cardName}>{c.manifest.identity.label}</span>
              <span className={s.cardMeta}>{manifestVersion(c.manifest)} · {c.manifest.identity.publisher}</span>
              {off ? <span className={s.tag}>{t("plugins.flow.pick.cantInstall")}</span>
                : on ? <span className={`${s.tag} ${s.tagOn}`}>{t("plugins.flow.pick.selected")}</span>
                  : installedIds.has(id) ? <span className={`${s.tag} ${s.tagOk}`}>{t("plugins.flow.pick.installed")}</span> : null}
            </label>;
          })}
        </div>
        {picker.blocked.length > 0 && <div className={`${s.note} ${s.listNote}`} data-testid="agents-blocked">
          <span>{t("plugins.flow.pick.blocked")}</span>
          <ul className={s.reasons}>{picker.blocked.map(c => <li key={c.manifest.identity.id}><b>{c.manifest.identity.label}</b>{c.reason && c.reason !== catalog?.feed.error ? <> — {c.reason}</> : null}</li>)}</ul>
        </div>}
        {picker.included.length > 0 && <div data-testid="agents-included">
          <p>{rich(t("plugins.flow.pick.included", protect({ product, agents: picker.included.map(c => c.manifest.identity.label).join(", ") })),
            [(text) => <Link to={AGENTS_PATH}>{text}</Link>])}</p>
          {picker.needs.length > 0 && <ul className={s.reasons}>
            {picker.needs.map(n => <li key={n.entry.manifest.identity.id}>{rich(t("plugins.flow.pick.needsSource", protect({ agent: n.entry.manifest.identity.label, source: n.source })),
              [(text) => <b>{text}</b>, (text) => <b>{text}</b>])}</li>)}
          </ul>}
        </div>}
      </>}
      {access && <p data-testid="setup-access">{access}</p>}
      {entryShown && !local.trim() && versionNow && selectedRow?.active && <p className={s.note} data-testid="setup-replaces">
        {t("plugins.flow.pick.replaces", { label, now: versionNow, next: versionNext ?? t("plugins.flow.catalogsVersion") })}</p>}
      {entryShown?.reason && <p className={s.note}>{entryShown.reason}</p>}
      <details className={s.details}>
        <summary>{locked ? t("plugins.flow.pick.details") : t("plugins.flow.pick.detailsLocal")}</summary>
        <div className={s.stack}>
          {entryShown && <dl className={s.kv} aria-label={t("plugins.flow.pick.kvAria")}>
            <dt>{t("plugins.flow.kv.source")}</dt><dd>{sourceLine}</dd>
            <dt>{t("plugins.flow.kv.version")}</dt><dd>{manifestVersion(entryShown.manifest)}</dd>
            <dt>{t("plugins.flow.kv.publisher")}</dt><dd>{entryShown.manifest.identity.publisher}</dd>
            <dt>{t("plugins.flow.kv.recipe")}</dt><dd className={s.digest}>{entryShown.digest}</dd>
          </dl>}
          {!locked && <>
            <label className={s.field}><span>{t("plugins.flow.pick.manifestField")}</span><textarea className={s.input} value={local}
              onChange={e => { setLocal(e.target.value); setLocalConfirmed(false); }} spellCheck={false} autoComplete="off" /></label>
            {local.trim() && <>
              <p className={s.note}>{t("plugins.flow.pick.localUntrusted")}</p>
              <label className={s.check}><input type="checkbox" checked={localConfirmed} onChange={e => setLocalConfirmed(e.target.checked)} />{t("plugins.flow.pick.trustLocal")}</label>
            </>}
            <label className={s.field}><span>{t("plugins.flow.pick.binaryField")}</span><input className={s.input} value={adopted}
              onChange={e => { setAdopted(e.target.value); setAdoptConfirmed(false); }} placeholder={t("plugins.flow.pick.binaryPlaceholder")} autoComplete="off" /></label>
            {adopted.trim() && <label className={s.check}><input type="checkbox" checked={adoptConfirmed} onChange={e => setAdoptConfirmed(e.target.checked)} />{t("plugins.flow.pick.adoptConfirm", { product })}</label>}
            <AgentCatalogStatus feed={catalog?.feed} busy={busy}
              refresh={() => void run(async current => {
                try { setCatalog(await current(api.pluginRefresh())); }
                catch (error) { setCatalog(await current(api.plugins())); throw error; }
              })} />
          </>}
        </div>
      </details>
      <div className={s.row}>
        <button type="button" className={button.primary} disabled={installDisabled} onClick={() => void installNow()}>
          {!locked && local.trim() ? t("plugins.flow.pick.installManifest") : selected && entryShown ? t("plugins.flow.pick.installLabel", { label }) : t("plugins.flow.pick.install")}</button>
        {exit}
      </div>
    </>;
  } else if (screen === "update") {
    heading = t("plugins.flow.update.heading", { label });
    body = <>
      {alert}
      {updatable && <section className={s.panel} aria-label={t("plugins.flow.update.aria")}>
        <h2>{t("plugins.flow.update.title", { label })}</h2>
        <p className={s.versions} data-testid="update-versions">{setupOnly ? t("plugins.flow.update.sameVersion", { now: versionNow ?? "" }) : <>{versionNow ?? t("plugins.flow.update.notInstalled")} → <b>{versionNext ?? "?"}</b></>}</p>
        {setupOnly && <p data-testid="update-changes">{t("plugins.flow.update.changes", { product, label, changes: setupOnly.join(", ") })}</p>}
        <p>{t("plugins.flow.update.keeps", { now: versionNow ?? t("plugins.flow.update.currentVersion") })}</p>
        {entryShown?.reason && <p className={s.note}>{entryShown.reason}</p>}
        <details className={s.details}><summary>{t("plugins.flow.update.details")}</summary>
          <dl className={s.kv}>
            <dt>{t("plugins.flow.kv.source")}</dt><dd>{sourceLine}</dd>
            <dt>{t("plugins.flow.kv.check")}</dt><dd>{setupOnly ? t("plugins.flow.update.checkSetup") : t("plugins.flow.update.checkVersion")}</dd>
            <dt>{t("plugins.flow.kv.recipe")}</dt><dd className={s.digest}>{entryShown?.digest}</dd>
          </dl>
        </details>
        <div className={s.row}>
          <button type="button" className={button.primary} disabled={busy || !entryShown || entryShown.installable === false} onClick={() => void update()}>{setupOnly ? t("plugins.flow.update.applySetup") : t("plugins.flow.update.update")}</button>
          {exit}
        </div>
      </section>}
      {!updatable && catalog && <>
        <p className={s.note} role="status" data-testid="update-unavailable">
          {selectedRow?.enabled && activeGen && olderCatalog
            ? t("plugins.flow.update.olderCatalog", { label, catalog: entryShown?.manifest.identity.version ?? "", installed: activeGen.review.entry.manifest.identity.version })
            : !selectedRow?.enabled || !activeGen ? t("plugins.flow.update.notEnabled", { label }) : t("plugins.flow.update.alreadyCurrent", { label })}</p>
        <div className={s.row}>{exit}</div>
      </>}
    </>;
  } else if (screen === "progress") {
    heading = origin === "update" && updateFrom ? setupOnly ? t("plugins.flow.progress.updatingSetup", { label }) : t("plugins.flow.progress.updatingTo", { version: version ?? t("plugins.flow.newVersion") })
      : origin === "finish" ? t("plugins.flow.progress.settingUp", { label }) : t("plugins.flow.progress.installing", { label });
    body = <>
      {!locked && <p className={s.sub}>{t("plugins.flow.progress.sub")}</p>}
      <SetupBar name={label} version={version} phase={Math.min(phase, DONE - 1)} failed={false}
        status={opensOnBar && hold || waitsTurn ? t("plugins.flow.progress.queued") : unknownOperation ? t("plugins.flow.progress.reading") : operation?.state === "cleanup_pending" ? t("plugins.flow.progress.cleaning") : phaseStatus(t, Math.min(phase, DONE - 1))}
        aside={updateFrom ? t("plugins.flow.progress.staysOn", { version: updateFrom }) : undefined} />
      {alert}
      {unknownOperation && <div className={s.note}><p>{t("plugins.flow.progress.unread")}</p>
        <button type="button" className={button.ghost} onClick={() => void readOperation()} disabled={busy}>{t("plugins.flow.progress.checkStatus")}</button></div>}
      {operation?.state === "cleanup_pending" && <button type="button" className={button.ghost} disabled={busy} onClick={() => void recover()}>{t("plugins.flow.progress.retryCleanup")}</button>}
      <div className={s.row}>{exit}</div>
    </>;
  } else if (screen === "signin") {
    heading = t("plugins.flow.signin.heading", { label });
    const opReady = operation?.kind === "signin" && operation.state === "ready";
    body = <>
      <p className={s.sub}>{signinChain
        ? t("plugins.flow.signin.subChain", { label, publisher: review?.entry.manifest.identity.publisher ?? t("plugins.flow.signin.vendor") })
        : t("plugins.flow.signin.sub", { label, publisher: review?.entry.manifest.identity.publisher ?? t("plugins.flow.signin.vendor") })}</p>
      <SetupBar name={label} version={version} phase={1} failed={false} status={t("plugins.flow.signin.waiting")} />
      {alert}
      <p className={s.quiet}>{t("plugins.flow.signin.privacy", { product })}</p>
      {connected && <SignInTerminal key={connected} target={pluginSignIn(connected)} onEnded={() => { setSigninEnded(connected); void readOperation(); }} />}
      <div className={s.row}>
        {opReady && !connected ? <>
          <button type="button" className={button.primary} disabled={busy} onClick={() => setConnected(operation.id)}>{t("plugins.flow.signin.connect")}</button>
          <button type="button" className={button.ghost} disabled={busy} onClick={() => void run(async current => accept(await current(api.pluginCancel(operation.id))))}>{t("plugins.flow.signin.cancelAttempt")}</button>
        </> : signinLive ? <button type="button" className={button.ghost} onClick={closeSignin}>{t("plugins.flow.signin.cancel")}</button> : <>
          <button type="button" className={button.primary} disabled={busy || pending} onClick={() => void signIn(signinChain)}>{t("plugins.flow.signin.start")}</button>
          <button type="button" className={button.ghost} disabled={busy} onClick={closeSignin}>{t("plugins.flow.exit.notNow")}</button>
        </>}
        {exit}
      </div>
    </>;
  } else if (screen === "error") {
    heading = origin === "update" && updateFrom ? t("plugins.flow.error.updateHeading") : t("plugins.flow.error.heading");
    const offerSignin = phase === 1 && canSignin;
    // The check's own fixed sentence (`plugins/probes._ended_reason`). On a new host nobody has
    // signed in yet, so this is the next step of setup, not a failure.
    const awaitsSignin = offerSignin && !updateFrom && !error && operation?.kind === "verify" && needsSignin;
    if (awaitsSignin) heading = t("plugins.flow.signin.heading", { label });
    body = <>
      <p className={s.sub} data-testid={updateFrom ? "update-failed" : undefined}>{awaitsSignin
        ? t("plugins.flow.signin.needed", { label })
        : updateFrom
        ? t("plugins.flow.error.unchangedFrom", { version: updateFrom })
        : t("plugins.flow.error.unchanged")}</p>
      <SetupBar name={label} version={version} phase={Math.min(phase, DONE - 1)} failed={!awaitsSignin} status={awaitsSignin ? t("plugins.flow.signin.waiting") : failure} />
      {phase === 2 && versionsList}
      {refusalText && <p role="alert" className={`${s.note} ${s.error}`} data-testid="enable-refused">{refusalText}</p>}
      {phase === 2 && staleNote}
      {awaitsSignin ? <p>{hold ? t("plugins.flow.signin.held") : rich(t("plugins.flow.signin.next"), [(text) => <b>{text}</b>, (text) => <b>{text}</b>])}</p>
        : offerSignin && <p>{rich(t("plugins.flow.error.offerSignin", protect({ label })), [(text) => <b>{text}</b>, (text) => <b>{text}</b>])}</p>}
      {phase === 1 && endpointCard && <>
        {!endpointFrozen && <p>{rich(t("plugins.flow.error.endpoint"), [(text) => <b>{text}</b>])}</p>}
        {endpointCard}</>}
      {phase >= 1 && pinned?.verification && !(awaitsSignin && saysSignedOut) && <details className={s.details}><summary>{t("plugins.flow.error.checksSummary")}</summary>
        <ul className={s.checks}>{pinned.required_checks.map(check => {
          const result = pinned.verification?.results.find(r => r.check === check);
          return <li key={check}><span>{check}<small>{result?.detail ?? t("plugins.flow.error.notRunDetail")}</small></span><b>{result ? result.passed ? t("plugins.check.passed") : t("plugins.check.failed") : t("plugins.check.notRun")}</b></li>;
        })}</ul>
      </details>}
      <div className={s.row}>
        {awaitsSignin && <button type="button" className={button.primary} disabled={busy || hold} onClick={() => void signIn(true)}>{t("plugins.flow.error.signIn")}</button>}
        <button type="button" className={awaitsSignin ? button.ghost : button.primary} disabled={busy || hold} onClick={tryAgain}>{awaitsSignin ? t("plugins.flow.signin.checkAgain") : t("plugins.flow.tryAgain")}</button>
        {offerSignin && !awaitsSignin && <button type="button" className={button.ghost} disabled={busy} onClick={() => void signIn(true)}>{t("plugins.flow.error.signIn")}</button>}
        {phase === 2 && staleEntry && <button type="button" className={button.ghost} disabled={busy} onClick={installInstead}>{t("plugins.flow.installInstead", { version: staleVersion })}</button>}
        {exit}
      </div>
    </>;
  } else if (screen === "resume") {
    heading = t("plugins.flow.resume.heading", { label });
    // The endpoint card sits second in both re-entry screens (resume, turnon), so saving it — which
    // moves a verified copy back to resume — keeps the same card and its "Saved" note.
    body = <><>
      <p className={s.sub}>{isChat ? t("plugins.flow.resume.subChat")
        : t("plugins.flow.resume.sub")}</p>
      <SetupBar name={label} version={version} phase={1} failed={false} status={t("plugins.flow.resume.status")} />
      {replacing && <p className={s.note} data-testid="setup-replaces">{installation?.enabled
        ? t("plugins.flow.resume.replacesOn", { label, version: replacing })
        : t("plugins.flow.resume.replacesOff", { label, version: replacing })}</p>}
      {staleNote}
    </>{endpointCard}<>
      {providersNote}
      <div className={s.row}>
        {staleEntry && <button type="button" className={button.primary} disabled={busy} onClick={installInstead}>{t("plugins.flow.installInstead", { version: staleVersion })}</button>}
        <button type="button" className={staleEntry ? button.ghost : button.primary} disabled={busy || unresolved} onClick={() => void finishSetup()}>
          {staleEntry ? t("plugins.flow.resume.finishAnyway", { version: manifestVersion(review?.entry.manifest) ?? t("plugins.flow.resume.thisCopy") }) : isChat ? t("plugins.flow.resume.continue") : t("plugins.flow.finishSetup")}</button>
        {exit}
      </div>
    </></>;
  } else if (screen === "turnon") {
    heading = activeHere ? t("plugins.flow.turnon.heading", { label }) : t("plugins.flow.resume.heading", { label });
    const thisVersion = manifestVersion(review?.entry.manifest) ?? t("plugins.flow.thisVersion");
    body = <><>
      <p className={s.sub}>{activeHere ? t("plugins.flow.turnon.subOff", { label }) : t("plugins.flow.turnon.sub")}</p>
      {alert}
      <SetupBar name={label} version={version} phase={2} failed={false} status={t("plugins.flow.turnon.status")} />
      {versionsList}
      {shownPreview && !shownPreview.value && <div className={s.note} role="alert" data-testid="enable-preview-unavailable">
        <p>{t("plugins.flow.turnon.previewUnavailable")}</p>
        <button type="button" className={button.ghost} disabled={busy} onClick={() => setPreviewTry(n => n + 1)}>{t("plugins.flow.tryAgain")}</button></div>}
      {staleNote}
    </>{endpointCard}<>
      {reconfirm ? <section className={s.panel} aria-label={t("plugins.flow.reconfirm.aria")} data-testid="update-reconfirm">
        <p>{reconfirm.since
          ? !reconfirm.enabled ? t("plugins.flow.reconfirm.sinceDisabled", { label })
            : t("plugins.flow.reconfirm.sinceChanged", { label, version: reconfirm.version ?? t("plugins.flow.reconfirm.anotherVersion") })
          : !reconfirm.enabled ? t("plugins.flow.reconfirm.disabled", { label, version: reconfirm.version ?? t("plugins.flow.reconfirm.anotherVersion") })
            : t("plugins.flow.reconfirm.on", { label, version: reconfirm.version ?? t("plugins.flow.reconfirm.anotherVersion") })}
          {" "}{!reconfirm.enabled
            ? <b>{t("plugins.flow.reconfirm.reenables", { version: thisVersion })}</b>
            : t("plugins.flow.reconfirm.replaces", { version: thisVersion })}</p>
        <div className={s.row}>
          <button type="button" className={button.ghost} disabled={busy} onClick={() => setReconfirm(null)}>{t("plugins.flow.reconfirm.leave")}</button>
          <button type="button" className={button.primary} disabled={busy || unresolved || !previewReady || refusals.length > 0} onClick={enableAgain}>{t("plugins.flow.turnOnAnyway", { version: thisVersion })}</button>
        </div>
      </section> : <div className={s.row}>
        {staleEntry && <button type="button" className={button.primary} disabled={busy} onClick={installInstead}>{t("plugins.flow.installInstead", { version: staleVersion })}</button>}
        <button type="button" className={staleEntry ? button.ghost : button.primary} disabled={busy || unresolved || !previewReady || refusals.length > 0} onClick={() => void enableNow()}>
          {staleEntry ? t("plugins.flow.turnOnAnyway", { version: thisVersion }) : activeHere ? t("plugins.flow.turnon.heading", { label }) : t("plugins.flow.finishSetup")}</button>
        {exit}
      </div>}
    </></>;
  } else {
    heading = t("plugins.flow.done.heading", { label });
    body = <>
      <p className={s.sub}>{updateFrom ? t("plugins.flow.done.subUpdate", { version: version ?? t("plugins.flow.newVersion"), from: updateFrom }) : t("plugins.flow.done.sub")}</p>
      <SetupBar name={label} version={version} phase={DONE} failed={false} status={t("plugins.flow.done.status")} />
      {providersNote}
      <div className={s.row}>
        {exitTo && <Link className={button.primary} to={NEW_SESSION_PATH}>{t("plugins.flow.done.startSession")}</Link>}
        {exit}
      </div>
    </>;
  }

  return <Frame at={SCREENS.indexOf(screen)} heading={heading} dirty={dirty}
    leaveTitle={signinLive ? t("plugins.flow.leave.signinTitle") : t("plugins.flow.leave.title")}
    leaveMessage={signinLive ? t("plugins.flow.leave.signin")
      : busy || unresolved || chainOn ? t("plugins.flow.leave.busy")
      : t("plugins.flow.leave.idle")}
    enabled={isEnabled} body={<div className={s.stack}>{body}</div>} />;
}

/** The compact frame for a flow embedded in another surface (the setup wizard's Agents step): the
 *  screen's heading (focused whenever the screen changes) and the body with its own actions. No
 *  leave guard: closing leaves any server operation running, readable from Settings → Agents. */
function EmbeddedFrame(f: SetupFrame) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const arrived = useRef(false);
  useEffect(() => {
    if (!arrived.current) { arrived.current = true; return; }
    headingRef.current?.focus();
  }, [f.at]);
  return <div className={s.embedded}>
    <h3 ref={headingRef} tabIndex={-1} className={s.embeddedHeading}>{f.heading}</h3>
    {f.body}
  </div>;
}
