/** Whether an arrival toast is on screen (#2764): the bell lights up while one is, since that is
 *  where the toast comes from and goes to. */
import { useSyncExternalStore } from "react";

let showing = false;
const listeners = new Set<() => void>();

export function setToastsShowing(next: boolean): void {
  if (next === showing) return;
  showing = next;
  for (const cb of listeners) cb();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useToastsShowing(): boolean {
  return useSyncExternalStore(subscribe, () => showing);
}
