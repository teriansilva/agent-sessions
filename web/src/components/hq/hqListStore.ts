/** Whether HQ's conversation list is open (#2850). Two answers, because they are two surfaces:
 *
 *  - above 800px a sidebar, closed until the operator opens it; the choice is kept on this device;
 *  - at ≤800px a drawer over the page, opened from the top bar's list button (the shell draws it,
 *    the page draws the drawer: hence a store) and never remembered. */
import { useSyncExternalStore } from "react";

const KEY = "bl-hq-list-open";

interface State {
  docked: boolean;
  drawer: boolean;
}

function stored(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false; // storage blocked: closed, as on a first visit
  }
}

let state: State | null = null;
const readers = new Set<() => void>();

const read = (): State => (state ??= { docked: stored(), drawer: false });

function set(next: Partial<State>): void {
  state = { ...read(), ...next };
  for (const fn of readers) fn();
}

export function setHqListDocked(open: boolean): void {
  try {
    localStorage.setItem(KEY, open ? "1" : "0");
  } catch {
    /* storage blocked: it holds until a reload */
  }
  set({ docked: open });
}

export function setHqListDrawer(open: boolean): void {
  if (read().drawer !== open) set({ drawer: open });
}

export function useHqList(): State {
  return useSyncExternalStore((fn) => {
    readers.add(fn);
    return () => void readers.delete(fn);
  }, read);
}

export function resetHqListForTests(): void {
  state = null;
}
