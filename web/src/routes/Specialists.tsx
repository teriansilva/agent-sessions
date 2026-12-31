/** Library → Specialists (#1693, #1613 P3): the Commander's pool. A specialist is a job — title,
 *  skills, a preselected engine, model and effort, and a capacity — that HQ staffs missions from
 *  and that a session can be started from. Edits make a new version; the grade is derived. */
import { Plus } from "lucide-react";
import { useCallback, useState } from "react";
import { Link, useLocation, useParams, useSearchParams } from "react-router-dom";
import { ViewTabs } from "../components/gallery/ViewTabs";
import { SharedWithMe } from "../components/librarySharing/SharedWithMe";
import { mirrorOf, useLibraryShared } from "../components/librarySharing/useLibraryShared";
import { SHARED_VIEW } from "../lib/librarySharing";
import { usePlaybookRead } from "../components/playbooks/usePlaybooks";
import { SpecialistCard } from "../components/specialists/SpecialistCard";
import { SpecialistEditor } from "../components/specialists/SpecialistEditor";
import { useImportEntry } from "../components/share/useLibraryShare";
import { LibraryGrid, LibraryHead, LibraryToolbar, type Facet } from "../components/library/LibraryGrid";
import { GRADES, GRADE_LABEL } from "../components/specialists/grades";
import type { Grade } from "../types/specialists";
import lib from "../components/library/library.module.css";
import { useShareImports } from "../components/share/useShareImports";
import { api } from "../lib/api";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { reserveHelp, reserveProblem } from "../lib/automationQueue";
import { SPECIALIST_NEW_PATH } from "../lib/routes";
import { protect, rich } from "../lib/i18n/rich";
import buttons from "../components/ui/actionButton.module.css";
import pb from "../components/playbooks/playbooks.module.css";
import styles from "../components/specialists/specialists.module.css";

export default function Specialists() {
  const { specialistId } = useParams();
  const isNew = useLocation().pathname === SPECIALIST_NEW_PATH;
  const [params] = useSearchParams();
  return (
    <main className={`${pb.page} ${lib.page}`} data-testid="specialists-page">
      {isNew ? (
        <SpecialistEditor key="new" />
      ) : specialistId ? (
        <SpecialistEditor key={specialistId} id={specialistId} />
      ) : params.get("view") === SHARED_VIEW ? (
        <SharedView />
      ) : (
        <Pool />
      )}
    </main>
  );
}

function NewSpecialist() {
  const t = useT();
  return (
    <Link className={buttons.primary} to={SPECIALIST_NEW_PATH}>
      <Plus size={16} aria-hidden />
      {t("specialists.pool.new")}
    </Link>
  );
}

/** Library → Specialists → Shared with me (#2128 P4): what paired instances share with this one. */
function SharedView() {
  const t = useT();
  return (
    <>
      <LibraryHead section={t("specialists.kicker")} title={t("specialists.pool.title")} primary={<NewSpecialist />} />
      <ViewTabs kind="specialist" view="shared" />
      <SharedWithMe kind="specialist" />
    </>
  );
}

/** The pool's line (#1693 S4): instances running against the limit, and the limit itself, saved
 *  on its own. Lowering it stops nothing that runs: new launches wait until the pool is under it.
 *  #2422: part of the pool is reserved for automations, saved with the limit in ONE request; the
 *  help line says what that leaves for every other start. The server refuses a reserve above the
 *  limit (422) and stays the authority; the form only keeps an obviously refused save unsent. */
function PoolLimit({
  live,
  limit,
  reserved,
  onSaved,
}: {
  live: number;
  limit: number;
  reserved: number;
  onSaved: () => void;
}) {
  const t = useT();
  const [text, setText] = useState(String(limit));
  const [reserveText, setReserveText] = useState(String(reserved));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  const value = Number(text);
  const reserve = Number(reserveText);
  const valid = Number.isInteger(value) && value >= 1 && value <= 32;
  const reserveValid = Number.isInteger(reserve) && reserve >= 1 && reserve <= 32;
  const changed = value !== limit || reserve !== reserved;
  // A stored reserve above the limit is only in force up to it (`reserved_effective`): it is said
  // in the help line, and refused only when the operator tries to save it.
  const tooMany =
    changed && valid && reserveValid ? reserveProblem(value, reserve, "pool limit") : "";
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      await api.setPrefs({ pool_max_instances: value, pool_reserved_automations: reserve });
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : keep("specialists.pool.saveFailed"));
    } finally {
      setBusy(false);
    }
  };
  const hint = !valid
    ? t("specialists.pool.limitInvalid")
    : !reserveValid
      ? t("specialists.pool.reserveInvalid")
      : tooMany;
  return (
    <div className={styles.poolLine} data-testid="pool-capacity">
      <span className={live > limit ? styles.overCapacity : undefined}>
        {rich(t("specialists.pool.running", protect({ live: String(live), limit: String(limit) })), [
          (x) => <b>{x}</b>,
          (x) => <b>{x}</b>,
        ])}
        {live > limit && t("specialists.pool.overLimit")}
      </span>
      <label className={styles.poolLimit}>
        {t("specialists.pool.limit")}
        <input
          type="number"
          min={1}
          max={32}
          value={text}
          aria-invalid={!valid}
          aria-describedby={valid ? undefined : "pool-limit-hint"}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      <label className={styles.poolLimit}>
        {t("specialists.pool.reserved")}
        <input
          type="number"
          min={1}
          max={32}
          value={reserveText}
          aria-invalid={!reserveValid || !!tooMany}
          aria-describedby={valid && !hint ? "pool-reserve-help" : "pool-limit-hint"}
          onChange={(e) => setReserveText(e.target.value)}
        />
      </label>
      <button
        type="button"
        className={buttons.ghost}
        disabled={busy || !!hint || !changed}
        onClick={() => void save()}
      >
        {t("specialists.pool.saveLimits")}
      </button>
      {hint && (
        <span id="pool-limit-hint" className={styles.refused}>
          {hint}
        </span>
      )}
      {error && (
        <span role="alert" className={styles.refused}>
          {said(t, error)}
        </span>
      )}
      {!hint && (
        <span id="pool-reserve-help" className={styles.poolHelp} data-testid="pool-reserve-help">
          {reserveHelp(value, reserve, "pool")}
        </span>
      )}
    </div>
  );
}

type Show = "all" | Grade | "ungraded" | "archived";

function Pool() {
  const t = useT();
  const read = useCallback(() => api.specialists(), []);
  const { data, error, loading, reload } = usePlaybookRead(read);
  const [search, setSearch] = useState("");
  // Archived specialists are hidden from new use, never lost: the Archived chip shows them.
  const [show, setShow] = useState<Show>("all");
  const [round, setRound] = useState(0);
  const imported = useShareImports(round);
  const importer = useImportEntry(() => {
    setRound((n) => n + 1);
    void reload();
  });
  const { mirrors } = useLibraryShared({ poll: false });
  const all = data?.specialists ?? [];
  const needle = search.trim().toLowerCase();
  const matching = all.filter((s) =>
    [
      s.id,
      s.current.title,
      s.current.summary,
      s.current.engine,
      s.current.model,
      ...s.current.skills.map((k) => k.id),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
      .includes(needle),
  );
  const active = matching.filter((s) => !s.archived);
  const pick = (v: Show) =>
    v === "archived"
      ? matching.filter((s) => s.archived)
      : v === "all"
        ? active
        : v === "ungraded"
          ? active.filter((s) => !s.grade)
          : active.filter((s) => s.grade === v);
  const rows = pick(show);
  const facets: Facet<Show>[] = (
    [
      { value: "all", label: t("specialists.pool.facetAll") },
      ...[...GRADES].reverse().map((g) => ({ value: g, label: GRADE_LABEL[g] })),
      { value: "ungraded", label: t("specialists.ungraded") },
      { value: "archived", label: t("specialists.card.archived") },
    ] as { value: Show; label: string }[]
  )
    .map((f) => ({ ...f, n: pick(f.value).length }))
    .filter((f) => f.value === "all" || f.value === show || f.n > 0);
  return (
    <>
      <LibraryHead
        section={t("specialists.kicker")}
        title={t("specialists.pool.title")}
        count={data ? active.length : undefined}
        primary={<NewSpecialist />}
      />
      <ViewTabs kind="specialist" view="local" />
      <p className={lib.intro}>{t("specialists.pool.intro")}</p>
      {data?.max_instances !== undefined && (
        <PoolLimit
          key={`${data.max_instances}:${data.reserved_automations ?? 1}`}
          live={data.live_total ?? 0}
          limit={data.max_instances}
          reserved={data.reserved_automations ?? 1}
          onSaved={() => void reload()}
        />
      )}
      <LibraryToolbar
        label={t("specialists.pool.search")}
        placeholder={t("specialists.pool.searchPlaceholder")}
        search={search}
        onSearch={setSearch}
        facets={data ? facets : undefined}
        facet={show}
        onFacet={setShow}
        count={data ? t("specialists.pool.count", { count: rows.length, n: String(rows.length) }) : undefined}
      />
      {error && (
        <div className={lib.error} role="alert">
          {error}{" "}
          <button className={buttons.ghost} onClick={() => void reload()}>
            {t("specialists.pool.tryAgain")}
          </button>
        </div>
      )}
      {loading && !data && <p role="status">{t("specialists.pool.loading")}</p>}
      {data && !all.some((s) => !s.archived) && show === "all" && (
        <div className={lib.empty}>
          <h2>{t("specialists.pool.emptyTitle")}</h2>
          <p>{t("specialists.pool.emptyBody")}</p>
        </div>
      )}
      {(data || error) && (
        <LibraryGrid
          list={`${show}\n${search}`}
          testId="specialist-grid"
          newTile={
            show === "archived"
              ? undefined
              : {
                  to: SPECIALIST_NEW_PATH,
                  title: t("specialists.pool.new"),
                  hint: t("specialists.pool.newHint"),
                }
          }
          onImport={show === "archived" ? undefined : importer.open}
          importHint={t("specialists.pool.importHint")}
        >
          {rows.map((s) => (
            <SpecialistCard
              key={s.id}
              specialist={s}
              imported={imported.has(`specialist:${s.id}`)}
              sharedBy={mirrorOf(mirrors, "specialist", s.id)?.peer_name}
              onChanged={() => void reload()}
            />
          ))}
        </LibraryGrid>
      )}
      {importer.dialog}
    </>
  );
}
