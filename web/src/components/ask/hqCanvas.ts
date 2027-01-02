/** The canvas a message to HQ carries (#3047): the open editor says how to read it, and the composer
 *  asks for it when a message is sent. Leaving it out holds while that canvas is open. */
import { useSyncExternalStore } from "react";

/** As the server's `CANVAS_MAX_BYTES`. */
export const CANVAS_MAX_BYTES = 512 * 1024;

export interface CanvasSource {
  /** The playbook's name. */
  name: () => string;
  /** The exact text that is sent: HQ's change is bound to it. */
  text: () => string;
}
export interface HqCanvas {
  /** `large`: it does not fit in a message, so it stays out. */
  state: "sent" | "left_out" | "large";
}

let source: CanvasSource | null = null;
let now: HqCanvas | null = null;
const listeners = new Set<() => void>();

function set(state: HqCanvas["state"] | null) {
  if ((now?.state ?? null) === state) return;
  now = state && { state };
  for (const l of listeners) l();
}
const fits = (text: string) => new TextEncoder().encode(text).length <= CANVAS_MAX_BYTES;

/** The editor's, while it is open. */
export function shareCanvas(from: CanvasSource): () => void {
  source = from;
  set("sent");
  return () => {
    if (source !== from) return;
    source = null;
    set(null);
  };
}

/** The canvas changed: whether it still fits. */
export function measureCanvas(): void {
  if (source && now && now.state !== "left_out") set(fits(source.text()) ? "sent" : "large");
}

export function leaveCanvasOut(out: boolean): void {
  if (!source) return;
  set(out ? "left_out" : fits(source.text()) ? "sent" : "large");
}

/** What the next message carries, or null. */
export function canvasForMessage(): { name: string; text: string } | null {
  measureCanvas();
  return source && now?.state === "sent" ? { name: source.name(), text: source.text() } : null;
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
export const useHqCanvas = (): HqCanvas | null => useSyncExternalStore(subscribe, () => now);
