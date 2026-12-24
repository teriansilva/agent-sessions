import { afterEach, expect, test } from "vitest";

import type { PulseNotification } from "../../types/api";
import { countByPriority, isDecisionRow, planArrivals, staysLonger } from "./toastModel";
import { SEEN_CAP, seenKey, seenSet } from "./toastSeen";

const row = (id: string, over: Partial<PulseNotification> = {}) =>
  ({ id, ts: Number(id.replace(/\D/g, "")) || 1, read: false, title: id, project: "", reason: "", session_id: "", engine: "", action_id: "", ...over }) as PulseNotification;
const none = { has: () => false };

afterEach(() => localStorage.clear());

test("the first read never toasts a row; it sums them up, decisions first", () => {
  const plan = planArrivals([row("a1", { needs_you: true }), row("b2"), row("c3", { read: true })], none, true, 2);
  expect(plan.show).toEqual([]);
  expect(plan.summary).toEqual(["b2", "a1"]); // unread only, newest first
  expect(plan.seen.sort()).toEqual(["a1", "b2", "c3"]);
});

test("counts go by the bell's priorities; a decision or an Act now row stays longer (#2764)", () => {
  const rows = [row("a1", { priority: "act" }), row("b2", { priority: "problem" }), row("c3"), row("d4", { priority: "info" })];
  expect(countByPriority(rows)).toEqual({ act: 1, problem: 1, info: 2 }); // an older server's row is Info
  expect(rows.map(staysLonger)).toEqual([true, false, false, false]);
  expect(staysLonger(row("e5", { needs_you: true }))).toBe(true);
});

test("later reads toast the newest unread rows up to the free slots; the rest are counted, never queued", () => {
  const plan = planArrivals([row("a1"), row("b3"), row("c2")], none, false, 2);
  expect(plan.show.map((n) => n.id)).toEqual(["b3", "c2"]);
  expect(plan.overflow).toEqual(["a1"]);
  // Counted is seen: the next read doesn't bring it back.
  expect(plan.seen.sort()).toEqual(["a1", "b3", "c2"]);
  const again = planArrivals([row("a1"), row("b3"), row("c2")], { has: (id) => plan.seen.includes(id) }, false, 2);
  expect(again).toEqual({ summary: [], show: [], overflow: [], seen: [] });
});

test("a read row is seen without a toast; nothing on an empty or already-seen read", () => {
  expect(planArrivals([row("a1", { read: true })], none, false, 2)).toMatchObject({ show: [], seen: ["a1"] });
  expect(planArrivals([], none, true, 2).summary).toEqual([]);
});

const PEER = "a".repeat(32);
const GRANT = "g".repeat(20);

test("a paired instance's decision and an escalation count as decisions", () => {
  expect(isDecisionRow(row("x", { action_id: `peer-remote-decision:${PEER}:${GRANT}` }))).toBe(true);
  expect(isDecisionRow(row("y", { escalation: true }))).toBe(true);
  expect(isDecisionRow(row("z", { action_id: `peer-remote-note:${PEER}:${GRANT}` }))).toBe(false);
});

test("the seen set survives a reload, is scoped to origin and username, and keeps the newest 500", () => {
  const s = seenSet("https://a.test", "op");
  s.add(["r1", "r2"]);
  expect(seenSet("https://a.test", "op").has("r1")).toBe(true);
  expect(seenSet("https://a.test", "other").has("r1")).toBe(false);
  expect(seenSet("https://b.test", "op").has("r1")).toBe(false);
  s.add(Array.from({ length: SEEN_CAP }, (_, i) => `n${i}`));
  const back = seenSet("https://a.test", "op");
  expect(back.has("r1")).toBe(false);
  expect(back.has(`n${SEEN_CAP - 1}`)).toBe(true);
  expect(JSON.parse(localStorage.getItem(seenKey("https://a.test", "op"))!)).toHaveLength(SEEN_CAP);
});

test("storage that fails falls back to memory; a corrupt record is ignored", () => {
  localStorage.setItem(seenKey("o", "u"), "{not json");
  const s = seenSet("o", "u");
  expect(s.has("x")).toBe(false);
  const set = Storage.prototype.setItem;
  Storage.prototype.setItem = () => {
    throw new DOMException("quota", "QuotaExceededError");
  };
  try {
    s.add(["kept"]);
    expect(s.has("kept")).toBe(true);
  } finally {
    Storage.prototype.setItem = set;
  }
});
