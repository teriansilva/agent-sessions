import { useEffect, useRef, useState } from "react";
import { useBrand } from "../../app/brand";
import { api } from "../../lib/api";
import { relTime } from "../../lib/format";
import { Loader } from "../hud/Loader";
import { ConfirmDialog } from "../templates/ConfirmDialog";
import type { ImportPreview, ImportResult, ImportSource } from "../../types/memory";
import { protect, rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import { heldFor, labelsOf, MAX_SOURCES, message, notes, places, resultLine } from "./importResult";
import buttons from "../ui/actionButton.module.css";
import styles from "./importCard.module.css";

function sourceMeta(t: (id: string, values?: Record<string, unknown>) => string, s: ImportSource): string {
  const bits = [notes(s.files)];
  if (s.over_agent_size) bits.push(t("memory.import.overAgentSize", { n: String(s.over_agent_size) }));
  if (s.over_cap) bits.push(t("memory.import.overCap", { n: String(s.over_cap) }));
  if (s.beyond_max_files) bits.push(t("memory.import.beyondMax", { n: String(s.beyond_max_files) }));
  return bits.join(" · ");
}

interface Props {
  pid: string;
  projectName: string;
  /** The page is mid-action: importing waits. */
  disabled?: boolean;
  /** The import landed: refresh what the page shows for THIS project. */
  onImported: (pid: string) => Promise<void>;
}

/** Existing memory (#1471): what agents already keep for this project's folders, imported on the
 *  operator's say-so. Read only — the agent's own files are never changed. Mount it with
 *  `key={pid}`: everything here belongs to one project. */
export function ImportCard({ pid, projectName, disabled = false, onImported }: Props) {
  const t = useT();
  const brand = useBrand();
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [open, setOpen] = useState<HTMLElement | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // The import this card ran, shown with what is held back NOW (the preview reloads after it).
  const [ran, setRan] = useState<ImportResult | null>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  // Every answer is applied only while the card still shows the project it was asked for, so a
  // late one never lands under another project — even if this instance is reused across projects.
  const shown = useRef(pid);
  useEffect(() => { shown.current = pid; }, [pid]);
  const mine = (asked: string) => live.current && shown.current === asked;
  const [shownPid, setShownPid] = useState(pid);
  if (pid !== shownPid) {
    setShownPid(pid);
    setPreview(null); setLoadError(null); setOpen(null); setRan(null); setError(null);
  }

  // The preview for THIS project; `reloads` asks again after an import. A superseded answer (the
  // project changed, or a newer read began) is dropped.
  const [reloads, setReloads] = useState(0);
  useEffect(() => {
    let stale = false;
    api.memoryImportPreview(pid)
      .then(next => { if (!stale && live.current) { setPreview(next); setLoadError(null); } })
      .catch(e => { if (!stale && live.current) setLoadError(e); });
    return () => { stale = true; };
  }, [pid, reloads]);

  const ok = preview?.sources.filter(s => s.state === "ok") ?? [];
  const unreadable = preview?.sources.filter(s => s.state !== "ok") ?? [];
  const found = ok.reduce((a, s) => a + s.files, 0);
  const selected = ok.filter(s => chosen.has(s.id));
  const count = selected.reduce((a, s) => a + s.files, 0);

  const openDialog = (from: HTMLElement) => {
    // A fresh choice each time: "this folder" is chosen, a subfolder's store is the operator's call.
    setChosen(new Set(ok.filter(s => s.relation === "this folder").slice(0, MAX_SOURCES).map(s => s.id)));
    setError(null);
    setOpen(from);
  };
  const toggle = (id: string) => setChosen(c => {
    const next = new Set(c);
    if (next.has(id)) next.delete(id);
    else if (next.size < MAX_SOURCES) next.add(id);
    return next;
  });
  const run = async () => {
    const asked = pid;
    setImporting(true); setError(null);
    try {
      const result = await api.importMemory(asked, selected.map(s => s.id));
      // The project it was about is refreshed whatever is shown now; the card only speaks for it.
      const refreshed = onImported(asked);
      if (mine(asked)) {
        setOpen(null);
        setRan(result);
        setReloads(n => n + 1);
      }
      await refreshed;
    } catch (e) {
      if (mine(asked)) setError(e);
    } finally {
      if (live.current) setImporting(false);
    }
  };

  const held = preview?.held ?? [];
  const last = preview?.last ?? null;
  return (
    <section className={styles.card} aria-label={t("memory.import.title")}>
      <h2 className={styles.eyebrow}>{t("memory.import.title")}</h2>
      {/* The first read is Acquiring, in words (#1574). */}
      {preview === null && !loadError && <Loader kind="acquire" label={t("memory.import.looking")} className={styles.reading} />}
      {loadError !== null && <p className={styles.warn} role="alert">{t("memory.import.lookFailed", { error: message(loadError) })}</p>}
      {preview && (
        <>
          <p className={styles.muted}>
            {found > 0
              ? rich(t("memory.import.keeps", protect({ agent: labelsOf(ok), notes: notes(found), places: places(ok.length) })), [
                  (x) => <b>{x}</b>,
                ])
              : t("memory.import.noneFound")}
            {unreadable.length > 0 &&
              ` ${t("memory.import.unreadable", { count: unreadable.length, n: String(unreadable.length) })}`}
          </p>
          {/* An import in progress: the acquire bar under the card's lines (#1574). Decorative — the
              dialog's busy state already says so, and a second status region would read twice. */}
          {importing && <div className={`nj-acquire ${styles.reading}`} aria-hidden="true" data-testid="memory-import-progress" />}
          {ran
            ? <p className={styles.result} role="status">{resultLine(ran, heldFor(ran, held))}</p>
            : last && <p className={styles.small}>{t("memory.import.last", { when: relTime(last.at), line: resultLine(last, heldFor(last, held)) })}</p>}
          {(ok.length > 0 || unreadable.length > 0) && (
            <button type="button" className={buttons.ghost} disabled={disabled || importing} onClick={e => openDialog(e.currentTarget)}>
              {last ? t("memory.import.again") : t("memory.import.open")}
            </button>
          )}
          {held.length > 0 && (
            <details className={styles.held}>
              <summary>{t("memory.import.heldSummary", { n: String(held.length) })}</summary>
              <p className={styles.small}>{t("memory.import.heldHelp", { agent: labelsOf(ok) })}</p>
              <ul>
                {held.map(h => (
                  <li key={`${h.source}/${h.file}`}>
                    <code>{h.file}</code>
                    <span className={h.refused ? styles.danger : styles.warn}>{h.refused ? t("memory.import.refusedPrefix") : ""}{h.reason}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          <p className={styles.small}>{t("memory.import.readOnly", { product: brand.name })}</p>
        </>
      )}
      {open && preview && (
        <ConfirmDialog
          tag="IMPORT"
          title={t("memory.import.dialogTitle", { project: projectName })}
          confirmLabel={count ? t("memory.import.importNotes", { notes: notes(count) }) : t("memory.import.import")}
          confirmDisabled={selected.length === 0 || selected.length > MAX_SOURCES}
          busy={importing}
          returnFocusTo={open}
          onCancel={() => { setOpen(null); setError(null); }}
          onConfirm={run}
        >
          <p>{t("memory.import.dialogLead")}</p>
          <fieldset className={styles.sources}>
            <legend className="sr-only">{t("memory.import.where")}</legend>
            {preview.sources.map(s => (
              <label key={s.id} className={styles.source} data-state={s.state}>
                <input
                  type="checkbox"
                  checked={chosen.has(s.id)}
                  disabled={s.state !== "ok" || importing || (!chosen.has(s.id) && chosen.size >= MAX_SOURCES)}
                  onChange={() => toggle(s.id)}
                />
                <span className={styles.sourceText}>
                  <span className={styles.sourceName}>{s.label} · {s.relation || t("memory.import.cantImport")}</span>
                  <code className={styles.path}>{s.path}</code>
                  {s.state === "ok" ? <span className={styles.small}>{sourceMeta(t, s)}</span> : <span className={styles.warn}>{s.reason}</span>}
                </span>
              </label>
            ))}
          </fieldset>
          {ok.length > MAX_SOURCES && (
            <p className={styles.small} role="note">{t("memory.import.atMost", { n: String(MAX_SOURCES) })}</p>
          )}
          <p className={styles.small}>{t("memory.import.check")}</p>
          {error !== null && <div className={styles.error} role="alert">{message(error)}</div>}
        </ConfirmDialog>
      )}
    </section>
  );
}
