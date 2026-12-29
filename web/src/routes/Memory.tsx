import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowLeft, Download, Search } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { useBrand } from "../app/brand";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { engineName, useEngineRoster } from "../app/engineRoster";
import { relTime, sessionPathFromKey } from "../lib/format";
import { useIsMobile } from "../lib/useIsMobile";
import { useConfig } from "../app/config";
import type { MemoryNote, MemoryProject, MemorySession, MemoryView, NoteEdit, NoteType } from "../types/memory";
import { HQ_MEMORY_SCOPE } from "../types/memory";
import { ASK_CID_RE, hqConversationPath } from "../lib/routes";
import {
  beginMemoryRead,
  publishProjectMemory,
  readProjectMemory,
  setProjectMemory,
  useProjectMemory,
} from "../lib/projectMemoryStore";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import { AgentAccessCard } from "../components/memory/AgentAccessCard";
import { ImportCard } from "../components/memory/ImportCard";
import { StandingRules } from "../components/memory/StandingRules";
import { HQ_TYPE_ORDER, linkedFrom, TYPE_ORDER, TYPE_TAG, typeLabel, viaWord } from "../components/memory/memoryGraph";
import buttons from "../components/ui/actionButton.module.css";
import { Loader } from "../components/hud/Loader";
import { ShareActions } from "../components/share/ShareDialogs";
import styles from "./Memory.module.css";

const MemoryGraph = lazy(() => import("../components/memory/MemoryGraph"));
/** How often an open page takes in new notes — the same period as the server's own loop. */
const REFRESH_MS = 30_000;

type Mode = "graph" | "list" | "trays";
// A confirmation belongs to the project it was opened for: it carries that id, acts on it, and is
// dropped the moment another project is selected (browser history included).
type Confirm = { pid: string; returnTo: HTMLElement } & (
  | { kind: "clear" }
  | { kind: "delete"; note: MemoryNote }
  | { kind: "drop"; id: number; filename: string }
);
type Draft = { slug: string; name: string; description: string; type: NoteType; body: string; revision?: number };

/** Notes are at most a few KiB, so "0.0 MB" says nothing: bytes, then KiB. */
const noteSize = (t: (id: string, values?: Record<string, unknown>) => string, n: number) =>
  n < 1024 ? t("memory.size.bytes", { n: String(n) }) : t("memory.size.kib", { n: (n / 1024).toFixed(1) });
const message = (e: unknown): Said => (e instanceof Error ? e.message : keep("memory.requestFailed"));

function Writer({ session }: { session: MemorySession }) {
  const t = useT();
  const name = session.engine ? engineName(session.engine) : t("memory.unknownAgent");
  const to = session.key ? sessionPathFromKey(session.key) : null;
  const label = session.kind === "share"
    ? t("memory.fromFile")  // a share bundle's note (#1714 P4): no agent wrote it here
    : session.kind === "import"
    ? t("memory.writer.imported", { name })  // taken in from the agent's own memory (#1471): no session wrote it here
    : session.resolved
    ? t("memory.writer.session", { name, kind: session.kind || t("memory.agent") })
    : t("memory.writer.unresolved", { name, kind: session.kind || t("memory.agent") });
  return to ? <Link to={to} className={styles.writer}>{label}</Link> : <span className={styles.writer}>{label}</span>;
}

/** Library → Memory (#1441): each project's shared notebook — what agent sessions left for each
 *  other, who wrote it, and the trays for what was not taken in. Attribution is a label, and
 *  BattleLab cannot see who READ a note, so nothing here claims it. */
export default function Memory() {
  const t = useT();
  const brand = useBrand();
  useEngineRoster();
  const mobile = useIsMobile();
  const [params, setParams] = useSearchParams();
  const [projects, setProjects] = useState<MemoryProject[] | null>(null);
  // One slot per project: a response always lands in ITS project's slot, so a late answer for one
  // project can never overwrite another's — whatever the order in which they settle.
  const [views, setViews] = useState<Record<string, MemoryView>>({});
  const [error, setError] = useState<unknown>(null);
  const [status, setStatusFor] = useState<{ pid: string | null; text: Said }>({ pid: null, text: "" });
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<Mode>(mobile ? "list" : "graph");
  const [selected, setSelected] = useState<string | null>(params.get("note"));
  const [query, setQuery] = useState("");
  const [searchResult, setSearchResult] = useState<{ pid: string; query: string; slugs: string[]; state: string } | null>(null);
  const [searchError, setSearchError] = useState<Said>("");
  const [draft, setDraft] = useState<Draft | null>(null);
  // The draft a Save in flight submitted: its editor is locked until the Save settles; any other
  // editor stays usable.
  const [saving, setSaving] = useState<Draft | null>(null);
  const [release, setRelease] = useState<{ id: number; text: string } | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [typed, setTyped] = useState("");
  const [typeFilter, setTypeFilter] = useState<NoteType | "">("");
  const [engineFilter, setEngineFilter] = useState("");
  const live = useRef(true);
  const loadGeneration = useRef(new Map<string, number>());
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const pid = params.get("project") ?? projects?.find(p => p.enabled)?.id ?? projects?.[0]?.id ?? null;
  const hq = pid === HQ_MEMORY_SCOPE;
  // The project's memory flag is drawn from the shared store (#2143): HQ → Projects draws the same
  // switch, and whichever page toggled last, both show what the server answered.
  const sharedEnabled = useProjectMemory(hq ? null : pid);
  const loadedView = pid ? views[pid] ?? null : null;
  const view = useMemo(
    () =>
      loadedView && !loadedView.specialist && sharedEnabled !== undefined && sharedEnabled !== loadedView.enabled
        ? { ...loadedView, enabled: sharedEnabled }
        : loadedView,
    [loadedView, sharedEnabled],
  );
  // A message belongs to the project it is about; it is shown only while that project is selected.
  const setStatus = (text: Said, about: string | null = pid) => setStatusFor({ pid: about, text });
  const statusText = status.pid === null || status.pid === pid ? status.text : "";
  // Trays are their own tab only on a phone; on a desktop they sit under the graph or list.
  const shown: Mode = !mobile && mode === "trays" ? "graph" : mode;
  // A different project starts clean: reset during render (not in an effect) when the id changes.
  const [shownPid, setShownPid] = useState(pid);
  const noteParam = params.get("note");
  const [shownNote, setShownNote] = useState(noteParam);
  if (noteParam !== shownNote) {
    setShownNote(noteParam); setSelected(noteParam); setDraft(null);
  }
  if (pid !== shownPid) {
    setShownPid(pid);
    setSelected(params.get("note")); setDraft(null); setRelease(null); setConfirm(null); setTyped(""); setEngineFilter("");
  }

  const loadProjects = useCallback(async () => {
    // Through the shared store: every row's flag is published as the server's answer (#2143).
    const next = await readProjectMemory();
    if (live.current) setProjects(next);
  }, []);
  // `given` is a view the caller already has (the ingest pass returns one, #1501): it is applied
  // under the same generation rule as a fetched one, so it never overwrites a newer load.
  const loadView = useCallback(async (id: string, given?: MemoryView) => {
    const generation = (loadGeneration.current.get(id) ?? 0) + 1;
    loadGeneration.current.set(id, generation);
    const seq = beginMemoryRead();
    const next = given ?? await api.memory(id);
    // Only a read THIS call started publishes: an ingest pass's view (`given`) began before now,
    // so its flag could be older than a toggle that settled in between.
    if (!given && id !== HQ_MEMORY_SCOPE && !next.specialist) publishProjectMemory(id, next.enabled, seq);
    // The newest load of THIS project wins; other projects' slots are never touched.
    if (live.current && loadGeneration.current.get(id) === generation) setViews(v => ({ ...v, [id]: next }));
  }, []);
  useEffect(() => { loadProjects().catch(e => live.current && setError(e)); }, [loadProjects]);
  useEffect(() => {
    if (pid) loadView(pid).catch(e => live.current && setError(e));
  }, [pid, loadView]);
  // Take in what agents left since the last pass, so the page is never 30 s stale. The pass is a
  // CSRF-guarded POST, so it waits for the config read that primes the token — fired at mount it
  // was refused 403 before the token existed. A refused pass (e.g. the secret check is
  // unavailable, 503) keeps the inbox files and says so; the view stays what it was.
  // An open page keeps taking in what agents leave: the same pass every REFRESH_MS while it is
  // visible (the server's own loop runs on the same period).
  const ready = useConfig() !== null;
  // Every accepted notebook refresh also revalidates an unchanged query: new notes, index
  // catch-up and a recovered search service must converge without an operator editing it.
  useEffect(() => {
    if (!ready || !pid || !query.trim()) return;
    let stale = false;
    const timer = window.setTimeout(() => {
      setSearchError("");
      api.searchMemory(query, [pid]).then(result => {
        if (!stale) setSearchResult({ pid, query, slugs: result.hits.map(h => h.slug), state: result.state });
      }).catch(e => { if (!stale) { setSearchResult(null); setSearchError(message(e)); } });
    }, 300);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [ready, pid, query, view]);
  useEffect(() => {
    if (!pid || !ready) return;
    let stale = false;
    const tick = () => {
      if (document.visibilityState === "hidden") return;
      // One request per tick: the pass answers with the fresh view (#1501).
      api.ingestMemory(pid)
        .then(res => { if (!stale) return loadView(pid, res.view); })
        .catch(e => { if (!stale && live.current) setStatusFor({ pid, text: e instanceof ApiError ? e.message : keep("memory.status.ingestFailed") }); });
    };
    tick();
    const timer = window.setInterval(tick, REFRESH_MS);
    return () => { stale = true; window.clearInterval(timer); };
  }, [pid, ready, loadView]);

  const perform = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(null); setStatus("");
    try { await action(); } catch (e) { if (live.current) setError(e); }
    finally { if (live.current) setBusy(false); }
  };
  // A follow-up refreshes the project the action was ABOUT, never whichever is selected by then.
  const refresh = async (id: string) => { await loadView(id); await loadProjects(); };

  const notes = useMemo(() => view?.notes ?? [], [view]);
  const engines = useMemo(() => [...new Set(notes.map(n => n.session.engine).filter(Boolean))].sort(), [notes]);
  // A filter for an agent this project has no notes from is no filter: the select could not show it.
  const agent = engines.includes(engineFilter) ? engineFilter : "";
  const visible = useMemo(() => {
    const found = searchResult?.pid === pid && searchResult.query === query ? searchResult.slugs : [];
    const rows = notes.filter(n =>
      (!typeFilter || n.type === typeFilter)
      && (!agent || n.session.engine === agent)
      && (!query.trim() || found.includes(n.slug)));
    return query.trim() ? rows.sort((a, b) => found.indexOf(a.slug) - found.indexOf(b.slug)) : rows;
  }, [notes, query, typeFilter, agent, searchResult, pid]);
  const current = notes.find(n => n.slug === selected) ?? null;
  const project = projects?.find(p => p.id === pid) ?? null;
  const trays = (view?.pending.length ?? 0) + (view?.refused.length ?? 0) + (view?.quarantine.length ?? 0);

  const toggle = () => perform(async () => {
    if (!pid || !view) return;
    const id = pid;
    await setProjectMemory(id, !view.enabled);
    await refresh(id);
    setStatus(view.enabled ? keep("memory.status.off") : keep("memory.status.on"), id);
  });
  const toggleCapture = () => perform(async () => {
    if (!view) return;
    await api.setMemoryCapture(!view.capture?.enabled);
    await refresh(HQ_MEMORY_SCOPE);
    setStatus(view.capture?.enabled ? keep("memory.status.captureOff") : keep("memory.status.captureOn"), HQ_MEMORY_SCOPE);
  });
  const copy = async () => {
    if (!view) return;
    try { await navigator.clipboard.writeText(view.instructions); setStatus(keep("memory.status.copied")); }
    catch { setStatus(keep("memory.status.copyFailed")); }
  };
  const save = () => perform(async () => {
    if (!pid || !draft) return;
    const id = pid;
    const submitted = draft;
    setSaving(submitted);
    const original = notes.find(n => n.slug === draft.slug);
    const edit: NoteEdit = {};
    for (const k of ["name", "description", "type", "body"] as const) if (original?.[k] !== draft[k]) (edit as Record<string, string>)[k] = draft[k];
    try {
      if (Object.keys(edit).length) await api.editMemoryNote(id, submitted.slug, { ...edit, revision: submitted.revision });
    } finally {
      if (live.current) setSaving(null);
    }
    // Close only the editor this Save came from: by the time it settles, another note's (or another
    // project's) editor may be open with edits of its own.
    setDraft(d => (d === submitted ? null : d)); await refresh(id); setStatus(keep("memory.status.saved", { name: submitted.name }), id);
  });
  const doConfirm = () => perform(async () => {
    if (!confirm || confirm.pid !== pid) return; // never act on a project other than the dialog's
    const id = confirm.pid;
    if (confirm.kind === "clear") { await api.clearMemory(id); setSelected(null); setStatus(keep("memory.status.cleared"), id); }
    if (confirm.kind === "delete") { await api.deleteMemoryNote(id, confirm.note.slug, confirm.note.revision); setSelected(null); setStatus(confirm.note.type === "rule" ? keep("memory.status.forgotRule", { name: confirm.note.name }) : keep("memory.status.deleted", { name: confirm.note.name }), id); }
    if (confirm.kind === "drop") { await api.dropQuarantined(id, confirm.id); setStatus(keep("memory.status.dropped", { file: confirm.filename }), id); }
    setConfirm(null); setTyped(""); await refresh(id);
  });
  const takeIn = () => perform(async () => {
    if (!pid || !release) return;
    const id = pid;
    const { slug } = await api.releaseQuarantined(id, release.id, release.text);
    setRelease(null); await refresh(id); setSelected(slug); setStatus(keep("memory.status.takenIn"), id);
  });

  // A new standing rule (#2729): saved as the operator; the form shows a refusal itself.
  const addRule = async (title: string, body: string) => {
    await api.addMemoryNote(HQ_MEMORY_SCOPE, { title, body, type: "rule" });
    await refresh(HQ_MEMORY_SCOPE);
    setStatus(keep("memory.status.savedRule", { title }), HQ_MEMORY_SCOPE);
  };
  const rulesSection = hq && view?.rules && !view.specialist ? (
    <StandingRules
      rules={view.rules}
      notes={notes}
      busy={busy}
      onAdd={addRule}
      onEdit={n => { setSelected(n.slug); setDraft({ slug: n.slug, name: n.name, description: n.description, type: n.type, body: n.body, revision: n.revision }); }}
      onForget={(n, from) => setConfirm({ kind: "delete", pid: HQ_MEMORY_SCOPE, note: n, returnTo: from })}
    />
  ) : null;

  const errorView = error ? <div className={styles.error} role="alert">{said(t, message(error))}</div> : null;


  // The selected project's bar: what it is, whether it's on, and what can be done to it — over the
  // graph, so the switch and Clear are next to the notes they act on, not in the project rail.
  const projectBar = view && project && (
    <div className={styles.projectBar} aria-label={hq ? t("memory.bar.notebookLabel", { name: project.name }) : t("memory.bar.projectLabel", { name: project.name })} role="group">
      <div className={styles.projectMain}>
        <div className={styles.projectTitle}>
          {!mobile && <>
            <span className={styles.swatch} style={{ background: project.color || "var(--engine-slate)" }} aria-hidden="true" />
            <h2>{project.name}</h2>
            <span className={styles.meta}>{t("memory.bar.notes", { n: String(notes.length), max: String(view.limits.notes) })}</span>
          </>}
          <button type="button" role="switch" aria-checked={hq ? !!view.capture?.enabled : view.enabled} aria-label={hq ? t("memory.bar.remember") : t("memory.bar.sharedFor", { name: project.name })} className={styles.switch} disabled={busy} onClick={hq ? toggleCapture : toggle}>
            <span className={styles.knob} aria-hidden="true" />
            <span className={styles.switchLabel}>{hq ? t("memory.bar.rememberState", { state: view.capture?.enabled ? t("memory.on") : t("memory.off") }) : view.enabled ? t("memory.on") : t("memory.off")}</span>
          </button>
        </div>
        <span className={styles.hint}>{hq ? t("memory.bar.hqHint") : view.enabled ? t("memory.access.joinAfterRestart") : t("memory.bar.offHint")}</span>
        {hq && <span className={styles.hint}>{t("memory.bar.hqRetention")}</span>}
      </div>
      <div className={styles.barActions}>
        {!mobile && <div className={styles.seg} role="group" aria-label={t("memory.bar.view")}>
          <button type="button" aria-pressed={shown === "graph"} onClick={() => setMode("graph")}>{t("memory.bar.graph")}</button>
          <button type="button" aria-pressed={shown === "list"} onClick={() => setMode("list")}>{t("memory.bar.list")}</button>
        </div>}
        {/* Share bundles (#1714 P4): Import… into this project, Export… from it; the Markdown .zip
            stays, as a link inside Export…. */}
        {hq ? <>
          <a className={buttons.ghost} href={api.memoryExportUrl(HQ_MEMORY_SCOPE)} download><Download size={14} aria-hidden="true" /> {t("memory.bar.export")}</a>
          <button type="button" className={`${buttons.ghost} ${styles.dangerButton}`} disabled={busy} onClick={e => setConfirm({ kind: "clear", pid: HQ_MEMORY_SCOPE, returnTo: e.currentTarget })}>{t("memory.bar.clear")}</button>
        </> : <ShareActions kind="memory" memory={{ id: view.project.id, name: view.project.name, enabled: view.enabled }} onImported={() => void refresh(view.project.id)}>
          <button type="button" className={`${buttons.ghost} ${styles.dangerButton}`} disabled={busy} onClick={e => pid && setConfirm({ kind: "clear", pid, returnTo: e.currentTarget })}>{t("memory.bar.clear")}</button>
        </ShareActions>}
      </div>
    </div>
  );

  // A specialist's notebook for this project (#1693 S3): its own bar — no switch (it follows the
  // project's), the way back to the project, and the same Export / Clear as any notebook.
  const notebookTitle = view?.specialist
    ? views[view.project.id]?.notebooks?.find(n => n.specialist === view.specialist)?.title ?? view.specialist
    : "";
  // What Clear names and asks to be typed: the notebook it clears, never its project (#1693).
  const clearName = view?.specialist ? `${notebookTitle} · ${view.project.name}` : view?.project.name ?? "";
  const notebookBar = view && view.specialist && (
    <div className={styles.projectBar} aria-label={t("memory.notebook.label", { title: notebookTitle })} role="group" data-testid="memory-notebook-bar">
      <div className={styles.projectMain}>
        <div className={styles.projectTitle}>
          <span className={styles.swatch} style={{ background: view.project.color || "var(--engine-slate)" }} aria-hidden="true" />
          <h2>{notebookTitle} · {view.project.name}</h2>
          {!mobile && <span className={styles.meta}>{t("memory.bar.notes", { n: String(notes.length), max: String(view.limits.notes) })}</span>}
        </div>
        <span className={styles.hint}>
          {t("memory.notebook.hint", { project: view.project.name })}{" "}
          <Link className={styles.notebookLink} to={{ search: `?project=${encodeURIComponent(view.project.id)}` }}>{t("memory.notebook.back", { project: view.project.name })}</Link>
        </span>
      </div>
      <div className={styles.barActions}>
        {!mobile && <div className={styles.seg} role="group" aria-label={t("memory.bar.view")}>
          <button type="button" aria-pressed={shown === "graph"} onClick={() => setMode("graph")}>{t("memory.bar.graph")}</button>
          <button type="button" aria-pressed={shown === "list"} onClick={() => setMode("list")}>{t("memory.bar.list")}</button>
        </div>}
        <a className={buttons.ghost} href={api.memoryExportUrl(pid ?? "")} download><Download size={14} aria-hidden="true" /> {t("memory.bar.export")}</a>
        <button type="button" className={`${buttons.ghost} ${styles.dangerButton}`} disabled={busy} onClick={e => pid && setConfirm({ kind: "clear", pid, returnTo: e.currentTarget })}>{t("memory.bar.clear")}</button>
      </div>
    </div>
  );
  // The project's specialist notebooks, beside its own notes.
  const notebooksCard = view && !view.specialist && (view.notebooks?.length ?? 0) > 0 && (
    <section className={styles.tray} aria-label={t("memory.notebooks.title")} data-testid="memory-notebooks">
      <h3>{t("memory.notebooks.title")}</h3>
      <p className={styles.small}>{t("memory.notebooks.lead")}</p>
      {view.notebooks.map(n => (
        <div key={n.scope} className={styles.trayItem}>
          <Link className={styles.notebookLink} to={{ search: `?project=${encodeURIComponent(n.scope)}` }}>{n.title}</Link>
          <span className={styles.meta}>{t("memory.import.notes", { count: n.notes, n: String(n.notes) })}</span>
        </div>
      ))}
    </section>
  );

  // Existing memory (#1471): one card per project — `key` drops everything it held when the
  // project changes, so a late answer for one project never shows under another.
  const importCard = view && pid && !hq && !view.specialist && (
    <ImportCard key={pid} pid={pid} projectName={view.project.name} disabled={busy} onImported={refresh} />
  );

  // Agent access (#1506 P2): which agents get the memory tool and which need the paragraph, from
  // the roster; the paragraph behind a disclosure. Same place as the old instructions card.
  const access = view && !hq && <AgentAccessCard enabled={view.enabled} paragraph={view.instructions} onCopy={copy} />;

  const emptyText = query.trim() && (searchResult?.pid !== pid || searchResult.query !== query) ? (said(t, searchError) || t("memory.list.searching")) : query || typeFilter || agent ? t("memory.list.noMatch") : hq ? t("memory.list.emptyHq") : t("memory.list.empty");
  const list = (
    <section className={styles.list} aria-label={t("memory.list.label")}>
      <label className={styles.search}><Search size={16} aria-hidden="true" /><input aria-label={t("memory.list.search")} placeholder={t("memory.list.search")} value={query} onChange={e => setQuery(e.target.value)} /></label>
      {query.trim() && searchResult?.pid === pid && searchResult.query === query && <p className={styles.small} role="status">{searchResult.state === "ready" ? t("memory.list.searchReady") : searchResult.state === "keyword-only" ? t("memory.list.searchKeyword") : t("memory.list.searchState", { state: searchResult.state })}</p>}
      <div className={styles.filters}>
        <select aria-label={t("memory.list.byType")} value={typeFilter} onChange={e => setTypeFilter(e.target.value as NoteType | "")}>
          <option value="">{t("memory.list.allTypes")}</option>
          {(hq ? HQ_TYPE_ORDER : TYPE_ORDER).map(ty => <option key={ty} value={ty}>{typeLabel(ty)}</option>)}
        </select>
        <select aria-label={t("memory.list.byAgent")} value={agent} onChange={e => setEngineFilter(e.target.value)}>
          <option value="">{t("memory.list.allAgents")}</option>
          {engines.map(e => <option key={e} value={e}>{engineName(e)}</option>)}
        </select>
      </div>
      {visible.map(n => (
        <button key={n.slug} type="button" className={styles.row} aria-pressed={n.slug === selected} onClick={() => { setSelected(n.slug); setDraft(null); }}>
          <span className={styles.tag} data-type={n.type}>{TYPE_TAG[n.type]}</span>
          <span className={styles.rowText}>
            <span className={styles.rowName}>{n.name}</span>
            <span className={styles.meta}>{n.source ? t("memory.hqConversation") : n.session.kind === "share" ? t("memory.fromFile") : <>{n.session.engine ? engineName(n.session.engine) : t("memory.unknown")} · {n.session.kind === "import" ? t("memory.list.imported") : n.session.resolved ? (n.session.kind || t("memory.agent")) : t("memory.list.kindUnresolved", { kind: n.session.kind || t("memory.agent") })}</>} · {relTime(n.updated)}</span>
          </span>
        </button>
      ))}
      {visible.length === 0 && <p className={styles.empty}>{emptyText}</p>}
    </section>
  );

  const traysView = view && (
    <section className={styles.trays} aria-label={t("memory.trays.label")}>
      <div className={styles.tray}>
        <h2 className={styles.eyebrow}>{t("memory.trays.pending", { n: String(view.pending.length) })}</h2>
        {view.pending.map((p, i) => <div key={`p${i}`} className={styles.trayItem}><Writer session={p.session} /><code>{p.filename}</code><span className={styles.meta}>{noteSize(t, p.size)}{view.enabled ? "" : t("memory.trays.memoryOff")}</span></div>)}
        {view.pending.length === 0 && <p className={styles.small}>{t("memory.trays.nothingWaiting")}</p>}
      </div>
      <div className={styles.tray}>
        <h2 className={styles.eyebrow}>{t("memory.trays.refused", { n: String(view.refused.length) })}</h2>
        {view.refused.map((r, i) => <div key={`r${i}`} className={styles.trayItem}><Writer session={r.session} /><code>{r.filename}</code><span className={styles.danger}>{r.reason}</span></div>)}
        {view.refused.length === 0 && <p className={styles.small}>{t("memory.trays.nothingRefused")}</p>}
      </div>
      <div className={styles.tray}>
        <h2 className={styles.eyebrow}>{t("memory.trays.quarantine", { n: String(view.quarantine.length) })}</h2>
        <p className={styles.small}>{t("memory.trays.quarantineLead")}</p>
        {view.quarantine.map(q => (
          <div key={q.id} className={styles.quarantined} aria-label={t("memory.trays.quarantinedLabel", { file: q.filename })}>
            <div className={styles.trayItem}><Writer session={q.session} /><code>{q.filename}</code><span className={styles.warn}>{q.reason}</span></div>
            {release?.id === q.id ? (
              <form onSubmit={e => { e.preventDefault(); void takeIn(); }}>
                <label className={styles.field}><span>{t("memory.trays.rewriteLabel")}</span><textarea rows={6} value={release.text} placeholder={t("memory.trays.rewritePlaceholder")} onChange={e => setRelease({ id: q.id, text: e.target.value })} /></label>
                <div className={styles.actions}><button type="submit" className={buttons.primary} disabled={busy || !release.text.trim()}>{t("memory.trays.takeIn")}</button><button type="button" className={buttons.ghost} onClick={() => setRelease(null)}>{t("memory.cancel")}</button></div>
              </form>
            ) : (
              <>
                <pre className={styles.masked}>{q.masked}</pre>
                <div className={styles.actions}>
                  <button type="button" className={buttons.ghost} disabled={busy} onClick={() => setRelease({ id: q.id, text: "" })}>{t("memory.trays.rewrite")}</button>
                  <button type="button" className={`${buttons.ghost} ${styles.dangerButton}`} disabled={busy} onClick={e => pid && setConfirm({ kind: "drop", pid, id: q.id, filename: q.filename, returnTo: e.currentTarget })}>{t("memory.action.delete")}</button>
                </div>
              </>
            )}
          </div>
        ))}
      </div>
    </section>
  );

  const inspector = current && (
    <aside className={styles.inspector} aria-label={t("memory.noteLabel", { name: current.name })}>
      {mobile && <button type="button" className={buttons.ghost} onClick={() => { setSelected(null); setDraft(null); }}><ArrowLeft size={14} aria-hidden="true" /> {t("memory.inspector.back")}</button>}
      {draft ? (
        <form aria-label={t("memory.inspector.editLabel")} onSubmit={e => { e.preventDefault(); void save(); }}>
          <label className={styles.field}><span>{t("memory.inspector.name")}</span><input disabled={saving === draft} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
          <label className={styles.field}><span>{t("memory.inspector.type")}</span><select disabled={saving === draft} value={draft.type} onChange={e => setDraft({ ...draft, type: e.target.value as NoteType })}>{(hq ? HQ_TYPE_ORDER : TYPE_ORDER).map(ty => <option key={ty} value={ty}>{typeLabel(ty)}</option>)}</select></label>
          <label className={styles.field}><span>{t("memory.inspector.description")}</span><input disabled={saving === draft} value={draft.description} onChange={e => setDraft({ ...draft, description: e.target.value })} /></label>
          <label className={styles.field}><span>{t("memory.inspector.body")}</span><textarea disabled={saving === draft} rows={8} value={draft.body} onChange={e => setDraft({ ...draft, body: e.target.value })} /></label>
          <div className={styles.actions}><button type="submit" className={buttons.primary} disabled={busy}>{busy ? t("memory.saving") : t("memory.inspector.save")}</button><button type="button" className={buttons.ghost} disabled={busy} onClick={() => setDraft(null)}>{t("memory.cancel")}</button></div>
        </form>
      ) : (
        <>
          <div className={styles.inspectorHead}><span className={styles.tag} data-type={current.type}>{typeLabel(current.type).toUpperCase()}</span><code className={styles.meta}>{`notes/${current.slug}.md`}</code></div>
          <h2 className={styles.noteTitle}>{current.name}</h2>
          <dl className={styles.kv}>
            <dt>{current.source ? t("memory.inspector.addedFrom") : t("memory.inspector.writtenBy")}</dt><dd>{current.source ? t("memory.graph.hqSource", { source: viaWord(current.source.kind) }) : hq ? t("memory.inspector.operatorUnavailable") : <Writer session={current.session} />}</dd>
            <dt>{t("memory.inspector.when")}</dt><dd>{new Date(current.updated * 1000).toLocaleString()}</dd>
            <dt>{t("memory.inspector.size")}</dt><dd>{t("memory.inspector.sizeOf", { size: noteSize(t, current.size), max: noteSize(t, view?.limits.note_bytes ?? 4096) })}</dd>
          </dl>
          <pre className={styles.body}>{current.body}</pre>
          {current.source && <>
            <h3 className={styles.eyebrow}>{t("memory.inspector.quote")}</h3>
            <blockquote className={styles.body}>{current.source.quote}</blockquote>
            {ASK_CID_RE.test(current.source.source.split("/")[0]) ? <Link className={styles.notebookLink} to={hqConversationPath(current.source.source.split("/")[0])}>{t("memory.inspector.openHq")}</Link> : <p className={styles.small}>{current.source.source}</p>}
          </>}
          <h3 className={styles.eyebrow}>{t("memory.inspector.linksTo")}</h3>
          {current.links.length ? current.links.map(s => <button key={s} type="button" className={styles.linkButton} onClick={() => setSelected(s)}>→ {notes.find(n => n.slug === s)?.name ?? s}</button>) : <p className={styles.small}>{t("memory.inspector.none")}</p>}
          <h3 className={styles.eyebrow}>{t("memory.inspector.linkedFrom")}</h3>
          {linkedFrom(notes, current.slug).map(n => <button key={n.slug} type="button" className={styles.linkButton} onClick={() => setSelected(n.slug)}>← {n.name}</button>)}
          {linkedFrom(notes, current.slug).length === 0 && <p className={styles.small}>{t("memory.inspector.none")}</p>}
          <div className={styles.actions}>
            <button type="button" className={buttons.ghost} onClick={() => setDraft({ slug: current.slug, name: current.name, description: current.description, type: current.type, body: current.body, revision: current.revision })}>{t("memory.inspector.edit")}</button>
            <button type="button" className={`${buttons.ghost} ${styles.dangerButton}`} disabled={busy} onClick={e => pid && setConfirm({ kind: "delete", pid, note: current, returnTo: e.currentTarget })}>{t("memory.action.delete")}</button>
          </div>
        </>
      )}
    </aside>
  );

  const offState = view && !view.enabled && notes.length === 0 && (view.specialist ? (
    // A specialist's notebook has no switch of its own (#1693): it follows its project's.
    <section className={styles.off} aria-label={t("memory.offState.notebookLabel")}>
      <h2>{t("memory.offState.notebookTitle")}</h2>
      <p className={styles.muted}>{t("memory.offState.notebookBody", { project: view.project.name })}</p>
      <div className={styles.actions}><Link className={buttons.primary} to={{ search: `?project=${encodeURIComponent(view.project.id)}` }}>{t("memory.offState.goTo", { project: view.project.name })}</Link></div>
    </section>
  ) : (
    <section className={styles.off} aria-label={t("memory.offState.label")}>
      <h2>{t("memory.offState.title")}</h2>
      <p className={styles.muted}>{rich(t("memory.offState.body", protect({ product: brand.name })), [(x) => <code>{x}</code>, (x) => <code>{x}</code>])}</p>
      <div className={styles.actions}><button type="button" className={buttons.primary} disabled={busy} onClick={toggle}>{t("memory.offState.turnOn")}</button></div>
      <p className={styles.small}>{t("memory.offState.small", { product: brand.name })}</p>
    </section>
  ));

  return (
    <div className={styles.page}>
      <header className={styles.head}>
        <div><div className={`nj-kicker ${styles.eyebrow}`}><span className="nj-notch" aria-hidden="true" />{rich(t("memory.page.kicker"), [(x) => <b>{x}</b>])}</div><h1>{t("memory.page.title")}</h1></div>
      </header>
      {statusText && <p className={styles.status} role="status">{said(t, statusText)}</p>}
      {view && view.withheld.notes > 0 && (
        <p className={styles.status} role="note">
          {t("memory.page.withheld", { count: view.withheld.notes, n: String(view.withheld.notes), reason: view.withheld.reason })}
        </p>
      )}
      {!confirm && errorView}
      {/* The first read is Acquiring, in words (#1574). */}
      {projects === null && !error && <Loader kind="acquire" label={t("memory.page.loading")} className={styles.reading} testId="memory-acquiring" />}
      {projects?.length === 0 && <p className={styles.empty}>{t("memory.page.noProjects")}</p>}
      {projects && projects.length > 0 && (
        <div className={styles.layout} data-mobile={mobile}>
          <nav className={styles.rail} aria-label={t("memory.rail.notebooks")}>
            {mobile ? (
              <label className={styles.field}><span>{t("memory.rail.notebook")}</span>
                <select value={pid ?? ""} disabled={busy} onChange={e => setParams({ project: e.target.value })}>
                  {projects.map(p => <option key={p.id} value={p.id}>{p.name}{p.enabled ? ` · ${p.notes}` : t("memory.rail.optionOff")}</option>)}
                </select>
              </label>
            ) : <>
              <h2 className={styles.eyebrow}>{t("memory.rail.notebooks")}</h2>
              {projects.map(p => (
              <button key={p.id} type="button" className={styles.project} aria-pressed={p.id === (pid?.split("~")[0] ?? pid)} disabled={busy} onClick={() => setParams({ project: p.id })}>
                <span className={styles.swatch} style={{ background: p.color || "var(--engine-slate)" }} aria-hidden="true" />
                <span className={styles.projectName}>{p.name}</span>
                <span className={styles.count}>{p.enabled ? p.notes : "—"}</span>
                <span className={styles.onoff} data-on={p.enabled}>{p.enabled ? t("memory.on") : t("memory.off")}</span>
              </button>
              ))}
            </>}
          </nav>
          <main className={styles.main}>
            {!view && !error && <Loader kind="skeleton" rows={4} label={t("memory.page.loadingNotes")} className={styles.reading} />}
            {projectBar}
            {notebookBar}
            {view && (offState ? (
              <>
                {offState}
                {/* The desktop side column carries Agent access; on a phone the off state must, too —
                    it says what turning memory off does and doesn't do. */}
                {mobile && notebooksCard}
                {mobile && importCard}
                {mobile && access}
                {/* Turning memory off keeps what was held: it must stay inspectable and droppable. */}
                {trays > 0 && traysView}
              </>
            ) : (
              <>
                {mobile && !current && (
                  <div className={styles.tabs} role="tablist" aria-label={t("memory.tabs.label")}>
                    {(["list", "graph", "trays"] as const).map(m => (
                      <button key={m} type="button" role="tab" aria-selected={shown === m} onClick={() => setMode(m)}>
                        {m === "list" ? t("memory.tabs.list", { n: String(notes.length) }) : m === "trays" ? t("memory.tabs.trays", { n: String(trays) }) : t("memory.bar.graph")}
                      </button>
                    ))}
                  </div>
                )}
                {(!mobile || (!current && shown === "list")) && rulesSection}
                {mobile && current ? inspector : (
                  <>
                    {shown === "graph" && visible.length === 0 && <div className={styles.graphEmpty}><p>{emptyText}</p></div>}
                    {shown === "graph" && visible.length > 0 && (
                      <div className={styles.graph}>
                        <Suspense fallback={<p className={styles.empty}>{t("memory.page.loadingGraph")}</p>}>
                          <MemoryGraph notes={visible} selected={selected} onSelect={s => { setSelected(s); setDraft(null); }} />
                        </Suspense>
                      </div>
                    )}
                    {shown === "list" && list}
                    {(shown === "trays" || !mobile) && traysView}
                    {mobile && shown === "trays" && notebooksCard}
                    {mobile && shown === "trays" && importCard}
                    {mobile && shown === "trays" && access}
                  </>
                )}
              </>
            ))}
          </main>
          {!mobile && view && (
            <div className={styles.side}>
              {!offState && (inspector ?? <p className={styles.placeholder}>{t("memory.page.placeholder")}</p>)}
              {notebooksCard}
              {importCard}
              {access}
            </div>
          )}
        </div>
      )}
      {confirm && (
        <ConfirmDialog
          tag={confirm.kind === "clear" ? t("memory.confirm.clearTag") : confirm.kind === "delete" ? (confirm.note.type === "rule" ? t("memory.confirm.forgetTag") : t("memory.confirm.deleteTag")) : t("memory.confirm.dropTag")}
          title={confirm.kind === "clear" ? t("memory.confirm.clearTitle", { name: clearName }) : confirm.kind === "delete" ? (confirm.note.type === "rule" ? t("memory.confirm.forgetTitle", { name: confirm.note.name }) : t("memory.confirm.deleteTitle", { name: confirm.note.name })) : t("memory.confirm.dropTitle", { file: confirm.filename })}
          confirmLabel={confirm.kind === "clear" ? t("memory.confirm.clear") : confirm.kind === "delete" && confirm.note.type === "rule" ? t("memory.confirm.forget") : t("memory.action.delete")}
          danger
          busy={busy}
          returnFocusTo={confirm.returnTo}
          confirmDisabled={confirm.kind === "clear" && typed.trim() !== clearName}
          onCancel={() => { setConfirm(null); setTyped(""); setError(null); }}
          onConfirm={doConfirm}
        >
          {confirm.kind === "clear" && view && <>
            <p>{rich(t("memory.confirm.clearBody", protect({ notes: String(view.notes.length), pending: String(view.pending.length), quarantined: String(view.quarantine.length) })), [(x) => <a href={api.memoryExportUrl(confirm.pid)} download>{x}</a>])}</p>
            <label className={styles.field}><span>{rich(t("memory.confirm.typeName", protect({ name: clearName })), [(x) => <b>{x}</b>])}</span><input value={typed} onChange={e => setTyped(e.target.value)} autoComplete="off" /></label>
          </>}
          {confirm.kind === "delete" && confirm.note.type === "rule" && <p>{t("memory.confirm.forgetBody")}</p>}
          {confirm.kind === "delete" && confirm.note.type !== "rule" && <p>{t("memory.confirm.deleteBody")}</p>}
          {confirm.kind === "drop" && <p>{t("memory.confirm.dropBody")}</p>}
          {errorView}
        </ConfirmDialog>
      )}
    </div>
  );
}
