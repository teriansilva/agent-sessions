/** The notes of a memory item in a share bundle (#1714 P4, boards in the issue, comment 123445):
 *  each note as the preview judged it, and each note's outcome after the import. A note held back
 *  or refused shows no text of its own (the server never sent it): only its reason. */
import { useState } from "react";
import { t as tr } from "../../lib/i18n/runtime";
import { useT } from "../../lib/i18n/useT";
import type { ShareNoteOutcome, ShareNotesResult, ShareNotesView } from "../../types/share";
import buttons from "../ui/actionButton.module.css";
import styles from "./share.module.css";

/** How many notes show before "Show all": a project may send a thousand. */
const FIRST = 5;

/** A note type's short tag, by the type the server sent; read at use, in the language shown. */
const TAG: Record<string, () => string> = {
  decision: () => tr("shareBundle.notes.tag.decision"),
  finding: () => tr("shareBundle.notes.tag.finding"),
  pitfall: () => tr("shareBundle.notes.tag.pitfall"),
  reference: () => tr("shareBundle.notes.tag.reference"),
};

const VERDICT = {
  new: { get word() { return tr("shareBundle.notes.verdict.new"); }, tone: styles.ok },
  held: { get word() { return tr("shareBundle.notes.verdict.held"); }, tone: styles.warn },
  refused: { get word() { return tr("shareBundle.notes.verdict.refused"); }, tone: styles.down },
} as const;

export function ShareNotes({ view, label }: { view: ShareNotesView; label?: string }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const shown = all ? view.notes : view.notes.slice(0, FIRST);
  return (
    <div className={styles.notes} data-testid="share-notes">
      <ul aria-label={label ?? t("shareBundle.notes.label")}>
        {shown.map((n) => {
          const v = VERDICT[n.verdict] ?? VERDICT.refused;
          return (
            <li key={n.file} className={styles.note} data-verdict={n.verdict}>
              <span className={styles.tag}>{n.type ? TAG[n.type]?.() ?? n.type : "—"}</span>
              <span className={styles.noteText}>
                {n.verdict === "new" ? (
                  <>
                    <b>{n.name}</b>
                    {n.description && n.description !== n.name ? ` — ${n.description}` : ""}
                  </>
                ) : n.verdict === "held" ? (
                  <span className={styles.why}>{t("shareBundle.notes.nameWithheld")}</span>
                ) : (
                  <span className={styles.why}>{n.file}</span>
                )}
                {n.verdict !== "new" && (
                  <span className={`${styles.why} ${v.tone}`}>
                    {n.verdict === "held"
                      ? t("shareBundle.notes.heldWhy", { reason: cap(n.reason ?? t("shareBundle.notes.heldBack")) })
                      : t("shareBundle.notes.refusedWhy", { reason: cap(n.reason ?? t("shareBundle.notes.refused")) })}
                  </span>
                )}
              </span>
              <span className={`${styles.stamp} ${v.tone}`}>{v.word}</span>
            </li>
          );
        })}
      </ul>
      {view.notes.length > FIRST && (
        <button type="button" className={buttons.ghost} aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? t("shareBundle.notes.showFewer") : t("shareBundle.notes.showAll", { n: String(view.notes.length) })}
        </button>
      )}
    </div>
  );
}

const OUTCOME: Record<ShareNoteOutcome["outcome"], { word: string; tone: string }> = {
  created: { get word() { return tr("shareBundle.notes.outcome.created"); }, tone: styles.ok },
  already: { get word() { return tr("shareBundle.notes.outcome.already"); }, tone: "" },
  held: { get word() { return tr("shareBundle.notes.verdict.held"); }, tone: styles.warn },
  refused: { get word() { return tr("shareBundle.notes.verdict.refused"); }, tone: styles.down },
  failed: { get word() { return tr("shareBundle.notes.outcome.failed"); }, tone: styles.down },
  retry: { get word() { return tr("shareBundle.notes.outcome.failed"); }, tone: styles.down },
  pending: { get word() { return tr("shareBundle.notes.outcome.pending"); }, tone: "" },
};

/** The counts in words, and each note that wasn't simply imported, with why. */
export function ShareNotesOutcome({ tally, view }: { tally: ShareNotesResult; view?: ShareNotesView }) {
  const t = useT();
  const c = tally.counts;
  const name = new Map((view?.notes ?? []).map((n) => [n.file, n.name]));
  const words = [
    t("shareBundle.notes.counts.imported", { n: String(c.created) }),
    c.already ? t("shareBundle.notes.counts.already", { n: String(c.already) }) : "",
    c.held ? t("shareBundle.notes.counts.held", { n: String(c.held) }) : "",
    c.refused ? t("shareBundle.notes.counts.refused", { n: String(c.refused) }) : "",
    c.failed + c.retry ? t("shareBundle.notes.counts.failed", { n: String(c.failed + c.retry) }) : "",
    c.pending ? t("shareBundle.notes.counts.pending", { n: String(c.pending) }) : "",
  ].filter(Boolean);
  const notable = tally.notes.filter((n) => n.outcome !== "created").slice(0, 20);
  return (
    <>
      <span data-testid="share-notes-counts">{words.join(" · ")}</span>
      {notable.length > 0 && (
        <ul className={styles.noteOutcomes} aria-label={t("shareBundle.notes.notSimply")}>
          {notable.map((n) => {
            const o = OUTCOME[n.outcome];
            return (
              <li key={n.file} data-outcome={n.outcome}>
                <span className={`${styles.stamp} ${o.tone}`}>{o.word}</span>{" "}
                {n.outcome === "held" ? t("shareBundle.notes.nameWithheld") : name.get(n.file) ?? n.file}
                {n.outcome === "already" && n.slug ? ` ${t("shareBundle.notes.yours", { slug: n.slug })}` : ""}
                {n.reason && n.outcome !== "already" ? ` — ${n.reason}` : ""}
                {n.outcome === "retry" ? ` ${t("shareBundle.notes.retryAlone")}` : ""}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

const cap = (t: string) => `${t.slice(0, 1).toUpperCase()}${t.slice(1)}`.replace(/\.$/, "");
