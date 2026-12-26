import { type RefObject, useCallback, useEffect, useRef } from "react";

/** At most one report per poll (#2866). */
export const SEEN_EVERY_MS = 3_000;

/** A room's messages: the direct children of the scroller. */
const ROOM_ROWS = ":scope > [data-seq]";
/** A session's exchanges, wherever they are grouped. */
export const SESSION_ROWS = "[data-seq]";

/** The newest message whose end is on screen. 0: none is. In a session a row is the message with
 *  what the agent did about it, and `data-message` is the message: reading on in a long answer has
 *  passed the message above it. */
export function newestOnScreen(root: HTMLElement, rowsAt = ROOM_ROWS): number {
  const box = root.getBoundingClientRect();
  const top = Math.max(box.top, 0);
  const bottom = Math.min(box.bottom, window.innerHeight) + 1;
  const rows = root.querySelectorAll<HTMLElement>(rowsAt);
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i].getBoundingClientRect();
    const end = (rows[i].querySelector("[data-message]") ?? rows[i]).getBoundingClientRect().bottom;
    if (r.height > 0 && end <= bottom && r.bottom > top) return Number(rows[i].dataset.seq) || 0;
  }
  return 0;
}

/** Something lies over the conversation: a dialog, a sheet, another window. */
function covered(root: HTMLElement): boolean {
  const box = root.getBoundingClientRect();
  const x = (Math.max(box.left, 0) + Math.min(box.right, window.innerWidth)) / 2;
  const y = (Math.max(box.top, 0) + Math.min(box.bottom, window.innerHeight)) / 2;
  const top = document.elementFromPoint?.(x, y); // jsdom has none
  return !!top && !root.contains(top);
}

/** Tell the server how far this reader has read (#2866): the newest message on screen, only while
 *  the page is visible and nothing covers the conversation, only when it moved, and at most once
 *  per `SEEN_EVERY_MS`. A message that was only fetched never counts. A report that failed is
 *  made again by the next check. `reader` is who reads: another one (a visitor who changed their
 *  name), or another `report`, is told from the start, and a late answer to the one before says
 *  nothing about them. Imports nothing of the app: the public viewer uses it too. */
export function useSeen(
  root: RefObject<HTMLElement | null>,
  count: number,
  report: ((seq: number) => Promise<unknown>) | null,
  reader = "",
  rowsAt?: string,
): void {
  const told = useRef(0);
  const last = useRef(-Infinity);
  const busy = useRef(false);
  const later = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const send = useRef(report);
  const turn = useRef(0);
  useEffect(() => {
    send.current = report;
    told.current = 0;
    turn.current++;
  }, [report, reader]);

  const check = useCallback(() => {
    if (busy.current || later.current !== undefined) return;
    const wait = last.current + SEEN_EVERY_MS - performance.now();
    later.current = setTimeout(
      () => {
        later.current = undefined;
        const el = root.current;
        const tell = send.current;
        if (!el || !tell || document.hidden || covered(el)) return;
        const seq = newestOnScreen(el, rowsAt);
        if (seq <= told.current) return;
        busy.current = true;
        last.current = performance.now();
        const mine = turn.current;
        tell(seq)
          .then(
            () => {
              if (turn.current === mine) told.current = Math.max(told.current, seq);
            },
            () => undefined, // the next check reports it again
          )
          .finally(() => {
            busy.current = false;
          });
      },
      // Never at once: the page scrolls to a new message after it is drawn.
      Math.max(150, wait),
    );
  }, [root, rowsAt]);

  const on = report !== null;
  useEffect(() => {
    if (on) check();
  }, [on, count, check]);
  useEffect(() => {
    if (!on) return;
    const timer = window.setInterval(check, SEEN_EVERY_MS);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("scroll", check, { capture: true, passive: true });
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("scroll", check, { capture: true });
      clearTimeout(later.current);
      later.current = undefined;
    };
  }, [on, check]);
}
