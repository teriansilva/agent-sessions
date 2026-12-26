import { useT } from "../../lib/i18n/useT";
import filterStyles from "../sidebar/Filters.module.css";

/** The mission rail's search + project/state filters, drawn with the SESSIONS filter bar's own
 *  classes (#948 P2): one search input, then the two selects side by side with Clear beside
 *  them. The visible labels went with the old stacked layout; every control keeps its
 *  `aria-label`, which is what a screen reader and the specs address them by. The bar wrapper
 *  itself is the rail's, because the Active | Archived tabs live in the same bar. */

export interface MissionFiltersValue {
  q: string;
  project: string;
  state: string;
}
export function MissionFilters({
  value,
  onChange,
  facets,
  projectNames,
}: {
  value: MissionFiltersValue;
  onChange: (value: MissionFiltersValue) => void;
  facets: { projects: string[]; states: string[] };
  projectNames: Record<string, string>;
}) {
  const t = useT();
  const active = !!(value.q || value.project || value.state);
  const stateLabel = (s: string): string => {
    switch (s) {
      case "draft":
        return t("missions.filters.state.draft");
      case "planned":
        return t("missions.filters.state.planned");
      case "dispatching":
        return t("missions.filters.state.dispatching");
      case "running":
        return t("missions.filters.state.running");
      case "review":
        return t("missions.filters.state.review");
      case "done":
        return t("missions.filters.state.done");
      case "failed":
        return t("missions.filters.state.failed");
      case "abandoned":
        return t("missions.filters.state.abandoned");
      default:
        return s.charAt(0).toUpperCase() + s.slice(1);
    }
  };
  return (
    <>
      <input
        className={filterStyles.search}
        type="search"
        aria-label={t("missions.filters.searchAria")}
        placeholder={t("missions.filters.search")}
        value={value.q}
        onChange={(e) => onChange({ ...value, q: e.target.value })}
      />
      <div className={filterStyles.selects}>
        <select
          aria-label={t("missions.filters.projectAria")}
          value={value.project}
          onChange={(e) => onChange({ ...value, project: e.target.value })}
        >
          <option value="">{t("missions.filters.allProjects")}</option>
          {[
            ...new Set([
              ...facets.projects,
              ...(value.project ? [value.project] : []),
            ]),
          ].map((id) => (
            <option value={id} key={id}>
              {projectNames[id] || t("missions.filters.unavailableProject")}
            </option>
          ))}
        </select>
        <select
          aria-label={t("missions.filters.stateAria")}
          value={value.state}
          onChange={(e) => onChange({ ...value, state: e.target.value })}
        >
          <option value="">{t("missions.filters.allStates")}</option>
          {[
            ...new Set([
              ...facets.states,
              ...(value.state ? [value.state] : []),
            ]),
          ].map((s) => (
            <option value={s} key={s}>
              {stateLabel(s)}
            </option>
          ))}
        </select>
        {active ? (
          <button
            type="button"
            className={filterStyles.clear}
            onClick={() => onChange({ q: "", project: "", state: "" })}
            aria-label={t("missions.filters.clearAria")}
          >
            {t("missions.filters.clear")}
          </button>
        ) : null}
      </div>
    </>
  );
}
