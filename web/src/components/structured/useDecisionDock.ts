/** The pinned decision dock's registry (#2668): what is docked, which item shows, and minimise.
 *  Apart from `QuestionDock.tsx` for fast refresh. */
import { useCallback, useMemo, useReducer, useState } from "react";
import type { DockItem, DockRegistry } from "./questionDockContext";

/** A newcomer arriving this long after the dock first filled keeps the shown item in place; the
 *  ones that mount together with the first (a page load) settle on the newest. */
const SETTLE_MS = 500;

interface DockState {
  items: DockItem[];
  /** The item the operator paged to, or the one kept on screen when a newcomer arrived. */
  picked: string | null;
  /** When the dock went from empty to holding something (ms). */
  filledAt: number | null;
}
type DockAction =
  | { type: "put"; item: DockItem; now: number }
  | { type: "drop"; key: string }
  | { type: "show"; key: string };

/** The item on screen: the picked one while it is docked, else the newest. */
const shownOf = (s: DockState): string | null =>
  s.picked && s.items.some((i) => i.key === s.picked) ? s.picked : (s.items[s.items.length - 1]?.key ?? null);

function dockReducer(s: DockState, a: DockAction): DockState {
  if (a.type === "show") return s.picked === a.key ? s : { ...s, picked: a.key };
  if (a.type === "drop") {
    const items = s.items.filter((i) => i.key !== a.key);
    if (items.length === s.items.length) return s;
    return { ...s, items, filledAt: items.length ? s.filledAt : null };
  }
  const at = s.items.findIndex((i) => i.key === a.item.key);
  if (at >= 0) {
    const cur = s.items[at];
    if (cur.label === a.item.label && cur.count === a.item.count) return s;
    return { ...s, items: s.items.map((i, j) => (j === at ? a.item : i)) };
  }
  if (s.items.length === 0) return { items: [a.item], picked: null, filledAt: a.now };
  // A newcomer after the first fill keeps what the operator is looking at: it only raises the
  // count. The ones docked together with the first (a page load) settle on the newest.
  const settled = s.filledAt !== null && a.now - s.filledAt > SETTLE_MS;
  return {
    ...s,
    items: [...s.items, a.item],
    picked: settled && s.picked === null ? shownOf(s) : s.picked,
  };
}

/** The pane's dock state. */
export function useDecisionDock(): DockRegistry {
  const [state, dispatch] = useReducer(dockReducer, { items: [], picked: null, filledAt: null });
  const [minimised, setMinimised] = useState(false);
  const put = useCallback((item: DockItem) => dispatch({ type: "put", item, now: Date.now() }), []);
  const drop = useCallback((key: string) => dispatch({ type: "drop", key }), []);
  const show = useCallback((key: string) => dispatch({ type: "show", key }), []);
  const active = shownOf(state);
  const { items } = state;
  return useMemo(
    () => ({ items, active, minimised, put, drop, show, setMinimised }),
    [items, active, minimised, put, drop, show],
  );
}
