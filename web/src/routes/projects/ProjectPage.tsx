/** One project's page (#2143): everything its setup needs, in tabs — General · Session defaults ·
 *  Playbook (#1949) · Memory & equipment. The page reads the project list
 *  (archived included) and finds its project there: the same read and the same PATCH / archive /
 *  delete calls Settings → Projects made, from a new route. */
import { ArrowLeft, Folder, Star } from "lucide-react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { useConfig } from "../../app/config";
import { Tabs } from "../../components/hud/Controls";
import { Panel } from "../../components/hud/Panel";
import { said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { PROJECT_TABS, PROJECTS_PATH, type ProjectTab } from "../../lib/routes";
import { ProjectDefaults } from "./ProjectDefaults";
import { ProjectGeneral } from "./ProjectGeneral";
import { ProjectMemory } from "./ProjectMemory";
import { ProjectPlaybookTab } from "./ProjectPlaybookTab";
import { CountsFailed, ProjectSwatch, ReadFailed, TabLabel } from "./ProjectBits";
import { useProjectEntities } from "./projectsData";
import styles from "./projects.module.css";

type Translate = (id: string) => string;

/** Each tab's label: the full name and the phone's short one, read when the tab renders. */
const TAB_LABELS: Record<ProjectTab, (t: Translate) => { long: string; short: string }> = {
  general: (t) => ({ long: t("projects.page.tab.general"), short: t("projects.page.tab.generalShort") }),
  defaults: (t) => ({ long: t("projects.page.tab.defaults"), short: t("projects.page.tab.defaultsShort") }),
  playbook: (t) => ({ long: t("projects.page.tab.playbook"), short: t("projects.page.tab.playbookShort") }),
  memory: (t) => ({ long: t("projects.page.tab.memory"), short: t("projects.page.tab.memoryShort") }),
};

function asTab(v: string | null): ProjectTab {
  return (PROJECT_TABS as readonly string[]).includes(v ?? "") ? (v as ProjectTab) : "general";
}

export default function ProjectPage() {
  const t = useT();
  const { pid = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const tab = asTab(params.get("tab"));
  const entities = useProjectEntities();
  const config = useConfig();
  const entity = entities.data?.find((e) => e.id === pid) ?? null;
  const starred = !!entity && config?.default_project_id === entity.id;
  const choose = (next: ProjectTab) => setParams(next === "general" ? {} : { tab: next }, { replace: true });

  const back = (
    <Link to={PROJECTS_PATH} className={styles.back}>
      <ArrowLeft size={14} aria-hidden="true" /> {t("projects.page.back")}
    </Link>
  );
  if (!entity) {
    return (
      <div className={styles.page} data-testid="project-page">
        {back}
        {entities.error ? (
          <ReadFailed
            title={t("projects.page.readFailed")}
            detail={t("projects.common.nothingChanged", { error: said(t, entities.error) })}
            onRetry={entities.retry}
            testId="project-read-failed"
          />
        ) : !entities.counts ? (
          <p className={styles.quiet}>{t("projects.page.loading")}</p>
        ) : (
          <Panel tone="quiet" rail="none" className={styles.empty} data-testid="project-missing">
            <p className={styles.emptyTitle}>{t("projects.page.missingTitle")}</p>
            <p className={styles.quiet}>{t("projects.page.missingBody")}</p>
          </Panel>
        )}
      </div>
    );
  }
  const folders = t("projects.common.folders", { count: entity.folders.length, n: String(entity.folders.length) });
  const sessions = entities.counts?.get(entity.id);
  return (
    <div className={styles.page} data-testid="project-page">
      {back}
      <header className={styles.phead}>
        <div className={styles.ptitle}>
          <ProjectSwatch color={entity.color} large />
          <div className={styles.headText}>
            <div className={`nj-kicker ${styles.kicker}`}>
              <span className="nj-notch" aria-hidden="true" />
              {t("projects.page.kicker")}
              {" // "}
              <b>{entity.name}</b>
            </div>
            <h1 id="project-h" tabIndex={-1}>
              {entity.name}
            </h1>
          </div>
        </div>
      </header>
      <div className={styles.chips}>
        {starred && (
          <span className="nj-chip is-on">
            <Star size={13} fill="currentColor" aria-hidden="true" /> {t("projects.page.chipDefault")}
          </span>
        )}
        {entity.archived && <span className="nj-chip">{t("projects.page.chipArchived")}</span>}
        <span className="nj-chip">
          <Folder size={13} aria-hidden="true" /> {folders}
        </span>
        <span className="nj-chip">
          {sessions === undefined
            ? entities.error ? t("projects.common.countUnavailable") : t("projects.common.counting")
            : t("projects.page.sessions", { count: sessions, n: String(sessions) })}
        </span>
      </div>
      {entities.error && <CountsFailed error={entities.error} onRetry={entities.retry} />}
      <Tabs
        className={styles.tabs}
        label={t("projects.page.tabsLabel", { name: entity.name })}
        value={tab}
        onChange={choose}
        tabs={PROJECT_TABS.map((id) => ({ id, label: <TabLabel {...TAB_LABELS[id](t)} /> }))}
        panel={(id) =>
          id === "defaults" ? (
            <ProjectDefaults key={entity.id} entity={entity} onSaved={entities.reload} />
          ) : id === "playbook" ? (
            <ProjectPlaybookTab key={entity.id} entity={entity} />
          ) : id === "memory" ? (
            <ProjectMemory key={entity.id} entity={entity} />
          ) : (
            <ProjectGeneral key={entity.id} entity={entity} starred={starred} roster={entities} />
          )
        }
      />
    </div>
  );
}
