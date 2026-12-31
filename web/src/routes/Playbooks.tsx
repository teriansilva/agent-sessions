/** Library → Playbooks: your playbooks (bundled + local — what projects use) and one playbook's
 *  detail. The public gallery is the sibling tab (#1440). Both wear the one Library gallery
 *  (#2144): a tap on a card opens it, Export is on each card you own, and Import from file closes
 *  the grid. Mutations retain the revision the operator saw. */
import { PLAYBOOK_NEW_PATH } from "../lib/routes";
import { useCallback, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { LandingNote, ViewTabs } from "../components/gallery/ViewTabs";
import { NewPlaybookLink, PlaybookCard } from "../components/playbooks/PlaybookCard";
import { playbookSource } from "../components/playbooks/playbookSource";
import { PlaybookDetailPage } from "../components/playbooks/PlaybookDetail";
import { usePlaybookRead } from "../components/playbooks/usePlaybooks";
import { LibraryGrid, LibraryHead, LibraryToolbar, type Facet } from "../components/library/LibraryGrid";
import type { LibrarySource } from "../components/library/LibraryCard";
import { useImportEntry } from "../components/share/useLibraryShare";
import { useShareImports } from "../components/share/useShareImports";
import { api } from "../lib/api";
import { t as tr } from "../lib/i18n/runtime";
import { useT } from "../lib/i18n/useT";
import { SHARED_VIEW } from "../lib/librarySharing";
import { SharedWithMe } from "../components/librarySharing/SharedWithMe";
import { mirrorOf, useLibraryShared } from "../components/librarySharing/useLibraryShared";
import buttons from "../components/ui/actionButton.module.css";
import styles from "../components/library/library.module.css";
// The playbook pages' element rules (fleet, flow preview, instructions) still live here.
import legacy from "../components/playbooks/playbooks.module.css";

export default function Playbooks() {
  const { playbookId } = useParams();
  const [params] = useSearchParams();
  return (
    <main className={`${legacy.page} ${styles.page}`} data-testid="playbooks-page">
      <LandingNote />
      {playbookId ? (
        <PlaybookDetailPage key={playbookId} id={playbookId} />
      ) : params.get("view") === SHARED_VIEW ? (
        <SharedView />
      ) : (
        <Library />
      )}
    </main>
  );
}

type Show = "all" | LibrarySource;
/** A facet's label is read when the list renders, in the active language. */
const facet = (value: Show, label: () => string) => ({
  value,
  get label() {
    return label();
  },
});
const FACETS: { value: Show; label: string }[] = [
  facet("all", () => tr("playbooks.list.facet.all")),
  facet("local", () => tr("playbooks.list.facet.local")),
  facet("imported", () => tr("playbooks.list.facet.imported")),
  facet("gallery", () => tr("playbooks.list.facet.gallery")),
  facet("bundled", () => tr("playbooks.list.facet.bundled")),
  facet("shared", () => tr("playbooks.list.facet.shared")),
  facet("catalog", () => tr("playbooks.list.facet.catalog")),
];

/** Library → Playbooks → Shared with me (#2128): what paired instances share with this one. */
function SharedView() {
  const t = useT();
  return (
    <>
      <LibraryHead section={t("playbooks.kicker")} title={t("playbooks.list.title")} primary={<NewPlaybookLink />} />
      <ViewTabs kind="playbook" view="shared" />
      <SharedWithMe kind="playbook" />
    </>
  );
}

function Library() {
  const t = useT();
  const read = useCallback(() => api.playbooks(), []);
  const { data, error, loading, reload } = usePlaybookRead(read);
  const [search, setSearch] = useState("");
  const [show, setShow] = useState<Show>("all");
  const [round, setRound] = useState(0);
  const imported = useShareImports(round);
  const importer = useImportEntry(() => {
    setRound((n) => n + 1);
    void reload();
  });
  const { mirrors } = useLibraryShared({ poll: false });
  const rows = (data?.playbooks ?? []).map((p) => ({
    p,
    source: playbookSource(p, imported.has(`playbook:${p.id}`), !!mirrorOf(mirrors, "playbook", p.id)),
  }));
  const needle = search.trim().toLowerCase();
  const matching = rows.filter(({ p }) =>
    [
      p.id,
      p.name,
      p.summary,
      p.domain,
      ...(p.flows ?? []).flatMap((f) =>
        f.steps.flatMap((s) => [s.title, s.actor.engine, s.actor.label, s.actor.model]),
      ),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
      .includes(needle),
  );
  const shown = matching.filter((r) => show === "all" || r.source === show);
  const facets: Facet<Show>[] = FACETS.map((f) => ({
    ...f,
    n: f.value === "all" ? matching.length : matching.filter((r) => r.source === f.value).length,
  })).filter((f) => f.value === "all" || f.value === show || f.n > 0);
  return (
    <>
      <LibraryHead
        section={t("playbooks.kicker")}
        title={t("playbooks.list.title")}
        count={data ? rows.length : undefined}
        primary={<NewPlaybookLink />}
      />
      <ViewTabs kind="playbook" view="local" />
      <p className={styles.intro}>{t("playbooks.list.intro")}</p>
      <LibraryToolbar
        label={t("playbooks.list.search")}
        placeholder={t("playbooks.list.searchPlaceholder")}
        search={search}
        onSearch={setSearch}
        facets={data ? facets : undefined}
        facet={show}
        onFacet={setShow}
        count={
          data
            ? t("playbooks.list.count", { count: shown.length, n: String(shown.length) })
            : undefined
        }
      />
      {error && (
        <div className={styles.error} role="alert">
          {error}
          {data ? ` ${t("playbooks.list.stale")}` : ""}{" "}
          <button className={buttons.ghost} disabled={loading} onClick={() => void reload()}>
            {t("playbooks.list.retry")}
          </button>
        </div>
      )}
      {loading && !data && <p role="status">{t("playbooks.list.loading")}</p>}
      {data && !rows.length && (
        <div className={styles.empty}>
          <h2>{t("playbooks.list.emptyTitle")}</h2>
          <p>{t("playbooks.list.emptyBody")}</p>
        </div>
      )}
      {data && !!rows.length && !shown.length && (
        <div className={styles.empty}>
          <h2>{t("playbooks.list.noMatch")}</h2>
          <button
            className={buttons.ghost}
            onClick={() => {
              setSearch("");
              setShow("all");
            }}
          >
            {t("playbooks.list.clearFilters")}
          </button>
        </div>
      )}
      {/* The tiles stay reachable when the list can't be read: importing doesn't need it. */}
      {(data || error) && (
        <LibraryGrid
          list={`${show}\n${search}`}
          testId="playbook-grid"
          newTile={{
            to: PLAYBOOK_NEW_PATH,
            title: t("playbooks.list.newTitle"),
            hint: t("playbooks.list.newHint"),
          }}
          onImport={importer.open}
        >
          {shown.map(({ p, source }, i) => (
            <PlaybookCard
              key={`${p.source}:${p.id}:${i}`}
              card={p}
              source={source}
              sharedBy={mirrorOf(mirrors, "playbook", p.id)?.peer_name}
            />
          ))}
        </LibraryGrid>
      )}
      {importer.dialog}
      {!!data?.recovery_total && (
        <p className={styles.intro}>
          {t("playbooks.list.recovery", {
            count: data.recovery_total,
            n: String(data.recovery_total),
          })}
        </p>
      )}
    </>
  );
}
