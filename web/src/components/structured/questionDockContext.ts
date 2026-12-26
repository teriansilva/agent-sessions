/** The pinned decision dock's contexts (#2234, #2668), apart from its components for fast refresh. */
import { createContext } from "react";

/** Where the pane's dock body is in the DOM; `null` before it mounts, outside a pane, and INSIDE
 *  the dock (so a question in a docked request queue renders in place, never portals twice). */
export const QuestionDockTarget = createContext<HTMLElement | null>(null);

/** A docked item's minimise state, read by `ChoiceQuestions` for its head toggle and by the
 *  request card. One state for the whole dock (#2668): minimising shows the dock's head only. */
export const DockMinimise = createContext<{ minimised: boolean; toggle: () => void } | null>(null);

/** One thing pinned in the dock: a turn's request queue, the background requests, an async
 *  question. `count` is how many decisions it holds (the head's `DECISIONS n`). */
export interface DockItem {
  key: string;
  label: string;
  count: number;
}

/** The pane's dock registry (#2668): what is docked, which item shows, and minimise. */
export interface DockRegistry {
  items: DockItem[];
  /** The item shown; the newest when none was picked or the picked one closed. */
  active: string | null;
  minimised: boolean;
  put: (item: DockItem) => void;
  drop: (key: string) => void;
  show: (key: string) => void;
  setMinimised: (next: boolean | ((m: boolean) => boolean)) => void;
}

export const DecisionDock = createContext<DockRegistry | null>(null);
