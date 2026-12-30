/** What moves on a flow (#2981 P1b): a dot along the arrow that led to a step at work, and that
 *  step's edge. Both stand for a record, never for progress. They run in Full only and hold while
 *  the page is hidden or idle (`theme/motion.ts`); otherwise the edge is steady and there is no dot.
 *
 *  Web animations on `transform` and `opacity` run on the compositor and, unlike CSS loops, wake
 *  React for no `animationiteration` event. */
import { useEffect, useRef, type RefObject } from "react";
import { EdgeLabelRenderer } from "@xyflow/react";

import { ambientAllowed, onMotionChange } from "../../theme/motion";
import styles from "./flow.module.css";

const TRIP_MS = 2_400;
const SAMPLES = 32;

function useAmbient(ref: RefObject<HTMLElement | null>, frames: () => Keyframe[], key: string, hide: boolean) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let running: Animation | null = null;
    const sync = () => {
      running?.cancel();
      running = null;
      const on = ambientAllowed();
      if (hide) el.hidden = !on;
      if (on) running = el.animate(frames(), { duration: TRIP_MS, iterations: Infinity });
    };
    sync();
    const off = onMotionChange(sync);
    return () => {
      off();
      running?.cancel();
    };
    // `key` names what `frames` is made from.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}

export function HandOff({ path }: { path: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useAmbient(
    ref,
    () => {
      const line = document.createElementNS("http://www.w3.org/2000/svg", "path");
      line.setAttribute("d", path);
      const length = line.getTotalLength();
      return Array.from({ length: SAMPLES + 1 }, (_, i) => {
        const p = line.getPointAtLength((length * i) / SAMPLES);
        return { transform: `translate(${p.x}px, ${p.y}px)` };
      });
    },
    path,
    true,
  );
  return (
    <EdgeLabelRenderer>
      <span ref={ref} className={styles.dot} data-testid="flow-dot" aria-hidden="true" hidden />
    </EdgeLabelRenderer>
  );
}

export function Working() {
  const ref = useRef<HTMLSpanElement>(null);
  useAmbient(ref, () => [{ opacity: 1 }, { opacity: 0.25 }, { opacity: 1 }], "", false);
  return <span ref={ref} className={styles.working} data-testid="flow-working" aria-hidden="true" />;
}
