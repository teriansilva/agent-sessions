/** Where a flow's agent window opens (#3004). Every number is inside the canvas. */
import { CASCADE_STEP, clampRect, MIN_SIZE, type Rect, type Size } from "../overview/workspace";

/** Between a step and its window. */
export const GAP = 24;

/** The inside of the canvas, which is where the layer lies. */
export const boxOf = (el: HTMLElement): Size => ({ w: el.clientWidth, h: el.clientHeight });

/** Beside the step and as large as the canvas allows; each further window a step down and right. */
export function besideRect(node: Rect, open: number, bounds: Size): Rect {
  const x = node.x + node.w + GAP;
  const step = open * CASCADE_STEP;
  return clampRect(
    {
      x: x + step,
      y: GAP / 2 + step,
      w: Math.min(760, Math.max(MIN_SIZE.w, bounds.w - x - GAP / 2)),
      h: Math.min(620, Math.max(MIN_SIZE.h, bounds.h - GAP)),
    },
    bounds,
  );
}
