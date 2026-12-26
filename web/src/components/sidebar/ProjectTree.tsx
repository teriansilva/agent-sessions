import { Check, ChevronRight, Crosshair } from "lucide-react";
import { useId, useState } from "react";
import { Link } from "react-router-dom";

import type { Filters } from "../../hooks/useSessionsList";
import { projectColor } from "../../lib/format";
import { projectLabel } from "../../lib/projectLabel";
import { rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import {
  addsPick,
  pickMissionProject,
  pickUnclustered,
  selectionOf,
  selectionPatch,
  toggleCluster,
  toggleProject,
  type ParentOf,
  type ScopeSelection,
} from "../../lib/scopeSelection";
import { settingsPath } from "../../routes/settingsTabs";
import styles from "./Clusters.module.css";
import type { Matched } from "./projectTreeMatch";

interface Props {
  filters: Filters;
  shown: Matched[];
  parentOf: ParentOf;
  /** Enabled and read successfully, so "Not clustered" is a meaningful count. */
  known: boolean;
  /** Session clusters are on (#1997). Off, the tree lists projects and their missions. */
  clusters: boolean;
  /** The AI endpoint is set, so HQ can group sessions. */
  configured: boolean;
  /** What the operator typed in the tag field: the tree shows only what matches it. */
  query?: string;
  onChange: (patch: Partial<Filters>) => void;
}

const count = (n: number | undefined) => (n == null ? "" : String(n));
const fold = (s: string) => s.toLocaleLowerCase();

/** Only an expanded node needs its remainder. Count every child, including hidden ones. */
function unclusteredCount({ p, clusters, missions }: Matched) {
  const grouped =
    clusters.reduce((n, c) => n + c.count, 0) +
    missions.reduce((n, m) => n + (m.by_project?.[p.id] ?? 0), 0);
  return Math.max(0, (p.count ?? 0) - grouped);
}

/** The project tree (#1997): each project with its clusters (when clusters are on), its missions
 *  and "Not clustered". Since the tag field took it over it is the field's dropdown (`ScopeTags`):
 *  it is mounted only while the field is open, and it has no "All sessions" node, because the
 *  empty field already says that (one control, one statement of the selection). A project or
 *  cluster node toggles a tag of the multiselect (`lib/scopeSelection.ts`); a mission node and
 *  "Not clustered" stay single choices. Built from the list's facets only: every count is over the
 *  same scoped set the list pages through.
 *
 *  Typing in the field narrows the tree, in the browser: a project whose name matches keeps all
 *  its nodes; otherwise it stays only for the clusters or missions that match, unfolded to show
 *  them.
 *
 *  A plain nested list of buttons, not an ARIA tree: each node is one press, the selected one is
 *  `aria-pressed`/`aria-current`, and a project's own chevron is a separate `aria-expanded`
 *  button, so it works with Tab and a screen reader's ordinary button navigation. */
export function ProjectTree({
  filters,
  shown,
  parentOf,
  known,
  clusters: clustersOn,
  configured,
  query = "",
  onChange,
}: Props) {
  const t = useT();
  const bodyId = useId();
  // Projects the operator folded or unfolded by hand. A project that holds the selection is
  // open unless it was folded explicitly.
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const sel = selectionOf(filters);
  const mission = filters.mission ?? "";
  const q = fold(query.trim());
  const hit = (text: string) => fold(text).includes(q);
  // Every pick goes through the one reducer (#2438). A project or cluster node TOGGLES its tag;
  // ADDING one clears a mission node's single choice (`addsPick`), removing one leaves it. A
  // mission node and "Not clustered" are single choices that replace the whole pick.
  const apply = (next: ScopeSelection, patch: Partial<Filters> = {}) =>
    onChange({
      ...selectionPatch(next, parentOf),
      ...(mission && addsPick(sel, next) ? { mission: "" } : {}),
      ...patch,
    });
  const pressed = (on: boolean) => (on ? "true" : "false");

  return (
    <div className={styles.tree} data-testid="project-tree">
      {clustersOn && !configured ? (
        <p className={styles.note} data-testid="cluster-tree-unconfigured">
          {rich(t("sidebar.tree.unconfigured"), [
            (s) => <Link to={settingsPath("ai-endpoint")}>{s}</Link>,
            (s) => <Link to={settingsPath("ai-clusters")}>{s}</Link>,
          ])}
        </p>
      ) : null}
      {clustersOn && configured && !known ? (
        <p className={styles.note} role="status">
          {t("sidebar.tree.unavailable")}
        </p>
      ) : null}
      {shown.length === 0 ? (
        <p className={styles.note} role="status" data-testid="project-tree-empty">
          {q ? t("sidebar.tree.noMatch", { query: query.trim() }) : t("sidebar.tree.empty")}
        </p>
      ) : null}
      <ul className={styles.nodes} aria-label={t("sidebar.tree.label")}>
        {shown.map((group) => {
          const { p, clusters: allClusters, missions: allMissions, nameHit } = group;
          const clusters = nameHit ? allClusters : allClusters.filter((c) => hit(c.title));
          const missions = nameHit ? allMissions : allMissions.filter((m) => hit(m.title));
          const showRest = known && nameHit;
          const projectPicked = !sel.unclustered && sel.projects.includes(p.id);
          const holdsSelection =
            sel.projects.includes(p.id) || sel.clusters.some((c) => parentOf(c) === p.id);
          // While searching, a project kept for a matching child unfolds to show it.
          const isOpen = (q && !nameHit) || (expanded[p.id] ?? holdsSelection);
          // With clusters known every project has "Not clustered"; off, only its missions. A
          // search shows "Not clustered" only under a project whose own name matches.
          const hasChildren = showRest || clusters.length > 0 || missions.length > 0;
          const childrenId = `${bodyId}-${p.id}`;
          return (
            <li key={p.id}>
              <div className={styles.projectRow}>
                {/* A project with nothing under it has no fold: a spacer keeps the swatches in line. */}
                {hasChildren ? (
                  <button
                    type="button"
                    className={styles.fold}
                    aria-expanded={isOpen}
                    aria-controls={childrenId}
                    aria-label={
                      isOpen
                        ? t("sidebar.tree.fold", { name: projectLabel(p.id, p.name) })
                        : t("sidebar.tree.unfold", { name: projectLabel(p.id, p.name) })
                    }
                    onClick={() =>
                      setExpanded((e) => ({ ...e, [p.id]: !isOpen }))
                    }
                  >
                    <ChevronRight size={12} aria-hidden="true" className={styles.chev} />
                  </button>
                ) : (
                  <span className={styles.foldSpacer} aria-hidden="true" />
                )}
                <button
                  type="button"
                  className={`${styles.node} ${styles.project}`}
                  aria-pressed={pressed(projectPicked)}
                  onClick={() => {
                    setExpanded((e) => ({ ...e, [p.id]: true }));
                    apply(toggleProject(sel, p.id, parentOf));
                  }}
                  data-testid="project-node"
                >
                  <span className={styles.tick} aria-hidden="true">
                    {projectPicked ? <Check size={11} /> : null}
                  </span>
                  <span
                    className={styles.swatch}
                    style={{ background: p.color || projectColor(p.id) }}
                    aria-hidden="true"
                  />
                  <span className={styles.name}>{projectLabel(p.id, p.name)}</span>
                  <span className={styles.count}>{count(p.count)}</span>
                </button>
              </div>
              {/* A folded project's nodes are not rendered at all, only its empty list (the chevron's
                  aria-controls target): with hundreds of projects the dropdown mounts in one frame
                  (#2449 review: opening measured ~120 ms with every folded child in the DOM). */}
              <ul id={childrenId} className={styles.children} hidden={!isOpen}>
                {isOpen ? (
                  <>
                    {clusters.map((c) => (
                      <li key={c.id}>
                        <button
                          type="button"
                          className={`${styles.node} ${styles.child}`}
                          aria-pressed={pressed(!sel.unclustered && sel.clusters.includes(c.id))}
                          onClick={() => apply(toggleCluster(sel, c.id, parentOf))}
                          data-testid="cluster-node"
                        >
                          <span className={styles.tick} aria-hidden="true">
                            {!sel.unclustered && sel.clusters.includes(c.id) ? <Check size={11} /> : null}
                          </span>
                          <span className={styles.bullet} aria-hidden="true" />
                          <span className={styles.name}>{c.title}</span>
                          {c.kept ? (
                            <span className={styles.kept} title={t("sidebar.tree.keptTitle")}>
                              {t("sidebar.tree.kept")}
                            </span>
                          ) : null}
                          <span className={styles.count}>{c.count}</span>
                        </button>
                      </li>
                    ))}
                    {missions.map((m) => (
                      <li key={m.id}>
                        <button
                          type="button"
                          className={`${styles.node} ${styles.child}`}
                          aria-current={
                            mission === m.id &&
                            !sel.unclustered &&
                            !sel.clusters.length &&
                            sel.projects.length === 1 &&
                            sel.projects[0] === p.id
                              ? "true"
                              : undefined
                          }
                          onClick={() => apply(pickMissionProject(p.id), { mission: m.id })}
                          data-testid="cluster-mission-node"
                        >
                          <Crosshair size={10} aria-hidden="true" className={styles.missionMark} />
                          <span className={styles.name}>
                            <span className={styles.kind}>{t("sidebar.tree.mission")}</span>
                            {" · "}
                            {m.title}
                          </span>
                          <span className={styles.count}>{m.by_project?.[p.id]}</span>
                        </button>
                      </li>
                    ))}
                    {showRest ? (
                      <li>
                        <button
                          type="button"
                          className={`${styles.node} ${styles.child}`}
                          aria-current={
                            sel.unclustered && sel.projects[0] === p.id ? "true" : undefined
                          }
                          onClick={() => apply(pickUnclustered(p.id), { mission: "" })}
                          data-testid="cluster-none-node"
                        >
                          <span className={`${styles.bullet} ${styles.bulletOpen}`} aria-hidden="true" />
                          <span className={styles.name}>{t("sidebar.tree.notClustered")}</span>
                          <span className={styles.count}>{unclusteredCount(group)}</span>
                        </button>
                      </li>
                    ) : null}
                    {!q && known && configured && clusters.length === 0 && missions.length === 0 ? (
                      <li className={styles.note}>
                        {t("sidebar.tree.needsTwo")}
                      </li>
                    ) : null}
                  </>
                ) : null}
              </ul>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
