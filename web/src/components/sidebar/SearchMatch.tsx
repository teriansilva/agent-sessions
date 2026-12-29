import { useT } from "../../lib/i18n/useT";
import type { SessionMatch, SessionSearch } from "../../types/api";
import styles from "./SessionList.module.css";

/** Where a snippet is from, as a short muted label before it. */
const FIELD_LABEL: Record<string, (t: ReturnType<typeof useT>) => string> = {
  summary: (t) => t("sidebar.match.field.summary"),
  recap: (t) => t("sidebar.match.field.recap"),
  tag: (t) => t("sidebar.match.field.tag"),
  project: (t) => t("sidebar.match.field.project"),
  report: (t) => t("sidebar.match.field.report"),
  handoff: (t) => t("sidebar.match.field.handoff"),
  first: (t) => t("sidebar.match.field.first"),
  you: (t) => t("sidebar.match.field.you"),
  agent: (t) => t("sidebar.match.field.agent"),
  subagent: (t) => t("sidebar.match.field.subagent"),
};

/** The snippet line under a matched row: its field, the text with every matched word marked,
 *  the subagent it came from, and how many words sit elsewhere. Text only — never HTML. */
export function MatchSnippet({ m }: { m: SessionMatch }) {
  const t = useT();
  if (m.tier === "title") return null;
  const label = Object.prototype.hasOwnProperty.call(FIELD_LABEL, m.field) ? FIELD_LABEL[m.field](t) : m.field;
  if (m.withheld) {
    return (
      <div className={styles.matchSnippet} data-testid="row-match">
        <span className={styles.matchField}>{label}</span>
        <i className={styles.matchWithheld}>{t("sidebar.match.withheld")}</i>
      </div>
    );
  }
  if (!m.snippet) return null;
  const parts: { text: string; mark: boolean }[] = [];
  let at = 0;
  for (const [a, b] of m.marks ?? []) {
    if (a < at || b <= a) continue;
    if (a > at) parts.push({ text: m.snippet.slice(at, a), mark: false });
    parts.push({ text: m.snippet.slice(a, b), mark: true });
    at = b;
  }
  if (at < m.snippet.length) parts.push({ text: m.snippet.slice(at), mark: false });
  return (
    <div className={styles.matchSnippet} data-testid="row-match">
      <span className={styles.matchField}>{label}</span>
      {m.child ? <span className={styles.matchChild}>{m.child}: </span> : null}
      {parts.map((p, i) =>
        p.mark ? (
          <mark key={i} className={styles.matchMark}>
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
      {m.more ? (
        <span className={styles.matchMore}>
          {" "}
          {t("sidebar.match.more", { count: m.more, more: String(m.more) })}
        </span>
      ) : null}
    </div>
  );
}

/** One line above the results when the search could not look everywhere (#2373). */
export function SearchNote({ search }: { search: SessionSearch | null | undefined }) {
  const t = useT();
  if (!search) return null;
  let text = "";
  if (search.degraded === "common") {
    text = t("sidebar.searchNote.common");
  } else if (search.mode === "titles" && search.indexing) {
    text = t("sidebar.searchNote.indexingTitles", {
      indexed: search.indexing.indexed.toLocaleString(),
      total: search.indexing.total.toLocaleString(),
    });
  } else if (search.mode === "titles") {
    text = t("sidebar.searchNote.titlesOnly");
  } else if (search.indexing) {
    text = t("sidebar.searchNote.indexing", {
      indexed: search.indexing.indexed.toLocaleString(),
      total: search.indexing.total.toLocaleString(),
    });
  }
  if (search.incomplete) {
    const n = search.incomplete;
    text = [text, t("sidebar.searchNote.incomplete", { count: n, n: n.toLocaleString() })]
      .filter(Boolean)
      .join(" ");
  }
  if (search.short) {
    text = [text, t("sidebar.searchNote.short")].filter(Boolean).join(" ");
  }
  if (!text) return null;
  return (
    <div className={styles.searchNote} role="status" data-testid="search-note">
      {text}
    </div>
  );
}
