/** Where an agent's window opens on the flow's canvas (#3004). */
import { expect, test } from "vitest";

import { CASCADE_STEP, MIN_SIZE } from "../overview/workspace";
import { besideRect, GAP } from "./flowWindowRect";

const BOUNDS = { w: 1200, h: 800 };
const NODE = { x: 40, y: 300, w: 200, h: 120 };

test("a window opens beside its step, inside the canvas", () => {
  const r = besideRect(NODE, 0, BOUNDS);
  expect(r.x).toBe(NODE.x + NODE.w + GAP);
  expect(r.x + r.w).toBeLessThanOrEqual(BOUNDS.w);
  expect(r.y).toBeGreaterThanOrEqual(0);
  expect(r.y + r.h).toBeLessThanOrEqual(BOUNDS.h);
});

test("a further window steps down and right, so each title bar stays in reach", () => {
  const [a, b] = [besideRect(NODE, 0, BOUNDS), besideRect(NODE, 1, BOUNDS)];
  expect(b.x - a.x).toBe(CASCADE_STEP);
  expect(b.y - a.y).toBe(CASCADE_STEP);
});

test("a step at the right edge still gets a window of a usable size inside the canvas", () => {
  const r = besideRect({ ...NODE, x: 1100 }, 0, BOUNDS);
  expect(r.w).toBeGreaterThanOrEqual(MIN_SIZE.w);
  expect(r.h).toBeGreaterThanOrEqual(MIN_SIZE.h);
  expect(r.x + r.w).toBeLessThanOrEqual(BOUNDS.w);
});
