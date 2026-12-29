/** HQ → Projects (#2143): every project, and the folders discovery offers them. Settings → Projects
 *  moved here: the project list (one row = one link to the project's own page, where everything
 *  else lives), the Archived disclosure with Unarchive, and — on the second tab — folder discovery
 *  and overview visibility, unchanged in behaviour.
 *
 *  Each column's source is its own read and fails on its own: the list failing is the page's red
 *  state (never "No projects yet"); a playbook or memory column failing says so in its cells. */
import { ArchiveRestore, ChevronRight, Plus, Star } from "lucide-react";
import { useCallback, useState, type CSSProperties } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useConfig } from "../../app/config";
import { engineColor, engineLabel } from "../../app/engineRoster";
import { Disclosure, Tabs } from "../../components/hud/Controls";
import { Panel } from "../../components/hud/Panel";
import action from "../../components/ui/actionButton.module.css";
import { api, ApiError } from "../../lib/api";
import { shortCwd } from "../../lib/format";
import { rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { describeLaunchDefaults } from "../../lib/launchDefaults";
import type { WizardEntryState } from "../../lib/newProject";
import type { ProjectPickerEntity } from "../../lib/projectPickerStore";
import { NEW_PROJECT_PATH, projectPath, type ProjectsIndexTab } from "../../lib/routes";
import { useProjectMemory } from "../../lib/projectMemoryStore";
import type { ProjectArchiveReport } from "../../types/api";
import type { MemoryProject } from "../../types/memory";
import { FoldersDiscovery } from "./FoldersDiscovery";
import { BulkReport, CountsFailed, ProjectSwatch, ReadFailed, TabLabel } from "./ProjectBits";
import {
  splitProjects,
  useMemoryRows,
  usePlaybookFleet,
  useProjectEntities,
  type ProjectPlaybookInfo,
  type ProjectRoster,
  type Read,
} from "./projectsData";
import styles from "./projects.module.css";

export default function ProjectsIndex() {
  const t = useT();
  const [params, setParams] = useSearchParams();
  const tab: ProjectsIndexTab = params.get("tab") === "folders" ? "folders" : "projects";
  const entities = useProjectEntities();
  const active = entities.data?.filter((e) => !e.archived).length;
  const count = active === 0 && !entities.counts ? undefined : active;
  const choose = (next: ProjectsIndexTab) =>
    setParams(next === "folders" ? { tab: "folders" } : {}, { replace: true });
  return (
    <div className={styles.page} data-testid="projects-index">
      <header className={styles.head}>
        <div className={styles.headText}>
          <div className={`nj-kicker ${styles.kicker}`}>
            <span className="nj-notch" aria-hidden="true" />
            {rich(t("projects.index.kicker"), [(s) => <b>{s}</b>])}
          </div>
          {/* tabIndex -1: where focus lands when a row a dialog was opened from is gone. */}
          <h1 id="projects-h" tabIndex={-1}>
            {t("projects.index.title")}
          </h1>
          <p className={styles.lede}>{t("projects.index.lede")}</p>
        </div>
        {/* Creating a project is the New project wizard's job (#1187); Done returns here. */}
        <Link
          to={NEW_PROJECT_PATH}
          state={{ from: "projects" } satisfies WizardEntryState}
          className={action.primary}
        >
          <Plus size={14} aria-hidden="true" /> {t("projects.index.newProject")}
        </Link>
      </header>
      <Tabs
        className={styles.tabs}
        label={t("projects.index.views")}
        value={tab}
        onChange={choose}
        tabs={[
          { id: "projects", label: <TabLabel long={t("projects.index.tabProjects")} count={count} /> },
          {
            id: "folders",
            label: <TabLabel long={t("projects.index.tabFolders")} short={t("projects.index.tabFoldersShort")} />,
          },
        ]}
        panel={(id) =>
          id === "folders" ? <FoldersDiscovery projects={entities} /> : <ProjectList entities={entities} />
        }
      />
    </div>
  );
}

function ProjectList({ entities }: { entities: ProjectRoster }) {
  const t = useT();
  const config = useConfig();
  const memory = useMemoryRows();
  const fleet = usePlaybookFleet();
  const [report, setReport] = useState<ProjectArchiveReport | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const starred = config?.default_project_id ?? "";
  const global = {
    engine: config?.agent_defaults?.default_engine ?? null,
    bypass: config?.agent_defaults?.bypass ?? true,
  };

  const unarchive = useCallback(
    async (id: string) => {
      setError(null);
      try {
        setReport(await api.unarchiveProject(id));
        await entities.reload();
      } catch (e) {
        setError(e instanceof ApiError && e.message ? e.message : keep("projects.list.updateFailed"));
      }
    },
    [entities],
  );

  if (entities.data === null || (!entities.data.length && !entities.counts)) {
    if (entities.error)
      return (
        <ReadFailed
          title={t("projects.list.readFailed")}
          detail={t("projects.common.nothingChanged", { error: said(t, entities.error) })}
          onRetry={entities.retry}
          testId="projects-read-failed"
        />
      );
    return <p className={styles.quiet}>{t("projects.list.loading")}</p>;
  }
  const { active, archived } = splitProjects(entities.data);
  return (
    <div className={styles.body}>
      {entities.error && <CountsFailed error={entities.error} onRetry={entities.retry} />}
      {error && (
        <p className="nj-error" role="alert">
          {said(t, error)}
        </p>
      )}
      {report && (
        <BulkReport
          report={report}
          onRetry={() => void unarchive(report.id)}
          onDismiss={() => setReport(null)}
        />
      )}
      {active.length === 0 && !entities.counts ? (
        !entities.error && <p className={styles.quiet}>{t("projects.list.loading")}</p>
      ) : active.length === 0 ? (
        <Panel tone="quiet" rail="none" className={styles.empty} data-testid="projects-empty">
          <p className={styles.emptyTitle}>{t("projects.list.emptyTitle")}</p>
          <p className={styles.quiet}>{t("projects.list.emptyBody")}</p>
          <Link to={NEW_PROJECT_PATH} state={{ from: "projects" } satisfies WizardEntryState} className={action.primary}>
            <Plus size={14} aria-hidden="true" /> {t("projects.index.newProject")}
          </Link>
        </Panel>
      ) : (
        <>
          <div className={styles.lhead} aria-hidden="true">
            <span>{t("projects.list.colProject")}</span>
            <span>{t("projects.list.colDefaults")}</span>
            <span>{t("projects.list.colPlaybook")}</span>
            <span>{t("projects.list.colMemory")}</span>
            <span className={styles.num}>{t("projects.list.colSessions")}</span>
            <span />
          </div>
          <ul className={styles.list} aria-label={t("projects.list.label")}>
            {active.map((e) => (
              <ProjectRow
                key={e.id}
                entity={e}
                sessions={entities.counts?.get(e.id)}
                countsFailed={!!entities.error}
                starred={e.id === starred}
                global={global}
                memory={memory}
                fleet={fleet}
              />
            ))}
          </ul>
        </>
      )}
      {archived.length > 0 && (
        <Disclosure
          className={styles.archived}
          testId="projects-archived"
          summary={<span>{t("projects.list.archived", { n: String(archived.length) })}</span>}
        >
          <ul className={styles.paths} aria-label={t("projects.list.archivedLabel")}>
            {archived.map((e) => (
              <li key={e.id}>
                <ProjectSwatch color={e.color} />
                <Link to={projectPath(e.id)} className={styles.pathLink}>
                  {e.name}
                </Link>
                <button
                  type="button"
                  className={`${action.ghost} ${action.compact}`}
                  aria-label={t("projects.list.unarchiveLabel", { name: e.name })}
                  onClick={() => void unarchive(e.id)}
                >
                  <ArchiveRestore size={13} aria-hidden="true" /> {t("projects.list.unarchive")}
                </button>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
    </div>
  );
}

function ProjectRow({
  entity: e,
  sessions,
  countsFailed,
  starred,
  global,
  memory,
  fleet,
}: {
  entity: ProjectPickerEntity;
  sessions: number | undefined;
  countsFailed: boolean;
  starred: boolean;
  global: { engine: string | null; bypass: boolean };
  memory: Read<MemoryProject[]>;
  fleet: Read<Record<string, ProjectPlaybookInfo>>;
}) {
  const t = useT();
  const defaults = e.launch_defaults ?? {};
  const folders = t("projects.common.folders", { count: e.folders.length, n: String(e.folders.length) });
  const engine = defaults.engine;
  return (
    <li>
      <Link to={projectPath(e.id)} className={`nj-plate ${styles.row}`} data-testid="project-row">
        <span className={styles.who}>
          <ProjectSwatch color={e.color} />
          <span className={styles.name}>
            <span className={styles.nameText}>{e.name}</span>
            {starred && (
              <>
                <Star size={14} className={styles.star} fill="currentColor" aria-hidden="true" />
                <span className="nj-sr-only">{t("projects.row.defaultProject")}</span>
              </>
            )}
          </span>
          <span className={styles.sub}>
            <b>{folders}</b>
            {" · "}
            {e.default_folder ? (
              <span title={e.default_folder}>{shortCwd(e.default_folder)}</span>
            ) : (
              <span className={styles.warn}>{t("projects.row.noDefaultFolder")}</span>
            )}
          </span>
        </span>
        <span className={`${styles.cell} ${styles.isDefaults}`}>
          <span className={styles.cellLabel}>{t("projects.row.defaults")}</span>
          <span className={styles.line}>
            <span
              className={styles.eng}
              style={engine ? ({ "--eng": engineColor(engine) } as CSSProperties) : undefined}
              aria-hidden="true"
            />
            {engine ? engineLabel(engine) : t("projects.row.globalDefault")}
          </span>
          <span className={styles.quietLine} data-testid="project-launch-defaults">
            {describeLaunchDefaults(defaults, global)}
          </span>
        </span>
        <span className={`${styles.cell} ${styles.isPlaybook}`}>
          <span className={styles.cellLabel}>{t("projects.list.colPlaybook")}</span>
          <PlaybookCell pid={e.id} fleet={fleet} />
        </span>
        <span className={`${styles.cell} ${styles.isMemory}`}>
          <span className={styles.cellLabel}>{t("projects.list.colMemory")}</span>
          <MemoryCell pid={e.id} memory={memory} />
        </span>
        <span className={`${styles.n} ${styles.num} ${styles.isSessions}`}>
          {sessions === undefined ? (
            <>
              <span aria-hidden="true">{countsFailed ? "—" : "…"}</span>
              <span className="nj-sr-only">
                {countsFailed ? t("projects.common.countUnavailable") : t("projects.common.counting")}
              </span>
            </>
          ) : (
            <>
              {sessions}
              <span className="nj-sr-only">
                {" "}
                {t("projects.row.sessionsSr", { count: sessions })}
              </span>
            </>
          )}
        </span>
        <ChevronRight size={16} className={styles.chev} aria-hidden="true" />
      </Link>
    </li>
  );
}

function PlaybookCell({ pid, fleet }: { pid: string; fleet: Read<Record<string, ProjectPlaybookInfo>> }) {
  const t = useT();
  if (fleet.data === null)
    return <span className={styles.quietLine}>{fleet.error ? t("projects.row.unavailable") : "…"}</span>;
  const info = fleet.data[pid];
  if (!info) return <span className={styles.quietLine}>{t("projects.row.noPlaybook")}</span>;
  // The fleet read reports the deployment's state (apply.status): only an APPLIED deployment is the
  // project's equipment. A bound-only or interrupted one is never drawn as current, whatever its
  // revision. The index never verifies.
  const applied = info.state === "applied";
  const stateLine =
    info.state === "bound"
      ? t("projects.row.bound")
      : info.state === "interrupted"
        ? t("projects.row.interrupted")
        : t("projects.row.state", { state: info.state });
  return (
    <>
      <span className={styles.line}>
        {info.name}
        {applied && !info.updateAvailable && info.version && <span className="nj-stamp">v{info.version}</span>}
      </span>
      {!applied ? (
        <span className={`${styles.quietLine} ${styles.warn}`} data-testid="project-playbook-state">
          {stateLine}
        </span>
      ) : info.updateAvailable ? (
        <span className={styles.line}>
          <span className={`nj-stamp ${styles.stampAccent}`}>
            {info.version
              ? t("projects.row.updateTo", { version: info.version })
              : t("projects.row.updateAvailable")}
          </span>
        </span>
      ) : (
        <span className={styles.quietLine}>{t("projects.row.current")}</span>
      )}
    </>
  );
}

function MemoryCell({ pid, memory }: { pid: string; memory: Read<MemoryProject[]> }) {
  const t = useT();
  const row = memory.data?.find((m) => m.id === pid);
  const shared = useProjectMemory(pid);
  if (!row) return <span className={styles.quietLine}>{memory.error ? t("projects.row.unavailable") : memory.data ? "—" : "…"}</span>;
  const on = shared ?? row.enabled;
  return (
    <>
      <span className={styles.onoff} data-on={on}>
        {on ? t("projects.row.on") : t("projects.row.off")}
      </span>
      <span className={styles.quietLine}>{on ? t("projects.row.notes", { count: row.notes, n: String(row.notes) }) : "—"}</span>
    </>
  );
}
