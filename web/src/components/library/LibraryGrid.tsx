/** The Library grid (#2144): its cards, then the dashed tiles that close it, plus the toolbar both
 *  tabs share (search, facet chips, a count). Import lives here as a tile, not in the page header:
 *  it opens the same file import the header's Import… did. */
import { Children, useEffect, useRef, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Plus, Search, Upload } from "lucide-react";
import { useT } from "../../lib/i18n/useT";
import { useGrowing } from "../../lib/useGrowing";
import { Chip } from "../hud/Controls";
import styles from "./library.module.css";

/** However many cards there are, it draws a first screenful and the rest while scrolling (#3008). */
export function LibraryGrid({
  children,
  list,
  newTile,
  onImport,
  importHint,
  testId,
}: {
  children?: ReactNode;
  /** Names what is shown (the search and the filter): another list starts from the top. */
  list: string;
  /** The dashed `+ New …` tile (Playbooks, Specialists). */
  newTile?: { to: string; title: string; hint?: string };
  /** The dashed Import from file tile (every local tab). */
  onImport?: () => void;
  importHint?: string;
  testId?: string;
}) {
  const t = useT();
  const cards = Children.toArray(children);
  const { n, markAt, nearEnd } = useGrowing(cards.length, list);
  const grid = useRef<HTMLDivElement>(null);
  // After every draw, watch the cards that are really there: a list of the same length but with
  // other cards replaces the watched ones without changing any number.
  const watched = useRef<{ mark: Element | null; last: Element | null; nearEnd: unknown } | null>(null);
  useEffect(() => {
    const mark = grid.current?.children[markAt] ?? null;
    const last = grid.current?.lastElementChild ?? null;
    const was = watched.current;
    if (was && was.mark === mark && was.last === last && was.nearEnd === nearEnd) return;
    watched.current = { mark, last, nearEnd };
    nearEnd(mark);
  });
  useEffect(() => () => void (watched.current = null), []);
  return (
    <div ref={grid} className={styles.grid} data-testid={testId}>
      {cards.slice(0, n)}
      {newTile && (
        <Link to={newTile.to} className={styles.tile} data-testid="library-new-tile">
          <Plus size={22} aria-hidden />
          <span className={styles.tileTitle}>{newTile.title}</span>
          {newTile.hint && <span className={styles.tileHint}>{newTile.hint}</span>}
        </Link>
      )}
      {onImport && (
        <button
          type="button"
          className={styles.tile}
          onClick={onImport}
          data-testid="library-import-tile"
        >
          <Upload size={22} aria-hidden />
          <span className={styles.tileTitle}>{t("specialists.library.importTile")}</span>
          <span className={styles.tileHint}>{importHint ?? t("specialists.library.importHint")}</span>
        </button>
      )}
    </div>
  );
}

export interface Facet<T extends string> {
  value: T;
  label: string;
  n: number;
}

/** One toolbar on both tabs: the search, the facet chips this list can actually filter on, and the
 *  count of what is shown. */
export function LibraryToolbar<T extends string>({
  label,
  placeholder,
  search,
  onSearch,
  facets,
  facet,
  onFacet,
  count,
  children,
}: {
  label: string;
  placeholder: string;
  search: string;
  onSearch: (value: string) => void;
  facets?: Facet<T>[];
  facet?: T;
  onFacet?: (value: T) => void;
  count?: string;
  /** Extra controls kept on the row (Refresh). */
  children?: ReactNode;
}) {
  const t = useT();
  return (
    <div className={styles.toolbar}>
      <span className={styles.search}>
        <Search size={16} aria-hidden />
        <input
          className="nj-field"
          type="search"
          aria-label={label}
          value={search}
          placeholder={placeholder}
          onChange={(e) => onSearch(e.target.value)}
        />
      </span>
      {facets && onFacet && (
        <div className={styles.chips} role="group" aria-label={t("specialists.library.show")}>
          {facets.map((f) => (
            <Chip key={f.value} on={facet === f.value} count={f.n} onClick={() => onFacet(f.value)}>
              {f.label}
            </Chip>
          ))}
        </div>
      )}
      {children}
      {count && (
        <span className={styles.count} role="status">
          {count}
        </span>
      )}
    </div>
  );
}

/** The page head every Library gallery tab shares: the breadcrumb, the title and ONE primary
 *  (#2144: Import… and Export… left the header). */
export function LibraryHead({
  section,
  title,
  count,
  primary,
  root,
}: {
  /** The breadcrumb's last word: `LIBRARY // <section>`. */
  section: string;
  /** The breadcrumb's first words, for a page outside Library (#2626: Actions sits under
   *  `Workflows // Automations`). */
  root?: string;
  title: string;
  count?: number;
  primary?: ReactNode;
}) {
  const t = useT();
  return (
    <>
      <div className={`nj-kicker ${styles.kicker}`}>
        <span className="nj-notch" aria-hidden="true" />
        {root ?? t("specialists.library.root")} // <b>{section}</b>
        {count !== undefined ? ` // ${count}` : ""}
      </div>
      <div className={styles.head}>
        <h1 className={styles.h1}>{title}</h1>
        {primary}
      </div>
    </>
  );
}
