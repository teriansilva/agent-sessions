/** The line from the bell to the toast stack (#2764): an elbow into the first card's side when the
 *  bell sits right of the stack, straight down into its top edge otherwise. Decoration only: hidden
 *  from assistive technology, never in the way of a click, and not drawn when no bell is on screen.
 *
 *  Measured from the live rects, so it follows a resize, a rotation and a stack that grows. The
 *  same measurement tells a leaving toast where the bell is (`--bell-dx` / `--bell-dy`). */
import { type RefObject, useEffect, useState } from "react";

import styles from "./ToastHost.module.css";

interface Lead {
  x: number;
  y: number;
  path: string;
}

/** Where the elbow meets the first card, below its top edge. */
const ELBOW_Y = 22;

export function ToastLead({ stackRef, cards }: { stackRef: RefObject<HTMLDivElement | null>; cards: number }) {
  const [lead, setLead] = useState<Lead | null>(null);
  useEffect(() => {
    const stack = stackRef.current;
    if (!stack || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const bell = document.querySelector("[data-bell-button]")?.getBoundingClientRect();
      const s = stack.getBoundingClientRect();
      if (!bell || !bell.width || bell.right > window.innerWidth + 1 || bell.top < 0 || !s.height) {
        setLead(null);
        return;
      }
      const x = bell.left + bell.width / 2;
      const y = bell.bottom + 3;
      const elbow = x > s.right - 24;
      const path = elbow ? `M${x} ${y} V${s.top + ELBOW_Y} H${s.right}` : `M${x} ${y} V${s.top}`;
      stack.style.setProperty("--bell-dx", `${x - (s.left + s.width / 2)}px`);
      stack.style.setProperty("--bell-dy", `${bell.top - s.top}px`);
      setLead((old) => (old?.path === path ? old : { x, y, path }));
    };
    const ro = new ResizeObserver(measure); // it also reports once on observe
    ro.observe(stack);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [stackRef, cards]);
  if (!lead || !cards) return null;
  return (
    <svg className={styles.lead} aria-hidden="true" data-testid="toast-lead">
      <path d={lead.path} />
      <circle cx={lead.x} cy={lead.y} r={3.5} />
    </svg>
  );
}
