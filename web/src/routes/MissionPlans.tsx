/** Library → Playbooks → Mission plans (a tab of Playbooks since #2626; #1924, #1613 P7a): reusable, slot-only, inert plans saved from a
 *  mission or imported from a file. Nothing here plans, dispatches or launches anything. */
import { useCallback, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ViewTabs } from "../components/gallery/ViewTabs";
import { MissionPlanCard } from "../components/missionPlans/MissionPlanCard";
import { NEVER_SAVED } from "../components/missionPlans/planRules";
import { usePlaybookRead } from "../components/playbooks/usePlaybooks";
import { ImportedMark } from "../components/share/ShareDialogs";
import { useExportEntry, useImportEntry } from "../components/share/useLibraryShare";
import { ActionBar, Fact, LibraryDetail, MoreMenu, SourceFact } from "../components/library/LibraryDetail";
import { LibraryGrid, LibraryHead, LibraryToolbar, type Facet } from "../components/library/LibraryGrid";
import lib from "../components/library/library.module.css";
import { Archive, ArchiveRestore, Download } from "lucide-react";
import { ApiError, api } from "../lib/api";
import { rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { MISSION_PLANS_PATH } from "../lib/routes";
import type { MissionPlanDetail } from "../types/missionPlans";
import buttons from "../components/ui/actionButton.module.css";
import pb from "../components/playbooks/playbooks.module.css";
import styles from "../components/missionPlans/missionPlans.module.css";

export default function MissionPlans() {
  const { planId } = useParams();
  return (
    <main className={`${pb.page} ${lib.page}`} data-testid="mission-plans-page">
      {planId ? <Detail key={planId} id={planId} /> : <List />}
    </main>
  );
}

type Show = "all" | "mission" | "imported" | "archived";

function List() {
  const t = useT();
  const read = useCallback(() => api.missionPlans(true), []);
  const { data, error, loading, reload } = usePlaybookRead(read);
  const [search, setSearch] = useState("");
  // Archived plans are hidden from new use, never lost: the Archived chip shows them.
  const [show, setShow] = useState<Show>("all");
  const importer = useImportEntry(() => void reload());
  const all = data?.plans ?? [];
  const needle = search.trim().toLowerCase();
  const matching = all.filter((p) =>
    [p.id, p.title, p.summary].join(" ").toLowerCase().includes(needle),
  );
  const live = matching.filter((p) => !p.archived);
  const pick = (v: Show) =>
    // Archived ADDS the archived plans to the live ones, never replacing them (#1924's review).
    v === "archived"
      ? matching
      : v === "all"
        ? live
        : live.filter((p) => (p.origin_kind === "file") === (v === "imported"));
  const rows = pick(show);
  const facets: Facet<Show>[] = (
    [
      { value: "all", label: t("missionPlans.list.all") },
      { value: "mission", label: t("missionPlans.fromMission") },
      { value: "imported", label: t("missionPlans.list.imported") },
      { value: "archived", label: t("missionPlans.archived") },
    ] as { value: Show; label: string }[]
  )
    .map((f) => ({
      ...f,
      n: f.value === "archived" ? matching.filter((p) => p.archived).length : pick(f.value).length,
    }))
    .filter((f) => f.value === "all" || f.value === show || f.n > 0);
  const anyLive = all.some((p) => !p.archived);
  return (
    <>
      {/* No header primary: a plan is saved from a mission (its ⋯ → Save as mission plan). */}
      <LibraryHead
        root={t("missionPlans.list.root")}
        section={t("missionPlans.section")}
        title={t("missionPlans.list.title")}
        count={data ? all.filter((p) => !p.archived).length : undefined}
      />
      {/* A tab of Playbooks since #2626: its own title and lede, never a merged list. */}
      <ViewTabs kind="playbook" view="plans" />
      <p className={lib.intro}>{t("missionPlans.list.intro")}</p>
      <LibraryToolbar
        label={t("missionPlans.list.search")}
        placeholder={t("missionPlans.list.searchPlaceholder")}
        search={search}
        onSearch={setSearch}
        facets={data ? facets : undefined}
        facet={show}
        onFacet={setShow}
        count={
          data
            ? t("missionPlans.list.count", { count: rows.length, n: String(rows.length) })
            : undefined
        }
      />
      {error && (
        <div className={lib.error} role="alert">
          {error}{" "}
          <button className={buttons.ghost} onClick={() => void reload()}>
            {t("missionPlans.list.retry")}
          </button>
        </div>
      )}
      {loading && !data && <p role="status">{t("missionPlans.list.loading")}</p>}
      {data && !anyLive && show === "all" && (
        <div className={lib.empty} data-testid="mission-plans-empty">
          <h2>
            {all.length ? t("missionPlans.empty.allArchived") : t("missionPlans.empty.none")}
          </h2>
          <p>{t("missionPlans.empty.body")}</p>
          <ol className={styles.emptyHow}>
            <li>{t("missionPlans.empty.step1")}</li>
            <li>{rich(t("missionPlans.empty.step2"), [(s) => <b>{s}</b>])}</li>
            <li>
              {rich(t("missionPlans.empty.step3"), [(s) => <b>{s}</b>, (s) => <code>{s}</code>])}
            </li>
          </ol>
        </div>
      )}
      {(data || error) && (
        <LibraryGrid
          list={`${show}\n${search}`}
          testId="mission-plan-grid"
          onImport={show === "archived" ? undefined : importer.open}
          importHint={t("missionPlans.list.importHint")}
        >
          {rows.map((p) => (
            <MissionPlanCard key={p.id} plan={p} />
          ))}
        </LibraryGrid>
      )}
      {importer.dialog}
    </>
  );
}

/** The plan detail's ⋯ (#2144): Archive / Unarchive. */
function PlanMenu({
  title,
  archived,
  busy,
  onToggle,
}: {
  title: string;
  archived: boolean;
  busy: boolean;
  onToggle: () => void;
}) {
  const t = useT();
  return (
    <MoreMenu
      title={title}
      items={[
        {
          key: "archive",
          label: archived ? t("missionPlans.menu.unarchive") : t("missionPlans.menu.archive"),
          icon: archived ? <ArchiveRestore size={16} aria-hidden /> : <Archive size={16} aria-hidden />,
          disabled: busy,
          onSelect: onToggle,
        },
      ]}
    />
  );
}

function Detail({ id }: { id: string }) {
  const t = useT();
  const read = useCallback(() => api.missionPlan(id), [id]);
  const { data, error, loading, reload } = usePlaybookRead(read);
  const exporter = useExportEntry("mission-plan");
  // Import… makes NEW copies only; this plan is unchanged.
  const importer = useImportEntry(() => undefined);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<Said>("");
  const archive = async (plan: MissionPlanDetail) => {
    setBusy(true);
    setActionError("");
    try {
      await api.archiveMissionPlan(plan.id, !plan.archived, plan.revision);
      await reload();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : keep("missionPlans.detail.changeFailed"));
      if (e instanceof ApiError && e.status === 409) void reload();
    } finally {
      setBusy(false);
    }
  };
  if (error)
    return (
      <div className={lib.error} role="alert">
        {error} <Link to={MISSION_PLANS_PATH}>{t("missionPlans.detail.back")}</Link>
      </div>
    );
  if (loading && !data) return <p role="status">{t("missionPlans.detail.loading")}</p>;
  if (!data) return null;
  const doc = data.document;
  const slotLabel = new Map(doc.slots.map((s) => [s.id, s.label]));
  const fromFile = data.origin_kind === "file";
  return (
    <>
      <LibraryDetail
        testId="mission-plan-detail"
        back={{ to: MISSION_PLANS_PATH, label: t("missionPlans.detail.all") }}
        kicker={t("missionPlans.section")}
        kind={t("missionPlans.kind")}
        version={String(data.version)}
        source={fromFile ? "imported" : "mission"}
        badges={data.archived ? <span className={lib.grade}>{t("missionPlans.archived")}</span> : undefined}
        title={data.title}
        bar={
          <ActionBar
            // Plans are inert: there is nothing to start or edit, so Export leads.
            primary={
              data.archived ? undefined : (
                <button type="button" className={buttons.primary} onClick={() => exporter.open(data.id)}>
                  <Download size={16} aria-hidden />
                  {t("missionPlans.detail.export")}
                </button>
              )
            }
            onImport={importer.open}
          >
            <PlanMenu
              title={data.title}
              archived={data.archived}
              busy={busy}
              onToggle={() => void archive(data)}
            />
          </ActionBar>
        }
        notices={
          actionError ? (
            <p role="alert" className={lib.error}>
              {said(t, actionError)}
            </p>
          ) : undefined
        }
        lead={data.summary || undefined}
        facts={
          <>
            <Fact label={t("missionPlans.detail.version")}>
              {t("missionPlans.detail.versionValue", { version: data.version })}
            </Fact>
            <SourceFact word={fromFile ? <ImportedMark /> : t("missionPlans.fromMission")} />
            <Fact label={t("missionPlans.detail.slotsCount", { n: doc.slots.length })}>
              <ul aria-label={t("missionPlans.detail.slots")} className={lib.plain}>
                {doc.slots.map((s) => (
                  <li key={s.id}>
                    <code>{s.id}</code> {s.label}
                  </li>
                ))}
              </ul>
            </Fact>
            <Fact label={t("missionPlans.neverLabel")}>
              <ul aria-label={t("missionPlans.neverLabel")} className={`${lib.plain} ${lib.small}`}>
                {NEVER_SAVED.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </Fact>
          </>
        }
      >
        <p className={styles.inert} data-testid="mission-plan-inert">
          {rich(t("missionPlans.detail.inert"), [(s) => <b>{s}</b>])}
        </p>
        <section className={styles.panel} aria-label={t("missionPlans.detail.objectives")}>
          <h3 className={styles.panelHead}>{t("missionPlans.detail.objectives")}</h3>
          {doc.objectives.map((o) => (
            <div className={styles.objective} key={o.id} data-testid={`mission-plan-objective-${o.id}`}>
              <div className={styles.objHead}>
                <span className={styles.oid}>{o.id}</span>
                <span className={styles.otitle}>{o.procedure.title}</span>
                <span className={styles.stamp}>
                  {o.slot.toUpperCase()} · {slotLabel.get(o.slot)}
                </span>
                <span className={styles.stamp}>
                  {o.procedure.source === "playbook"
                    ? t("missionPlans.detail.fromPlaybook", { id: o.procedure.playbook_id ?? "" })
                    : t("missionPlans.detail.localProcedure")}
                </span>
                {o.after?.length ? <span className={styles.after}>
                    {t("missionPlans.detail.after", { ids: o.after.join(", ") })}
                  </span> : null}
              </div>
              <ul className={styles.steps}>
                {data.steps
                  .filter((s) => s.objective === o.id)
                  .map((s) => (
                    <li className={styles.step} key={s.id}>
                      <span>{s.title}</span>
                      <span className={styles.actor}>{s.actor}</span>
                      <span className={styles.need}>
                        {s.role?.skills.length ? (
                          s.role.skills.map((k) => (
                            <span className={styles.skill} key={k}>
                              {k}
                            </span>
                          ))
                        ) : (
                          <span className={styles.none}>{t("missionPlans.detail.noSkills")}</span>
                        )}
                        {s.role?.min_grade && (
                          <span className={styles.grade}>
                            {t("missionPlans.detail.minGrade", { grade: s.role.min_grade })}
                          </span>
                        )}
                      </span>
                    </li>
                  ))}
              </ul>
            </div>
          ))}
        </section>
      </LibraryDetail>
      {exporter.dialog}
      {importer.dialog}
    </>
  );
}
