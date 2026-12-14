import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { MIN_SIZE } from "../components/overview/workspace";
import {
  clampW,
  DEFAULT_W,
  HARD_MAX_W,
  maxSidebarW,
  MIN_W,
  PANE_KEEP_W,
  RAIL_MAX_W,
  RAIL_MIN_W,
  railW,
  readStoredW,
  WIDTH_KEY,
} from "./sidebarWidth";

function setViewport(w: number): void {
  Object.defineProperty(window, "innerWidth", {
    value: w,
    configurable: true,
    writable: true,
  });
}

// #507: the desktop sidebar width is persisted device-local and clamped to a viewport-aware
// range so a wide saved value can't crowd the pane on a smaller window.
describe("sidebarWidth (#507)", () => {
  beforeEach(() => {
    localStorage.clear();
    setViewport(1400);
  });
  afterEach(() => localStorage.clear());

  test("maxSidebarW is viewport-aware and hard-capped at 560", () => {
    setViewport(1400); // 1400 − 360 = 1040 → capped to 560
    expect(maxSidebarW()).toBe(560);
    setViewport(800); // 800 − 360 = 440 (below cap)
    expect(maxSidebarW()).toBe(440);
    setViewport(500); // 500 − 360 = 140 → below MIN → MIN_W
    expect(maxSidebarW()).toBe(MIN_W);
  });

  test("clampW clamps to [MIN_W, maxSidebarW] and rounds to a pixel", () => {
    setViewport(1400);
    expect(clampW(100)).toBe(MIN_W);
    expect(clampW(9999)).toBe(560);
    expect(clampW(321.6)).toBe(322);
  });

  test("readStoredW returns the default when unset", () => {
    expect(readStoredW()).toBe(DEFAULT_W);
  });

  test("readStoredW returns the persisted width, clamped to the current viewport", () => {
    localStorage.setItem(WIDTH_KEY, "420");
    setViewport(1400);
    expect(readStoredW()).toBe(420);
    // A width saved on a wide monitor is clamped down on a narrow window (700 − 360 = 340).
    setViewport(700);
    expect(readStoredW()).toBe(340);
  });

  test("readStoredW ignores a garbage / non-positive stored value", () => {
    localStorage.setItem(WIDTH_KEY, "not-a-number");
    expect(readStoredW()).toBe(DEFAULT_W);
    localStorage.setItem(WIDTH_KEY, "-50");
    expect(readStoredW()).toBe(DEFAULT_W);
  });
});

// #2611: HQ's rail is the deck's right-hand column. Its width is ONE number — the panel's width
// and the shell's reservation for it — and the session list yields before either the map's
// windows or the rail's chat column do.
describe("the HQ rail (#2611)", () => {
  test("railW is the panel's designed width when the pane keeps its floor", () => {
    // 1400 − 240 − 600 = 560, over the cap.
    expect(railW(1400, 240)).toBe(RAIL_MAX_W);
  });

  test("railW yields before the map loses its windows, never below its own floor", () => {
    // Beside a list that has not yielded yet: 1280 − 320 − 600 = 360. A 440px rail here would
    // leave the map under `MIN_SIZE.w`, and every "open in map" would fall back to full screen
    // while HQ is open — the dock must not cost the map its windows.
    expect(railW(1280, DEFAULT_W)).toBe(360);
    // Below the width where even the floor fits, the rail stops at its own floor and the map
    // falls back to full screen: the recorded narrow-desktop trade-off.
    expect(railW(1024, DEFAULT_W)).toBe(RAIL_MIN_W);
    expect(railW(400, DEFAULT_W)).toBe(RAIL_MIN_W);
  });

  test("the pane's kept width still holds a map window at its floor", () => {
    // `PANE_KEEP_W` counts the pane's COLUMN (its 6px + 12px margins included).
    expect(PANE_KEEP_W - 18).toBeGreaterThanOrEqual(MIN_SIZE.w);
  });

  test("the list yields first: at its rail-aware max the rail keeps its width and the pane its floor", () => {
    for (const vw of [1200, 1280, 1360, 1440, 1920]) {
      setViewport(vw);
      const list = maxSidebarW(true);
      const rail = railW(vw, list);
      expect(vw - list - rail).toBeGreaterThanOrEqual(PANE_KEEP_W);
      // The chat column is the LAST thing to shrink: at 1280 and above a yielded list always
      // leaves it its designed width.
      if (vw >= 1280) expect(rail).toBe(RAIL_MAX_W);
    }
  });

  test("maxSidebarW / clampW make room for the rail only while it is up", () => {
    setViewport(1400);
    expect(maxSidebarW()).toBe(HARD_MAX_W); // 1400 − 360, capped
    expect(maxSidebarW(true)).toBe(360); // …minus the map's floor and the rail's width
    expect(clampW(9999, true)).toBe(360);
    expect(clampW(9999)).toBe(HARD_MAX_W);
    // With the rail down the list is bounded exactly as it always was.
    expect(maxSidebarW(false)).toBe(HARD_MAX_W);
  });
});
