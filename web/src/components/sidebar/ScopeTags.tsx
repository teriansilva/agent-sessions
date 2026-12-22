import { ChevronDown, X } from "lucide-react";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import type { Filters } from "../../hooks/useSessionsList";
import { projectColor } from "../../lib/format";
import { useT } from "../../lib/i18n/useT";
import {
  addsPick,
  parentLookup,
  pickMissionProject,
  removePick,
  selectionOf,
  selectionPatch,
  toggleCluster,
  toggleProject,
  type ScopeSelection,
} from "../../lib/scopeSelection";
import { clusterName, clusterProjectName, projectName } from "./scopeNames";
import { ProjectTree } from "./ProjectTree";
import { firstMatch, groupTree, treeMatches, type TreeFacets } from "./projectTreeMatch";
import styles from "./ScopeTags.module.css";

interface Props {
  filters: Filters;
  facets: TreeFacets;
  /** Session clusters are on (#1997): clusters are offered and named. */
  clustersOn: boolean;
  /** The AI endpoint is set, so HQ can group sessions (the tree's note when it is not). */
  configured: boolean;
  /** The server could not apply the cluster filter (a store could not be read). */
  filterUnavailable?: boolean;
  onChange: (patch: Partial<Filters>) => void;
}

/** THE project/cluster filter (#2438): a tag field whose dropdown is the project tree. Every pick
 *  is a chip with its own ×; the field is the only place the selection is stated, and with no
 *  chips its placeholder says "All projects" (the chevron says it opens). Closed, the filter takes one line.
 *
 *  Pressing the field (or its chevron, or ↓ in it, or typing) opens the tree under it (`ProjectTree`), in the flow, never a
 *  sheet or an overlay: it is read while a phone's on-screen keyboard is up, and a bottom sheet
 *  would sit under it (#958/#1005). Typing narrows the tree in the browser; nothing is asked of
 *  the server until a pick changes. A pick keeps the tree open (it is a multiselect). Enter picks
 *  the first match, ↓ moves into the tree, Esc closes it, Backspace on an empty input removes the
 *  last chip; a press or a Tab outside closes it. */
export function ScopeTags({
  filters,
  facets,
  clustersOn,
  configured,
  filterUnavailable,
  onChange,
}: Props) {
  const t = useT();
  const sel = selectionOf(filters);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  // A press outside while the list is open: the blur it causes must not close the list yet.
  const pressOutside = useRef(false);
  const captionId = useId();
  const treeId = useId();
  // The last title seen per cluster: a chip keeps its name while the cluster store is unreadable.
  // Kept in state and updated during render when the facets change (React's "store information
  // from previous renders" pattern), never in a ref read while rendering.
  const [titles, setTitles] = useState<Record<string, string>>(() =>
    Object.fromEntries((facets.clusters ?? []).map((c) => [c.id, c.title])),
  );
  const [seenClusters, setSeenClusters] = useState(facets.clusters);
  if (facets.clusters !== seenClusters) {
    setSeenClusters(facets.clusters);
    if (facets.clusters) {
      const next = { ...titles };
      for (const c of facets.clusters) next[c.id] = c.title;
      setTitles(next);
    }
  }

  const parentOf = useMemo(
    () => parentLookup(facets.clusters, filters.clusterParents),
    [facets.clusters, filters.clusterParents],
  );
  const known = clustersOn && facets.clusters !== undefined;
  const groups = useMemo(() => groupTree(facets, known), [facets, known]);
  const shown = useMemo(() => (open ? treeMatches(groups, query) : []), [open, groups, query]);
  // Adding a tag clears a mission single choice, as the tree does; a removal leaves it (#2438).
  const apply = (next: ScopeSelection) =>
    onChange({
      ...selectionPatch(next, parentOf),
      ...(filters.mission && addsPick(sel, next) ? { mission: "" } : {}),
    });

  // Enter picks what the tree shows first, by the tree's own matching (`firstMatch`): the same
  // node a click on the first match would press, and the same reducer behind it.
  const pickFirst = () => {
    const m = firstMatch(shown, query);
    if (!m) return false;
    if (m.kind === "mission")
      onChange({ ...selectionPatch(pickMissionProject(m.project), parentOf), mission: m.id });
    else
      apply(
        m.kind === "project"
          ? toggleProject(sel, m.id, parentOf)
          : toggleCluster(sel, m.id, parentOf),
      );
    setQuery("");
    return true;
  };
  const remove = (id: string) => {
    apply(removePick(sel, id));
    inputRef.current?.focus();
  };

  const chips: { id: string; node: ReactNode; label: string }[] = [];
  if (sel.unclustered) {
    const name = sel.projects[0] ? projectName(facets, sel.projects[0]) : "";
    const label = name
      ? t("sidebar.scopeTags.notClusteredIn", { name })
      : t("sidebar.scopeTags.notClustered");
    chips.push({
      id: sel.projects[0] ?? "none",
      label,
      node: (
        <>
          <span className={styles.bulletOpen} aria-hidden="true" />
          <span className={styles.chipText}>
            {name ? <span className={styles.parent}>{name} › </span> : null}
            {t("sidebar.scopeTags.notClustered")}
          </span>
        </>
      ),
    });
  } else {
    for (const id of sel.projects) {
      const label = projectName(facets, id);
      chips.push({
        id,
        label,
        node: (
          <>
            <span
              className={styles.swatch}
              style={{
                background:
                  facets.projects.find((p) => p.id === id)?.color ||
                  projectColor(id),
              }}
              aria-hidden="true"
            />
            <span className={styles.chipText}>{label}</span>
          </>
        ),
      });
    }
    for (const id of sel.clusters) {
      const label = clusterName(facets, id, titles[id]);
      const parent = clusterProjectName(facets, id);
      chips.push({
        id,
        label: parent ? `${parent} › ${label}` : label,
        node: (
          <>
            <span className={styles.bullet} aria-hidden="true" />
            {/* The whole breadcrumb is ONE shrinkable label: a long project name truncates with
                the title, never pushing the × out of the chip (#2438 review). */}
            <span className={styles.chipText}>
              {parent ? (
                <span className={styles.parent}>{parent} › </span>
              ) : null}
              {label}
            </span>
          </>
        ),
      });
    }
  }

  // Closing drops what was typed: a closed field shows its chips and placeholder, never a stale
  // half-search that no longer narrows anything.
  const shut = () => {
    setOpen(false);
    setQuery("");
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      wrapRef.current
        ?.querySelector<HTMLButtonElement>(`[id="${CSS.escape(treeId)}"] button`)
        ?.focus();
    } else if (e.key === "Enter") {
      if (open && pickFirst()) e.preventDefault();
    } else if (e.key === "Backspace" && query === "" && chips.length) {
      e.preventDefault();
      remove(chips[chips.length - 1].id);
    }
  };
  // Esc from the input or from inside the tree closes it and hands focus back to the input. It is
  // this press's only answer: on a phone the sidebar is a drawer that closes on Escape at the
  // document, and one press must not close the dropdown AND the drawer under it.
  const onWrapKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && open && !e.nativeEvent.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      shut();
      inputRef.current?.focus();
    }
  };
  // A Tab out of the field and its tree closes it; a pointer press outside is handled below.
  const onWrapBlur = (e: FocusEvent<HTMLDivElement>) => {
    const next = e.relatedTarget as Node | null;
    if (pressOutside.current) return;
    if (next && wrapRef.current?.contains(next)) return;
    // A press inside (a fold chevron, say) can blur to nothing for a moment: only a real
    // destination outside closes it.
    if (next) shut();
  };

  // The tree is in the flow, so closing it moves what is under it. A press outside (on a session
  // row, say) closing at mousedown would shift the list up before mouseup and the click would land
  // on another row. So a pointer press outside closes the tree only after its click has been
  // handled; a keyboard blur (Tab) closes it at once (`onWrapBlur`).
  useEffect(() => {
    if (!open) return;
    const close = () => {
      pressOutside.current = false;
      setOpen(false);
      setQuery("");
    };
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current?.contains(e.target as Node)) return;
      pressOutside.current = true;
      const after = () => {
        window.removeEventListener("click", after, true);
        window.removeEventListener("pointercancel", after, true);
        window.setTimeout(close, 0);
      };
      window.addEventListener("click", after, true);
      window.addEventListener("pointercancel", after, true);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [open]);
  return (
    <div
      className={styles.wrap}
      ref={wrapRef}
      data-testid="scope-tags"
      onKeyDown={onWrapKey}
      onBlur={onWrapBlur}
    >
      <div className={styles.caption} id={captionId}>
        {t("sidebar.scopeTags.caption")}
      </div>
      <div
        className={styles.field}
        role="group"
        aria-labelledby={captionId}
        data-open={open ? "true" : undefined}
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            setOpen(true);
            inputRef.current?.focus();
          }
        }}
      >
        {chips.map((c) => (
          <span key={c.id} className={styles.chip} data-testid="scope-chip">
            {c.node}
            <button
              type="button"
              className={styles.x}
              aria-label={t("sidebar.scopeTags.remove", { label: c.label })}
              onClick={() => remove(c.id)}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </span>
        ))}
        <input
          ref={inputRef}
          className={styles.input}
          type="text"
          aria-label={t("sidebar.scopeTags.find")}
          aria-controls={open ? treeId : undefined}
          placeholder={chips.length ? t("sidebar.scopeTags.add") : t("sidebar.scopeTags.allProjects")}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onClick={() => setOpen(true)}
          onKeyDown={onKey}
        />
        <button
          type="button"
          className={styles.toggle}
          aria-label={t("sidebar.scopeTags.toggle")}
          aria-expanded={open}
          aria-controls={open ? treeId : undefined}
          onClick={() => {
            if (open) shut();
            else setOpen(true);
            inputRef.current?.focus();
          }}
          data-testid="scope-toggle"
        >
          <ChevronDown size={14} aria-hidden="true" className={styles.toggleChev} />
        </button>
      </div>
      {filterUnavailable ? (
        <p className={styles.note} role="status">
          {t("sidebar.scopeTags.filterUnavailable")}
        </p>
      ) : null}
      {/* Mounted only while open: closed, the filter is the one line above. */}
      {open ? (
        <div id={treeId} className={styles.drop} role="group" aria-label={t("sidebar.scopeTags.toggle")}>
          <ProjectTree
            filters={filters}
            shown={shown}
            known={known}
            parentOf={parentOf}
            clusters={clustersOn}
            configured={configured}
            query={query}
            onChange={onChange}
          />
        </div>
      ) : null}
    </div>
  );
}
