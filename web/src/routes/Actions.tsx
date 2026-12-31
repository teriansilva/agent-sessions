/** Library → Actions (#2248 P1): the gallery of the steps an automation can take. Read-only: one card
 *  per action with its category, effect class (pips, never a status colour), what it needs and how
 *  many automations use it. Search and category chips filter it; nothing here runs anything.
 *
 *  P1 lists today's five actions. A category with no action yet is not a chip: the page says more
 *  come in later releases instead of offering chips that filter to nothing. */
import { useState } from "react";
import { Link } from "react-router-dom";

import { ActionCard, EffectTag } from "../components/actions/ActionBits";
import { useActions } from "../components/actions/useActions";
import { LibraryGrid, LibraryHead, LibraryToolbar, type Facet } from "../components/library/LibraryGrid";
import lib from "../components/library/library.module.css";
import pb from "../components/playbooks/playbooks.module.css";
import buttons from "../components/ui/actionButton.module.css";
import styles from "../components/actions/actions.module.css";
import { categoryChips, comingCategories, visibleActions, type CategoryFilter } from "../lib/actions";
import { protect, rich } from "../lib/i18n/rich";
import { said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { AUTOMATIONS_PATH } from "../lib/routes";

export default function Actions() {
  const t = useT();
  const { gallery, error, loading, reload } = useActions();
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<CategoryFilter>("all");
  const chips = gallery ? categoryChips(gallery, search) : [];
  const cat = chips.some((c) => c.value === category) ? category : "all";
  const rows = gallery ? visibleActions(gallery, search, cat) : [];
  const facets: Facet<CategoryFilter>[] = chips;
  const coming = gallery ? comingCategories(gallery) : [];
  return (
    <main className={`${pb.page} ${lib.page}`} data-testid="actions-page">
      <LibraryHead
        root={t("actions.page.root")}
        section={t("actions.page.section")}
        title={t("actions.page.title")}
        count={gallery?.actions.length}
      />
      <p className={lib.intro}>{t("actions.page.intro")}</p>
      <LibraryToolbar
        label={t("actions.search")}
        placeholder={t("actions.search")}
        search={search}
        onSearch={setSearch}
        facets={gallery ? facets : undefined}
        facet={cat}
        onFacet={setCategory}
        count={
          gallery ? t("actions.page.count", { count: rows.length, n: String(rows.length) }) : undefined
        }
      />
      {gallery && gallery.effects.length > 0 && (
        <div className={styles.legend} data-testid="actions-legend">
          <span>{t("actions.page.legend")}</span>
          {gallery.effects.map((e) => (
            <EffectTag key={e.id} gallery={gallery} effect={e.id} />
          ))}
        </div>
      )}
      {error && (
        <div className={lib.error} role="alert" data-testid="actions-error">
          {said(t, error)}{" "}
          <button className={buttons.ghost} onClick={reload} disabled={loading}>
            {loading ? t("actions.page.retrying") : t("actions.page.retry")}
          </button>
        </div>
      )}
      {loading && !gallery && !error && <p role="status">{t("actions.page.loading")}</p>}
      {gallery && (
        <LibraryGrid testId="actions-grid" list={`${cat}\n${search}`}>
          {rows.map((a) => (
            <ActionCard key={a.id} gallery={gallery} action={a} />
          ))}
        </LibraryGrid>
      )}
      {gallery && rows.length === 0 && (
        <p className={lib.empty} role="status" data-testid="actions-none">
          {t("actions.noMatch", { search: search.trim() })}
        </p>
      )}
      {gallery && (
        <p className={styles.coming} data-testid="actions-coming">
          {rich(
            coming.length > 0
              ? t(
                  "actions.page.comingMore",
                  protect({ list: coming.join(", ").toLowerCase() }),
                )
              : t("actions.page.coming"),
            [(s) => <b>{s}</b>, (s) => <Link to={AUTOMATIONS_PATH}>{s}</Link>],
          )}
        </p>
      )}
    </main>
  );
}
