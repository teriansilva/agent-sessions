import { useCallback, useEffect, useRef, useState } from "react";

/** How many of `total` rows to draw: a first screenful, then more each time the reader comes near
 *  the end (#3008). A library may hold thousands of cards, and drawing them all takes seconds.
 *  `resetKey` names the list (its search and filter); another list starts from the top. `atLeast`
 *  keeps a row that must be there drawn. Put `nearEnd` on the row `n - EARLY`.
 *
 *  Where IntersectionObserver does not exist (jsdom) everything is drawn, as in `useNear`. */
export const STEP = 60;
export const EARLY = 15;

export function useGrowing(total: number, resetKey: string, atLeast = 0) {
  const all = typeof IntersectionObserver === "undefined";
  const [grown, setGrown] = useState({ key: resetKey, n: STEP });
  const count = grown.key === resetKey ? grown.n : STEP;
  const n = all ? total : Math.min(total, Math.max(count, atLeast));
  const io = useRef<IntersectionObserver | null>(null);
  useEffect(() => () => io.current?.disconnect(), []);
  const nearEnd = useCallback(
    (el: Element | null) => {
      io.current?.disconnect();
      io.current = null;
      if (!el || all || n >= total) return;
      io.current = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) setGrown({ key: resetKey, n: n + STEP });
      });
      io.current.observe(el);
      // The End key or a dragged scrollbar can jump past `el`; the last row is then in view.
      const last = el.parentElement?.lastElementChild;
      if (last && last !== el) io.current.observe(last);
    },
    [all, n, total, resetKey],
  );
  return { n, markAt: Math.max(0, n - EARLY), nearEnd };
}
