import { ChevronRight } from "lucide-react";
import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import {
  DEFAULT_ORIGIN,
  offersOrigin,
  originChoice,
  scopeOf,
  scopePatch,
  type Filters,
  type OriginFilter,
  type SessionScope,
} from "../../hooks/useSessionsList";
import {
  forMission,
  isEmptySelection,
  parentLookup,
  selectionOf,
  selectionPatch,
} from "../../lib/scopeSelection";
import { useT } from "../../lib/i18n/useT";
import type {
  ProjectRef,
  SessionClusterFacet,
  SessionOriginCounts,
  SessionRefFacet,
  SessionTagFacet,
} from "../../types/api";
import { clusterName, clusterProjectName, projectName } from "./scopeNames";
import { agentPatch, agentValue, groupsOf, roomOptions } from "./agentFilter";
import styles from "./Filters.module.css";

interface Props {
  filters: Filters;
  facets: {
    projects: ProjectRef[];
    engines: string[];
    missions?: { id: string; title: string; count: number }[];
    no_mission?: number;
    clusters?: SessionClusterFacet[];
    tags?: SessionTagFacet[];
    origins?: SessionOriginCounts;
    rooms?: SessionRefFacet[];
    specialists?: SessionRefFacet[];
    runtimes?: Record<string, number>;
  };
  /** The server could not apply a mission filter (#948). */
  missionFilterUnavailable?: boolean;
  /** The room store was unreadable: the room / specialist choice could not be applied. */
  roomFilterUnavailable?: boolean;
  onChange: (patch: Partial<Filters>) => void;
  onClear: () => void;
  /** How many sessions peers share with this instance (#2198): the Shared tab's count, never
   *  the number its search matches. The tab is offered while this is above 0, and while the
   *  Shared scope is selected. */
  sharedCount?: number;
  /** The project/cluster tag field (`ScopeTags`, its dropdown is the project tree): THE project
   *  filter, inside this fold (#2187). */
  children?: ReactNode;
}

/** Device-local: whether the filter block is open. Like the map workspace (`windowStore.ts`), a
 *  layout choice for THIS screen, so it never goes through `/api/prefs` — a phone can keep it
 *  folded while a desktop keeps it open. */
export const FILTERS_OPEN_KEY = "tr-sidebar-filters-open";

function readOpen(): boolean {
  try {
    return localStorage.getItem(FILTERS_OPEN_KEY) !== "0";
  } catch {
    return true;
  }
}

type T = ReturnType<typeof useT>;

const ORIGINS: OriginFilter[] = ["operator", "automation", "all"];
const ORIGIN_LABEL: Record<OriginFilter, (t: T) => string> = {
  operator: (t) => t("sidebar.filters.origin.operator"),
  automation: (t) => t("sidebar.filters.origin.automation"),
  all: (t) => t("sidebar.filters.origin.all"),
};
const ORIGIN_TITLE: Record<OriginFilter, (t: T) => string> = {
  operator: (t) => t("sidebar.filters.origin.operatorTitle"),
  automation: (t) => t("sidebar.filters.origin.automationTitle"),
  all: (t) => t("sidebar.filters.origin.allTitle"),
};

const TAB_LABEL: Record<SessionScope, (t: T) => string> = {
  active: (t) => t("sidebar.filters.tab.active"),
  archived: (t) => t("sidebar.filters.tab.archived"),
  shared: (t) => t("sidebar.filters.tab.shared"),
};

/** The scope the tag field, the tree or the mission dropdown narrows the list to, by name (#2187,
 *  #2438): the picks ("Sophia, Shadow pilot"), "project › Not clustered", and "› mission". Empty
 *  for all sessions. Never empty while a scope filter is set, so the folded header cannot hide one;
 *  the chip ellipsizes. */
function scopeLabel(filters: Filters, facets: Props["facets"], t: T): string {
  const sel = selectionOf(filters);
  const mission = filters.mission ?? "";
  const picks = sel.unclustered
    ? [
        [sel.projects[0] ? projectName(facets, sel.projects[0]) : "", t("sidebar.filters.notClustered")]
          .filter(Boolean)
          .join(" › "),
      ]
    : [
        ...sel.projects.map((id) => projectName(facets, id)),
        ...sel.clusters.map((id) =>
          [clusterProjectName(facets, id), clusterName(facets, id)].filter(Boolean).join(" › "),
        ),
      ];
  const leaf =
    mission === "none"
      ? t("sidebar.filters.noMission")
      : mission
        ? (facets.missions?.find((m) => m.id === mission)?.title ?? t("sidebar.filters.mission"))
        : "";
  return [picks.join(", "), leaf].filter(Boolean).join(" › ");
}

/** What the folded header says is in force, so a collapsed block can never hide a filter that is
 *  quietly narrowing the list. The scope has its own chip; this is Active/Archived/Shared and how
 *  many of search, agent, room and tag are set — "+N" beside a scope chip, "N filters" without one. In the
 *  Shared scope (#2198) only its own search counts: the local filters are not in force there. */
function summary(filters: Filters, scoped: boolean, t: T): string {
  const tab = scopeOf(filters);
  const n = (
    tab === "shared"
      ? [filters.sharedQ]
      : [filters.q, agentValue(filters), filters.room, filters.tag, originChoice(filters) !== DEFAULT_ORIGIN]
  ).filter(Boolean).length;
  const parts = [TAB_LABEL[tab](t)];
  if (n) parts.push(scoped ? `+${n}` : t("sidebar.filters.count", { count: n, n: String(n) }));
  return parts.join(" · ");
}

/** Search, the agent, mission and tag dropdowns (server facets), Active/Archived/Shared and the project
 *  tree, behind ONE collapsible "Filters" header (#1069 follow-up: on a phone the open block took a
 *  third of the drawer). The tree is the project filter, so there is no project dropdown and no
 *  second fold for it (#2187). Open by default; the operator's choice is remembered per device.
 *  The controls stay MOUNTED while folded (`hidden`), so folding never drops a half-typed search.
 *
 *  **The Shared tab (#2198)** lists what peers share with this instance. It is offered while a
 *  session is shared, and while it is selected. Search is its only filter, with its own value
 *  (`sharedQ`) and its own Clear, which clears that value and nothing else. The agent and mission
 *  dropdowns and the project tree are not shown there: they filter this instance's own sessions,
 *  keep their values, and apply again on Active or Archived. */
export function FiltersBar({
  filters,
  facets,
  onChange,
  onClear,
  missionFilterUnavailable,
  roomFilterUnavailable,
  sharedCount = 0,
  children,
}: Props) {
  const t = useT();
  const mission = filters.mission ?? "";
  const tab = scopeOf(filters);
  const shared = tab === "shared";
  const sharedQ = filters.sharedQ ?? "";
  const tag = filters.tag ?? "";
  const tags = facets.tags ?? [];
  const origin = originChoice(filters);
  const agentGroups = groupsOf(facets, filters);
  const rooms = roomOptions(facets.rooms, filters.room);
  const hasFilter = shared
    ? !!sharedQ
    : !!(
        filters.q ||
        !isEmptySelection(selectionOf(filters)) ||
        agentValue(filters) ||
        filters.room ||
        mission ||
        tag ||
        origin !== DEFAULT_ORIGIN
      );
  const originRefs = useRef<Partial<Record<OriginFilter, HTMLButtonElement | null>>>({});
  const pickOrigin = (next: OriginFilter) => {
    if (next !== origin) onChange({ origin: next });
    originRefs.current[next]?.focus();
  };
  // A radio group's keys: arrows move AND select (wrapping), Home and End jump.
  const onOriginKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const i = ORIGINS.indexOf(origin);
    const next =
      e.key === "ArrowRight" || e.key === "ArrowDown"
        ? ORIGINS[(i + 1) % ORIGINS.length]
        : e.key === "ArrowLeft" || e.key === "ArrowUp"
          ? ORIGINS[(i - 1 + ORIGINS.length) % ORIGINS.length]
          : e.key === "Home"
            ? ORIGINS[0]
            : e.key === "End"
              ? ORIGINS[ORIGINS.length - 1]
              : null;
    if (!next) return;
    e.preventDefault();
    pickOrigin(next);
  };
  const originCounts = facets.origins;
  const originCount = (o: OriginFilter): number | null =>
    originCounts == null
      ? null
      : o === "all"
        ? originCounts.operator + originCounts.automation
        : originCounts[o];
  const captionId = useId();
  // The project / cluster / mission chip names a filter of the LOCAL list: not in force on Shared.
  const scope = shared ? "" : scopeLabel(filters, facets, t);
  const tabs: SessionScope[] =
    sharedCount > 0 || shared ? ["active", "archived", "shared"] : ["active", "archived"];
  const tabRefs = useRef<Partial<Record<SessionScope, HTMLButtonElement | null>>>({});
  // Selecting a tab also focuses it. A tab that is offered only while selected (Shared at a
  // count of 0) leaves the DOM when the operator leaves it, and focus must not be lost with it.
  const select = (next: SessionScope) => {
    if (next !== tab) onChange(scopePatch(next));
    tabRefs.current[next]?.focus();
  };
  // The tablist's keys (WAI-ARIA tabs, selection follows focus): arrows wrap, Home and End jump.
  const onTabKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const i = tabs.indexOf(tab);
    const next =
      e.key === "ArrowRight"
        ? tabs[(i + 1) % tabs.length]
        : e.key === "ArrowLeft"
          ? tabs[(i - 1 + tabs.length) % tabs.length]
          : e.key === "Home"
            ? tabs[0]
            : e.key === "End"
              ? tabs[tabs.length - 1]
              : null;
    if (!next) return;
    e.preventDefault();
    select(next);
  };
  const [open, setOpen] = useState(readOpen);
  const bodyId = useId();
  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(FILTERS_OPEN_KEY, next ? "1" : "0");
    } catch {
      /* private mode: the choice lasts for this page only */
    }
  };
  return (
    <div className={styles.bar}>
      <button
        type="button"
        className={styles.toggle}
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={toggle}
        data-testid="filters-toggle"
      >
        <ChevronRight size={14} aria-hidden="true" className={styles.chev} />
        <span>{t("sidebar.filters.toggle")}</span>
        {scope ? (
          <small
            className={`${styles.summaryOn} ${styles.scope}`}
            title={scope}
            data-testid="filters-scope"
          >
            {scope}
          </small>
        ) : null}
        <small className={hasFilter && !scope ? styles.summaryOn : undefined}>
          {summary(filters, !!scope, t)}
        </small>
      </button>
      {/* The fold expands (#1568): `.body` is a one-row grid whose row grows 0fr → 1fr, so the
          height eases on ONE container and `.bodyInner` clips while it does. `hidden` stays the
          state (the controls stay mounted, and leave the tab order while folded). */}
      <div id={bodyId} className={styles.body} hidden={!open}>
        <div className={styles.bodyInner}>
          {/* CLEAR rides the search row (#2187): the search is the one wide field, so the
              dropdown row below keeps room for both dropdowns in a 300px sidebar. */}
          {shared ? (
            // The Shared tab's own search (#2198): its own value, and a Clear that touches only
            // it — never `onClear`, which resets the local list's whole model.
            <div className={styles.searchRow}>
              <input
                className={styles.search}
                type="search"
                placeholder={t("sidebar.filters.sharedPlaceholder")}
                aria-label={t("sidebar.filters.sharedLabel")}
                value={sharedQ}
                onChange={(e) => onChange({ sharedQ: e.target.value })}
              />
              {sharedQ && (
                <button
                  type="button"
                  className={styles.clear}
                  onClick={() => onChange({ sharedQ: "" })}
                  aria-label={t("sidebar.filters.clearSearch")}
                >
                  {t("sidebar.filters.clear")}
                </button>
              )}
            </div>
          ) : (
            <div className={styles.searchRow}>
              <input
                className={styles.search}
                type="search"
                placeholder={t("sidebar.filters.searchPlaceholder")}
                aria-label={t("sidebar.filters.searchLabel")}
                value={filters.q}
                onChange={(e) => onChange({ q: e.target.value })}
              />
              {hasFilter && (
                <button
                  type="button"
                  className={styles.clear}
                  onClick={onClear}
                  aria-label={t("sidebar.filters.clearFilters")}
                >
                  {t("sidebar.filters.clear")}
                </button>
              )}
            </div>
          )}
          {/* Agent and mission share one row (#2187). The mission dropdown stays: the tree shows a
              mission under each project it touches, but only this reaches a mission across
              projects, and "Not in a mission". It is offered only when the server could read
              memberships (#948) — a dropdown of "no missions" would be a claim, not a fact. The
              selected value stays listed even when no session in scope carries it any more. */}
          {shared ? null : (
            <div className={styles.selects}>
              {/* One menu, three groups (#2527): Agent, Specialist, Runs as. A group with
                  one value or none is not offered, except the value that is selected. */}
              {agentGroups.length > 0 && (
                <select
                  aria-label={t("sidebar.filters.byAgent")}
                  value={agentValue(filters)}
                  onChange={(e) => onChange(agentPatch(e.target.value))}
                >
                  <option value="">{t("sidebar.filters.allAgents")}</option>
                  {agentGroups.map((g) => (
                    <optgroup key={g.label} label={g.label}>
                      {g.options.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              )}
              {facets.missions ? (
                <select
                  aria-label={t("sidebar.filters.byMission")}
                  value={mission}
                  // A session a mission holds is never in a cluster, so a mission picked here
                  // drops the cluster picks rather than intersecting with them; the project picks
                  // stay (#2438).
                  onChange={(e) =>
                    onChange({
                      mission: e.target.value,
                      ...selectionPatch(
                        forMission(
                          selectionOf(filters),
                          parentLookup(facets.clusters, filters.clusterParents),
                          filters.project || undefined,
                        ),
                      ),
                    })
                  }
                >
                  <option value="">{t("sidebar.filters.allMissions")}</option>
                  <option value="none">
                    {facets.no_mission != null
                      ? t("sidebar.filters.noMissionCount", { n: String(facets.no_mission) })
                      : t("sidebar.filters.noMission")}
                  </option>
                  {mission && mission !== "none" && !facets.missions.some((m) => m.id === mission) ? (
                    <option value={mission}>{t("sidebar.filters.selectedMission")}</option>
                  ) : null}
                  {facets.missions.map((m) => (
                    <option key={m.id} value={m.id}>
                      {`${m.title} (${m.count})`}
                    </option>
                  ))}
                </select>
              ) : null}
            </div>
          )}
          {/* Rooms: a room's sessions are left out of the list until a room is picked here. Its own
              menu, so it can be found, and it combines with the agent menu above. */}
          {!shared && rooms.length > 0 ? (
            <div className={styles.selects}>
              <select
                aria-label={t("sidebar.filters.byRoom")}
                value={filters.room ?? ""}
                onChange={(e) => onChange({ room: e.target.value })}
                data-testid="filter-room"
              >
                <option value="">{t("sidebar.filters.notInRoom")}</option>
                {rooms.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {/* The tag filter (#2338) gets its own row: a third select in the agent/mission row
              would truncate every label in a 300px sidebar. Offered while a session in scope has
              a tag, and while one is selected; the selected tag stays listed even when no session
              carries it any more, so the control never shows a value it does not offer. An
              option's value is the server's group key, so the stored filter is compared exactly
              and the browser never has to reproduce Python's case folding. */}
          {!shared && (tags.length > 0 || tag) ? (
            <div className={styles.selects}>
              <select
                aria-label={t("sidebar.filters.byTag")}
                value={tag}
                onChange={(e) => onChange({ tag: e.target.value })}
              >
                <option value="">{t("sidebar.filters.allTags")}</option>
                {tag && !tags.some((g) => g.key === tag) ? <option value={tag}>{tag}</option> : null}
                {tags.map((g) => (
                  <option key={g.key} value={g.key}>
                    {`${g.tag} (${g.count})`}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {/* Started by (#2437): who launched a session. "You" — the default — leaves out every
              session an automation launched; the list says how many it hides. The control filters
              this instance's own sessions, so like the agent and mission filters it is not shown
              on Shared and keeps its value there. */}
          {!shared && offersOrigin(filters, originCounts) ? (
            <>
              <div className={styles.caption} id={captionId}>
                {t("sidebar.filters.startedBy")}
              </div>
              <div
                className={`${styles.tabs} ${styles.three}`}
                role="radiogroup"
                aria-labelledby={captionId}
                data-testid="origin-filter"
              >
                {ORIGINS.map((o) => {
                  const n = originCount(o);
                  return (
                    <button
                      key={o}
                      ref={(el) => {
                        originRefs.current[o] = el;
                      }}
                      type="button"
                      role="radio"
                      aria-checked={o === origin}
                      tabIndex={o === origin ? 0 : -1}
                      className={o === origin ? styles.on : ""}
                      title={ORIGIN_TITLE[o](t)}
                      onClick={() => pickOrigin(o)}
                      onKeyDown={onOriginKey}
                      data-testid={`origin-${o}`}
                    >
                      {o === "automation" ? (
                        <span className={styles.glyph} aria-hidden="true">
                          ⟳
                        </span>
                      ) : null}
                      {ORIGIN_LABEL[o](t)}
                      {n != null ? (
                        <>
                          {" "}
                          <span className={styles.tabCount}>{n}</span>
                        </>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </>
          ) : null}
          {missionFilterUnavailable && !shared ? (
            <div className={styles.note} role="status">
              {t("sidebar.filters.missionUnavailable")}
            </div>
          ) : null}
          {roomFilterUnavailable && !shared ? (
            <div className={styles.note} role="status" data-testid="room-filter-unavailable">
              {t("sidebar.filters.roomUnavailable")}
            </div>
          ) : null}
          <div
            className={`${styles.tabs} ${tabs.length === 3 ? styles.three : ""}`}
            role="tablist"
            aria-label={t("sidebar.filters.tabs")}
          >
            {tabs.map((id) => (
              <button
                key={id}
                ref={(el) => {
                  tabRefs.current[id] = el;
                }}
                type="button"
                role="tab"
                aria-selected={id === tab}
                // Roving focus: the selected tab is the tablist's one tab stop.
                tabIndex={id === tab ? 0 : -1}
                className={id === tab ? styles.on : ""}
                onClick={() => select(id)}
                onKeyDown={onTabKey}
                data-testid={`scope-tab-${id}`}
              >
                {TAB_LABEL[id](t)}
                {id === "shared" && sharedCount > 0 ? (
                  <>
                    {/* A space for the tab's name ("Shared 3"); the flex gap draws the distance. */}{" "}
                    <span className={styles.tabCount} data-testid="shared-count">
                      {sharedCount}
                    </span>
                  </>
                ) : null}
              </button>
            ))}
          </div>
          {/* The project tree filters this instance's own sessions. On Shared it is hidden, not
              unmounted: its open branches are there again on Active or Archived (#2198). */}
          <div hidden={shared}>{children}</div>
        </div>
      </div>
    </div>
  );
}
