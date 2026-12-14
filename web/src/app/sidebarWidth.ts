/** Desktop sidebar width helpers (#507), and the HQ rail's width beside it (#2611).
 *
 *  Extracted from the App shell so the clamp / persistence logic is unit-testable on its own.
 *  The sidebar width is device-local (localStorage, like the sidebar-collapse flag) and surfaced
 *  to the grid as the `--sidebar-w` CSS variable. The upper bound is viewport-aware so a width
 *  saved on a wide monitor can't crowd the pane after moving to a narrow window.
 *
 *  The HQ rail (#2611) is the right-hand column HQ's panel docks into while it is open. It is
 *  not resizable — `railW()` is its width, published as `--hq-rail-w`, which is BOTH the panel's
 *  width and the reservation the shell makes for it, so the two can never disagree. It yields
 *  before the pane drops under PANE_MIN, down to its own floor. */
export const WIDTH_KEY = "tr-sidebar-w";
export const DEFAULT_W = 320;
export const MIN_W = 220;
export const PANE_MIN = 360; // keep at least this much for the terminal/pane column
export const HARD_MAX_W = 560;
export const WIDTH_STEP = 16; // arrow-key nudge
/** The HQ rail's own width range (#2611): its designed 440px when there is room, never narrower
 *  than this before the pane is the one that gives way. */
export const RAIL_MIN_W = 280;
export const RAIL_MAX_W = 440;
/** How much of the routed pane the rail leaves alone (#2611).
 *
 *  Not the terminal's `PANE_MIN`: the map's WINDOW floor (`MIN_SIZE.w`, 560px) plus the pane's own
 *  horizontal margins (6px left, 12px right) and a little slack. Docking HQ must never cost the
 *  map its windows — a 440px rail at a 1280px window would otherwise leave the map at ~480px,
 *  under `canHostWindow`'s floor, and every "open in map" would fall back to full screen while HQ
 *  is open. `sidebarWidth.test.ts` pins it against `MIN_SIZE.w`. */
export const PANE_KEEP_W = 600;

/** The HQ rail's width at this viewport, beside a session list of `sidebarW` (#2611).
 *
 *  `RAIL_MAX_W` when the pane keeps `PANE_KEEP_W` beside the list as it stands; below that the
 *  rail is the one that shrinks (the list's own clamp is `maxSidebarW(rail)`), never past its
 *  floor. */
export function railW(vw: number, sidebarW: number): number {
  return Math.max(RAIL_MIN_W, Math.min(RAIL_MAX_W, vw - sidebarW - PANE_KEEP_W));
}

/** Upper bound on the sidebar width — viewport-aware (never crowd the pane below PANE_MIN),
 *  hard-capped at HARD_MAX_W. Falls back to the hard cap when window isn't measurable yet.
 *
 *  While the HQ rail is up (#2611) the SESSION LIST is the one that yields: the pane keeps
 *  `PANE_KEEP_W` (the map's windows) and the rail its designed `RAIL_MAX_W` (its chat column),
 *  and the list gives way down to its own MIN_W. With the rail down nothing here changed. */
export function maxSidebarW(railUp = false): number {
  const vw = typeof window !== "undefined" ? window.innerWidth : 0;
  const keep = railUp ? PANE_KEEP_W + RAIL_MAX_W : PANE_MIN;
  return vw > 0
    ? Math.max(MIN_W, Math.min(HARD_MAX_W, vw - keep))
    : HARD_MAX_W;
}

/** Clamp a candidate width to [MIN_W, maxSidebarW(railUp)] and round to a whole pixel. */
export function clampW(w: number, railUp = false): number {
  return Math.max(MIN_W, Math.min(maxSidebarW(railUp), Math.round(w)));
}

/** The persisted width (clamped to the current viewport), or the default when unset/invalid. */
export function readStoredW(): number {
  const v = Number(localStorage.getItem(WIDTH_KEY));
  return Number.isFinite(v) && v > 0 ? clampW(v) : DEFAULT_W;
}
