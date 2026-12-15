import { AgentCatalogStatus } from "../agents/AgentCatalogStatus";
import { useCallback, useEffect, useId, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Link } from "react-router-dom";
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
import { DONE, PHASE_STATUS, phaseOf, screenOf, type Screen } from "./setupPhase";
import { AGENTS_PATH, pendingOperation, pluginError, rejectedOperation, missingOperation, SETUP_STEP, SETUP_STEP_SIGNIN, setupPath, verifiedGeneration } from "./model";
import { api } from "../../lib/api";
import type { PluginActivationPreview, PluginCatalog, PluginGeneration, PluginOperation, PluginReview } from "../../types/plugins";
import button from "../ui/actionButton.module.css";
import s from "./PluginSetup.module.css";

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
  frame: Frame = EmbeddedFrame,
}: {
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
  const [error, setError] = useState("");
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
      }).catch(error => { if (epoch === routeEpoch.current) setError(pluginError(error)); });
    }
    setError("Nothing was started on the server. Try again.");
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
        if (!found) { setError("This installation is unavailable. Pick the agent again."); return; }
        // A Sign in link (a failed turn's login expired) opens on the sign-in panel even for a
        // verified copy; sign-in never runs on the enabled, active generation (as `canSignin`).
        setGeneration(gen); setReview(found.review);
        setSigninOpen(query.get(SETUP_STEP) === SETUP_STEP_SIGNIN && !(row?.enabled === true && row.active === gen));
      }
    }).catch(e => alive && setError(pluginError(e)));
    if (op) {
      void api.pluginOperation(op).then(result => { if (alive) accept(result); })
        .catch(error => {
          if (!alive) return;
          if (missingOperation(error)) forgetMissing(id ?? "", gen);
          else setError("The operation could not be read. Check its status before starting again.");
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
        accept(op); setError("");
        if (!pendingOperation(op)) await loadCatalog();
      }).catch(e => alive && epoch === routeEpoch.current && setError(pluginError(e)));
    }, 1200);
    return () => { alive = false; clearInterval(timer); };
  }, [operation, accept, loadCatalog]);

  const run = async (work: (current: Current) => Promise<void>) => {
    if (sending.current) return;
    const epoch = routeEpoch.current;
    const current: Current = async promise => {
      try {
        const result = await promise;
        if (epoch !== routeEpoch.current) throw new Error("Setup target changed");
        return result;
      } catch (error) {
        if (epoch !== routeEpoch.current) throw new Error("Setup target changed", { cause: error });
        throw error;
      }
    };
    sending.current = true; setBusy(true); setError("");
    try { await work(current); } catch (e) { if (epoch === routeEpoch.current) { setAuto(false); setError(pluginError(e)); } }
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
      throw new Error("This agent changed since it was shown (it was turned on, off or updated elsewhere). Nothing was turned on; check it and try again.");
    }
    setBinding({ active: row?.active ?? null, revision: fresh.roster_revision });
  };
  /** Install: review → install with the confirmations ticked on screen, bound to the roster read
   *  at this click; the chain then checks and turns it on. */
  const installNow = () => run(async current => {
    const target = selected || review?.plugin_id || "";
    const fromLocal = !locked && !!local.trim();
    setOrigin("install"); setUpdateFrom(null); setBinding(null); setReconfirm(null); chained.current = null; setAuto(true);
    const reviewed = await current(api.pluginReview({ ...(fromLocal ? { local: JSON.parse(local) as unknown } : { plugin_id: target }), ...(!locked && adopted.trim() ? { adopted_path: adopted.trim() } : {}) }));
    // The click covered what was ticked on screen: a local source or an adopted binary needs its own tick.
    if (reviewed.source === "local" && !localConfirmed || reviewed.adopted_path && !adoptConfirmed) {
      throw new Error("This installation needs your confirmation under Details first. Nothing was installed.");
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
    if (kind === "activate" && !bound) throw new Error("Turning it on needs a confirmed agent state; reload and try again.");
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
    setSigninOpen(true); setSigninChain(chain);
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
    if (now.revision !== shownAt) throw new Error("This agent changed since its versions were shown. Check them again, then turn it on.");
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
  const setupOnly = setupChanges(entryShown, activeGen);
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
      throw new Error("This agent changed since the update was shown (it was disabled, removed or updated). Nothing was installed.");
    }
    setBinding({ active: now.id, revision: fresh.roster_revision });
    const reviewed = await current(api.pluginReview({ plugin_id: selected }));
    // The confirmation covered the entry on screen. A server review of anything else — a newer
    // cut landed meanwhile, or a source that would need its own consent — installs nothing.
    if (reviewed.recipe_digest !== entryShown.digest || reviewed.source === "local" || reviewed.adopted_path) {
      throw new Error("The agent catalog changed since this update was shown. Nothing was installed; check the update again.");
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
  const screen = screenOf(facts);
  const phase = phaseOf(facts);
  const label = review?.entry.manifest.identity.label ?? entryShown?.manifest.identity.label ?? (selected || "the agent");
  const version = manifestVersion(review?.entry.manifest ?? entryShown?.manifest);
  const activeHere = !!generation && installation?.active === generation;
  // What the installed copy would replace, said before the click that turns it on.
  const replacing = installation?.active && installation.active !== generation
    ? manifestVersion(installation.generations?.find(g => g.id === installation.active)?.review.entry.manifest) : null;
  const dirty = !isEnabled && (busy || unresolved || chainOn || signinLive || !!local.trim() || !!adopted.trim());

  const exitLabel = screen === "update" ? "Not now" : exitTo
    ? (isEnabled || screen === "progress" ? "Back to agents" : "Cancel")
    : isEnabled ? "Done" : "Close";
  const exit = exitTo ? <Link className={button.ghost} to={exitTo}>{exitLabel}</Link>
    : onCancel ? <button type="button" className={button.ghost} onClick={onCancel}>{exitLabel}</button> : null;
  const alert = error ? <div role="alert" className={`${s.note} ${s.error}`}>{error}</div> : null;
  const access = !entryShown && !local.trim() ? null
    : local.trim() && !entryShown ? "A local manifest's agent runs as your account on this host and can use your files and the network."
      : entryShown?.manifest.runtime?.kind === "chat" ? `${label} sends your conversations to the endpoint you set, and its check sends one test message.`
        : entryShown?.manifest.runtime?.kind === "api" ? `${label} drives the installed ${entryShown.manifest.api?.source ?? "console agent"} CLI through its structured protocol, with that agent's login and config. You approve each request it makes.`
          : `${label} runs as your account on this host and can use your files and the network. Its check starts a short test conversation, which can contact ${entryShown?.manifest.identity.publisher ?? "the vendor"} and use quota.`;
  const sourceLine = entryShown && <>{entryShown.manifest.install?.authority ?? entryShown.manifest.identity.publisher}{" · "}{entryShown.source === "bundled" ? "bundled with BattleLab" : `signed catalog${catalog?.feed.sequence ? ` cut #${catalog.feed.sequence}` : ""}`}</>;
  const installedIds = new Set([...(catalog?.plugins.filter(p => p.enabled).map(p => p.id) ?? []), ...roster.engines.filter(e => e.present).map(e => e.id)]);
  const staleVersion = staleEntry ? manifestVersion(staleEntry.manifest) ?? "the catalog’s version" : null;
  const staleNote = staleEntry && review && <section className={s.note} aria-label="Older copy" data-testid="setup-stale">
    <p>This copy is {review.entry.manifest.identity.label} {manifestVersion(review.entry.manifest) ?? ""}, installed from an older catalog recipe. The catalog now offers {manifestVersion(staleEntry.manifest) ?? "a newer recipe"}.</p>
  </section>;
  const refusalText = refusals.length > 0 && review ? <>
    {refusals.map(r => `${r.label} needs ${review.entry.manifest.identity.label} ${r.floor} or later`).join("; ")}.
    {" "}Turning on {shownPreview?.value?.next ?? "this version"} would make {refusals.map(r => r.label).join(" and ")} unavailable, so it can’t be turned on. Install the catalog’s version, or disable {refusals.map(r => r.label).join(" and ")} first.</> : null;
  const endpointCard = isChat && review && generation ? <AgentEndpointCard engine={review.plugin_id} generation={generation} readOnly={endpointFrozen} onSaved={async () => {
    setCatalog(current => current && ({ ...current, plugins: current.plugins.map(p => ({ ...p, generations: p.generations?.map(g => g.id === generation ? { ...g, verification: null } : g) })) }));
    setEnabled(false); await loadCatalog();
  }} /> : null;
  const providersNote = providersLater && review && <p className={s.note} data-testid="setup-providers-later">
    {review.entry.manifest.identity.label} needs no sign-in here: its check uses its free built-in models. Once it is on, connect providers on its page in Settings → Agents.</p>;
  // What turning on changes (#1852): `current → next`, and a downgrade said in words.
  const versionsList = shownPreview?.value && <dl className={s.kv} aria-label="What turning on changes">
    <dt>Version</dt><dd data-testid="enable-versions">{shownPreview.value.current ?? "current version unknown"} → <b>{shownPreview.value.next ?? "unknown"}</b>
      {shownPreview.value.older && <> <b className={s.older}>older</b></>}</dd>
    {shownPreview.value.older && <><dt>Running sessions</dt><dd>Keep {shownPreview.value.current} until they restart; new sessions start on the older {shownPreview.value.next}.</dd></>}
  </dl>;
  const failedCheck = pinned?.verification?.results.find(r => !r.passed);
  const failure = error || (refusals.length > 0 && phase === 2 ? "It can’t be turned on: an API client needs a newer version."
    : phase === 1 && operation?.kind === "verify" && failedCheck ? failedCheck.detail
      : operation?.error ?? (phase === 0 ? "The download didn’t finish." : phase === 1 ? operation?.kind === "signin" ? "Sign-in didn’t finish." : "Its check didn’t pass." : "It couldn’t be turned on."));
  const tryAgain = () => {
    if (phase === 0) retryInstall();
    else if (phase === 1) void finishSetup();
    else if (refusals.length > 0 || shownPreview && !shownPreview.value) { setError(""); setPreviewTry(n => n + 1); }
    else void enableNow();
  };

  let heading: string;
  let body: ReactNode;
  if (screen === "pick") {
    heading = locked ? `Add ${label}` : "Add an agent";
    const installDisabled = busy || unresolved || !catalog || (!locked && local.trim()
      ? !localConfirmed : !selected || entryShown?.installable === false) || (!locked && !!adopted.trim() && !adoptConfirmed);
    body = <>
      <p className={s.sub}>{locked ? "BattleLab installs it, checks that it runs and turns it on." : "Pick one. BattleLab installs it, checks that it runs and turns it on."}</p>
      {alert}
      {catalog?.feed.error && <p className={`${s.note} ${s.error}`} role="alert">{catalog.feed.error}</p>}
      {locked ? entryShown && <section className={s.panel} aria-label="Agent">
        <h2>{entryShown.manifest.identity.label}</h2>
        <p>{manifestVersion(entryShown.manifest)} · {entryShown.manifest.identity.publisher}</p>
      </section> : <>
        {/* #2245: the cards offer what this host can install; what it can't is a disabled card
            (still findable), its reason explained below — a disabled card can't be picked to read it. */}
        <div role="radiogroup" aria-label="Agent" className={s.cards}>
          {[...picker.offered, ...picker.blocked].map(c => {
            const id = c.manifest.identity.id;
            const off = c.installable === false;
            const on = selected === id;
            return <label key={id} className={`${s.card}${on ? ` ${s.cardOn}` : ""}${off ? ` ${s.cardOff}` : ""}`}>
              <input type="radio" name={radioName} value={id} checked={on} disabled={off} onChange={() => setSelected(id)} />
              <span className={s.cardName}>{c.manifest.identity.label}</span>
              <span className={s.cardMeta}>{manifestVersion(c.manifest)} · {c.manifest.identity.publisher}</span>
              {off ? <span className={s.tag}>Can’t be installed here</span>
                : on ? <span className={`${s.tag} ${s.tagOn}`}>✓ Selected</span>
                  : installedIds.has(id) ? <span className={`${s.tag} ${s.tagOk}`}>Installed</span> : null}
            </label>;
          })}
        </div>
        {picker.blocked.length > 0 && <div className={`${s.note} ${s.listNote}`} data-testid="agents-blocked">
          <span>These agents can’t be installed on this host right now:</span>
          <ul className={s.reasons}>{picker.blocked.map(c => <li key={c.manifest.identity.id}><b>{c.manifest.identity.label}</b>{c.reason && c.reason !== catalog?.feed.error ? <> — {c.reason}</> : null}</li>)}</ul>
        </div>}
        {picker.included.length > 0 && <div data-testid="agents-included">
          <p>Included with BattleLab: {picker.included.map(c => c.manifest.identity.label).join(", ")}.
            {" "}An API agent isn’t installed on its own: it uses its source agent’s installation. Set it up in <Link to={AGENTS_PATH}>Agents</Link>.</p>
          {picker.needs.length > 0 && <ul className={s.reasons}>
            {picker.needs.map(n => <li key={n.entry.manifest.identity.id}><b>{n.entry.manifest.identity.label}</b> needs <b>{n.source}</b> installed first.</li>)}
          </ul>}
        </div>}
      </>}
      {access && <p data-testid="setup-access">{access}</p>}
      {entryShown && !local.trim() && versionNow && selectedRow?.active && <p className={s.note} data-testid="setup-replaces">
        {label} {versionNow} is on this host already: Install sets up {versionNext ?? "the catalog’s version"} and turns it on in its place once it passes its check.</p>}
      {entryShown?.reason && <p className={s.note}>{entryShown.reason}</p>}
      <details className={s.details}>
        <summary>Details — source, version and pinned files{!locked && " · local manifest · existing binary"}</summary>
        <div className={s.stack}>
          {entryShown && <dl className={s.kv} aria-label="Source and pinned files">
            <dt>Source</dt><dd>{sourceLine}</dd>
            <dt>Version</dt><dd>{manifestVersion(entryShown.manifest)}</dd>
            <dt>Publisher</dt><dd>{entryShown.manifest.identity.publisher}</dd>
            <dt>Recipe</dt><dd className={s.digest}>{entryShown.digest}</dd>
          </dl>}
          {!locked && <>
            <label className={s.field}><span>Manifest and recipe JSON</span><textarea className={s.input} value={local}
              onChange={e => { setLocal(e.target.value); setLocalConfirmed(false); }} spellCheck={false} autoComplete="off" /></label>
            {local.trim() && <>
              <p className={s.note}>Local manifests are untrusted: Install uses this manifest instead of the card, and passing its check does not make its publisher trusted.</p>
              <label className={s.check}><input type="checkbox" checked={localConfirmed} onChange={e => setLocalConfirmed(e.target.checked)} />I trust this exact local manifest and artifact recipe.</label>
            </>}
            <label className={s.field}><span>Existing binary path (optional)</span><input className={s.input} value={adopted}
              onChange={e => { setAdopted(e.target.value); setAdoptConfirmed(false); }} placeholder="/absolute/path/to/agent" autoComplete="off" /></label>
            {adopted.trim() && <label className={s.check}><input type="checkbox" checked={adoptConfirmed} onChange={e => setAdoptConfirmed(e.target.checked)} />Use the existing binary at this path. BattleLab pins its SHA-256 when it installs.</label>}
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
          {!locked && local.trim() ? "Install from manifest" : selected && entryShown ? `Install ${label}` : "Install"}</button>
        {exit}
      </div>
    </>;
  } else if (screen === "update") {
    heading = `Update ${label}`;
    body = <>
      {alert}
      {updatable && <section className={s.panel} aria-label="Update summary">
        <h2>Update {label}?</h2>
        <p className={s.versions} data-testid="update-versions">{setupOnly ? <>{versionNow} · same version</> : <>{versionNow ?? "not installed"} → <b>{versionNext ?? "?"}</b></>}</p>
        {setupOnly && <p data-testid="update-changes">BattleLab’s setup for {label}: {setupOnly.join(", ")}. The {label} program itself stays the same.</p>}
        <p>Keeps your sign-in. Running sessions stay on {versionNow ?? "the current version"} until they restart. If anything fails, nothing changes.</p>
        {entryShown?.reason && <p className={s.note}>{entryShown.reason}</p>}
        <details className={s.details}><summary>Details</summary>
          <dl className={s.kv}>
            <dt>Source</dt><dd>{sourceLine}</dd>
            <dt>Check</dt><dd>Runs the {setupOnly ? "updated setup" : "new version"} in a separate workspace before anything switches: it starts and resumes a test conversation, can access host files, create vendor history, contact the vendor and use quota.</dd>
            <dt>Recipe</dt><dd className={s.digest}>{entryShown?.digest}</dd>
          </dl>
        </details>
        <div className={s.row}>
          <button type="button" className={button.primary} disabled={busy || !entryShown || entryShown.installable === false} onClick={() => void update()}>{setupOnly ? "Apply setup update" : "Update"}</button>
          {exit}
        </div>
      </section>}
      {!updatable && catalog && <>
        <p className={s.note} role="status" data-testid="update-unavailable">
          {selectedRow?.enabled && activeGen && olderCatalog
            ? <>There is no update to confirm: the catalog’s {label} {entryShown?.manifest.identity.version} is older than the installed {activeGen.review.entry.manifest.identity.version}. Nothing will be installed. To go back to an earlier version, use Roll back on the agent’s page.</>
            : <>There is no update to confirm: {label} is {!selectedRow?.enabled || !activeGen ? "not enabled on this host" : "already on the catalog’s version"}. Nothing will be installed.</>}</p>
        <div className={s.row}>{exit}</div>
      </>}
    </>;
  } else if (screen === "progress") {
    heading = origin === "update" && updateFrom ? setupOnly ? `Updating ${label} setup` : `Updating to ${version ?? "the new version"}`
      : origin === "finish" ? `Setting up ${label}` : `Installing ${label}`;
    body = <>
      <p className={s.sub}>Usually under a minute. Keep this page open — if you leave, finish later from Settings → Agents.</p>
      <SetupBar name={label} version={version} phase={Math.min(phase, DONE - 1)} failed={false}
        status={unknownOperation ? "Reading the server’s answer…" : operation?.state === "cleanup_pending" ? "Cleaning up…" : PHASE_STATUS[Math.min(phase, DONE - 1)]}
        aside={updateFrom ? `${updateFrom} stays on until this passes` : undefined} />
      {alert}
      {unknownOperation && <div className={s.note}><p>The answer to this request hasn’t been read yet. Reloading this page only checks the same request; it never sends it again.</p>
        <button type="button" className={button.ghost} onClick={() => void readOperation()} disabled={busy}>Check status</button></div>}
      {operation?.state === "cleanup_pending" && <button type="button" className={button.ghost} disabled={busy} onClick={() => void recover()}>Retry cleanup</button>}
      <div className={s.row}>{exit}</div>
    </>;
  } else if (screen === "signin") {
    heading = `Sign in to ${label}`;
    const opReady = operation?.kind === "signin" && operation.state === "ready";
    body = <>
      <p className={s.sub}>{label} is installed. Sign in with your {review?.entry.manifest.identity.publisher ?? "vendor"} account{signinChain ? " — setup finishes by itself afterwards." : ", then finish setup."}</p>
      {alert}
      <p className={s.quiet}>BattleLab doesn’t save what you type here or what the vendor prints; the vendor can keep its sign-in in its own files. If it asks whether to trust this folder, answer here: the check uses the same private workspace.</p>
      {connected && <SignInTerminal key={connected} target={pluginSignIn(connected)} onEnded={() => { setSigninEnded(connected); void readOperation(); }} />}
      <div className={s.row}>
        {opReady && !connected ? <>
          <button type="button" className={button.primary} disabled={busy} onClick={() => setConnected(operation.id)}>Connect sign-in terminal</button>
          <button type="button" className={button.ghost} disabled={busy} onClick={() => void run(async current => accept(await current(api.pluginCancel(operation.id))))}>Cancel sign-in attempt</button>
        </> : signinLive ? <button type="button" className={button.ghost} onClick={closeSignin}>Cancel sign-in</button> : <>
          <button type="button" className={button.primary} disabled={busy || pending} onClick={() => void signIn(signinChain)}>Start sign-in</button>
          <button type="button" className={button.ghost} disabled={busy} onClick={closeSignin}>Not now</button>
        </>}
        {exit}
      </div>
    </>;
  } else if (screen === "error") {
    heading = origin === "update" && updateFrom ? "Update didn’t finish" : "Setup didn’t finish";
    const offerSignin = phase === 1 && canSignin;
    body = <>
      <p className={s.sub} data-testid={updateFrom ? "update-failed" : undefined}>{updateFrom
        ? `Nothing was changed: ${updateFrom} stays on. Your sessions and sign-ins are as they were.`
        : "Nothing was changed. Your sessions and sign-ins are as they were."}</p>
      <SetupBar name={label} version={version} phase={Math.min(phase, DONE - 1)} failed status={failure} />
      {phase === 2 && versionsList}
      {refusalText && <p role="alert" className={`${s.note} ${s.error}`} data-testid="enable-refused">{refusalText}</p>}
      {phase === 2 && staleNote}
      {offerSignin && <p>If {label} isn’t signed in on this host yet, <b>Sign in</b> and setup continues by itself. Otherwise <b>Try again</b>.</p>}
      {phase === 1 && endpointCard && <>
        {!endpointFrozen && <p>If its endpoint is wrong, correct it below and save, then <b>Try again</b>.</p>}
        {endpointCard}</>}
      {phase >= 1 && pinned?.verification && <details className={s.details}><summary>What went wrong — each check and its message</summary>
        <ul className={s.checks}>{pinned.required_checks.map(check => {
          const result = pinned.verification?.results.find(r => r.check === check);
          return <li key={check}><span>{check}<small>{result?.detail ?? "Not run."}</small></span><b>{result ? result.passed ? "Passed" : "Failed" : "Not run"}</b></li>;
        })}</ul>
      </details>}
      <div className={s.row}>
        <button type="button" className={button.primary} disabled={busy} onClick={tryAgain}>Try again</button>
        {offerSignin && <button type="button" className={button.ghost} disabled={busy} onClick={() => void signIn(true)}>Sign in</button>}
        {phase === 2 && staleEntry && <button type="button" className={button.ghost} disabled={busy} onClick={installInstead}>Install {staleVersion} instead</button>}
        {exit}
      </div>
    </>;
  } else if (screen === "resume") {
    heading = `Finish setting up ${label}`;
    // The endpoint card sits second in both re-entry screens (resume, turnon), so saving it — which
    // moves a verified copy back to resume — keeps the same card and its "Saved" note.
    body = <><>
      <p className={s.sub}>{isChat ? "It’s installed but not on yet. Set its endpoint, then Continue: setup checks that it answers and turns it on."
        : "It’s installed but not on yet. Finish setup checks that it runs, then turns it on."}</p>
      <SetupBar name={label} version={version} phase={1} failed={false} status="Not checked yet" />
      {replacing && <p className={s.note} data-testid="setup-replaces">{installation?.enabled
        ? `${label} ${replacing} is on now: this copy takes its place once it passes its check. Running sessions keep ${replacing} until they restart.`
        : `${label} is off (last on ${replacing}): finishing setup turns it on again with this copy.`}</p>}
      {staleNote}
    </>{endpointCard}<>
      {providersNote}
      <div className={s.row}>
        {staleEntry && <button type="button" className={button.primary} disabled={busy} onClick={installInstead}>Install {staleVersion} instead</button>}
        <button type="button" className={staleEntry ? button.ghost : button.primary} disabled={busy || unresolved} onClick={() => void finishSetup()}>
          {staleEntry ? `Finish setup with ${manifestVersion(review?.entry.manifest) ?? "this copy"} anyway` : isChat ? "Continue" : "Finish setup"}</button>
        {exit}
      </div>
    </></>;
  } else if (screen === "turnon") {
    heading = activeHere ? `Turn on ${label}` : `Finish setting up ${label}`;
    const thisVersion = manifestVersion(review?.entry.manifest) ?? "this version";
    body = <><>
      <p className={s.sub}>{activeHere ? `${label} is off. Turning it on lets new sessions use it again.` : "It passed its check. Turning it on lets new sessions use it."}</p>
      {alert}
      <SetupBar name={label} version={version} phase={2} failed={false} status="Ready to turn on" />
      {versionsList}
      {shownPreview && !shownPreview.value && <div className={s.note} role="alert" data-testid="enable-preview-unavailable">
        <p>What turning it on changes couldn’t be read, so it can’t be turned on yet.</p>
        <button type="button" className={button.ghost} disabled={busy} onClick={() => setPreviewTry(n => n + 1)}>Try again</button></div>}
      {staleNote}
    </>{endpointCard}<>
      {reconfirm ? <section className={s.panel} aria-label="Confirm again" data-testid="update-reconfirm">
        <p>{reconfirm.since
          ? <>Since you confirmed this, {label} {!reconfirm.enabled ? "was disabled or removed" : `changed to ${reconfirm.version ?? "another version"}`}.</>
          : <>{label} is {!reconfirm.enabled ? `disabled on this host (last on ${reconfirm.version ?? "another version"})` : `on ${reconfirm.version ?? "another version"}`}.</>}
          {" "}{!reconfirm.enabled
            ? <b>Turning on {thisVersion} re-enables an agent that is disabled.</b>
            : <>Turning on {thisVersion} replaces it; running sessions keep it until they restart.</>}</p>
        <div className={s.row}>
          <button type="button" className={button.ghost} disabled={busy} onClick={() => setReconfirm(null)}>Leave it as it is</button>
          <button type="button" className={button.primary} disabled={busy || unresolved || !previewReady || refusals.length > 0} onClick={enableAgain}>Turn on {thisVersion} anyway</button>
        </div>
      </section> : <div className={s.row}>
        {staleEntry && <button type="button" className={button.primary} disabled={busy} onClick={installInstead}>Install {staleVersion} instead</button>}
        <button type="button" className={staleEntry ? button.ghost : button.primary} disabled={busy || unresolved || !previewReady || refusals.length > 0} onClick={() => void enableNow()}>
          {staleEntry ? `Turn on ${thisVersion} anyway` : activeHere ? `Turn on ${label}` : "Finish setup"}</button>
        {exit}
      </div>}
    </></>;
  } else {
    heading = `${label} is ready`;
    body = <>
      <p className={s.sub}>{updateFrom ? `New sessions use ${version ?? "the new version"} now. Running sessions keep ${updateFrom} until they restart.` : "New sessions can use it now."}</p>
      <SetupBar name={label} version={version} phase={DONE} failed={false} status="Installed and on" />
      {providersNote}
      <div className={s.row}>
        {exitTo && <Link className={button.primary} to={NEW_SESSION_PATH}>Start a session</Link>}
        {exit}
      </div>
    </>;
  }

  return <Frame at={SCREENS.indexOf(screen)} heading={heading} dirty={dirty}
    leaveTitle={signinLive ? "Leave sign-in?" : "Leave setup?"}
    leaveMessage={signinLive ? "Leaving closes this temporary terminal and interrupts sign-in. Nothing is turned on; finish later from Settings → Agents."
      : busy || unresolved || chainOn ? "Setup stops here and nothing is turned on. What already finished stays on this host: finish it later from Settings → Agents."
      : "Nothing was installed. What you entered here will be lost."}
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
