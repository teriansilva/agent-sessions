/** The flow's projection and layout (#2981 P1a): what is drawn, in which order, and that a state
 *  change moves nothing. */
import { expect, test } from "vitest";

import { t } from "../../lib/i18n/runtime";
import type { AutomationFlow, FlowStep } from "../../types/automationFlow";
import { layoutFlow, layoutKey, NODE } from "./flowLayout";
import { projectFlow } from "./flowProjection";

const step = (id: string, after: string[] = [], over: Partial<FlowStep> = {}): FlowStep => ({
  id,
  title: `Do ${id}`,
  actor: "agent",
  objective: id.split(".")[0],
  after,
  derived: "waiting",
  assignment: { specialist: { id: "reviewer", version: 3 }, override: null, reason: "", alternates: [], notes: [] },
  why_not: null,
  held: false,
  hold_text: null,
  refusal: null,
  rework: null,
  rework_edge: null,
  runs: [],
  ...over,
});

const flow = (over: Partial<AutomationFlow> = {}): AutomationFlow => ({
  automation: {
    id: "a1",
    name: "Review every PR",
    revision: 1,
    state: "enabled",
    trigger: { kind: "webhook" },
    action: { kind: "plugin", id: "run_playbook", label: "Run a playbook", plugin: "run_playbook", start: "approval" },
    blocks: [
      { kind: "webhook", id: "w1", name: "Forge" },
      { kind: "playbook", id: "ship", name: "Ship it" },
      { kind: "specialist", id: "gone", name: "Old reviewer", missing: true },
    ] as AutomationFlow["automation"]["blocks"],
  },
  run: null,
  runs: [],
  total_runs: 0,
  source: "plan",
  steps: [step("o1.build"), step("o1.review", ["o1.build"], { rework_edge: { to: "o1.build", when: "ok", max_rounds: 2 } }), step("o2.send", [], { actor: "operator", assignment: null })],
  objectives: [
    { id: "o1", title: "Build it", after: [] },
    { id: "o2", title: "Send it", after: ["o1"] },
  ],
  mission: null,
  reason: null,
  ...over,
});
const order = (f: AutomationFlow, folded = false) =>
  projectFlow(f, folded, t)
    .edges.filter((e) => e.kind === "order")
    .map((e) => [e.from, e.to]);

test("start, action, mission, then the steps; an objective follows the last step of the one before", () => {
  expect(order(flow())).toEqual([
    ["flow:start", "flow:action"],
    ["flow:action", "flow:mission"],
    ["flow:mission", "step:o1.build"],
    ["step:o1.build", "step:o1.review"],
    ["step:o1.review", "step:o2.send"],
  ]);
  const p = projectFlow(flow(), false, t);
  expect(p.groups.map((g) => [g.title, g.members.length])).toEqual([["Build it", 2], ["Send it", 1]]);
  expect(p.edges.find((e) => e.kind === "rework")).toMatchObject({ from: "step:o1.review", to: "step:o1.build" });
});

test("a plan shows no states; a run shows the mission page's words", () => {
  expect(projectFlow(flow(), false, t).nodes.every((n) => n.state === null)).toBe(true);
  const run = { id: "r1", trigger: "manual", state: "done", outcome: "started", reason: "" } as AutomationFlow["run"];
  const p = projectFlow(
    flow({
      source: "run",
      run,
      mission: { id: "m1", title: "PR 12", state: "running", revision: 1 },
      steps: [step("o1.build", [], { derived: "done" }), step("o1.review", ["o1.build"], { hold_text: "Waiting for you" })],
    }),
    false,
    t,
  );
  const by = new Map(p.nodes.map((n) => [n.id, n]));
  expect(by.get("step:o1.build")!.state).toEqual({ word: "done", tone: "up" });
  expect(by.get("step:o1.review")!.state).toEqual({ word: "held", tone: "att" });
  expect(by.get("step:o1.review")!.notes).toContain("Waiting for you");
  expect(by.get("flow:mission")!.title).toBe("PR 12");
});

test("folding hides the steps and keeps the mission with its count", () => {
  const p = projectFlow(flow(), true, t);
  expect(p.nodes.map((n) => n.id)).toEqual(["flow:start", "flow:action", "flow:mission"]);
  expect(p.steps).toBe(3);
  expect(p.nodes[2].detail).toBe("3 steps");
});

test("an action without a mission has no mission node", () => {
  const f = flow({ steps: [], objectives: [] });
  f.automation.action = { kind: "tell_hq", id: "tell_hq", label: "Tell HQ" };
  expect(projectFlow(f, false, t).nodes).toHaveLength(2);
});

test("an action this build does not know is shown under the gallery's name", () => {
  const f = flow({ steps: [] });
  f.automation.action = { kind: "plugin", plugin: "file_document", id: "file_document", label: "File a document" };
  expect(projectFlow(f, false, t).nodes[1].title).toBe("File a document");
});

test("a removed part is said, and never linked", () => {
  const action = projectFlow(flow(), false, t).nodes[1];
  expect(action.notes).toContain("Old reviewer can’t be read or no longer exists.");
  expect(action.links.some((l) => l.label.includes("Old reviewer"))).toBe(false);
});

const SIXTY = flow({
  steps: Array.from({ length: 60 }, (_, i) =>
    step(`o${1 + Math.floor(i / 15)}.s${i}`, i % 15 < 3 ? [] : [`o${1 + Math.floor(i / 15)}.s${i - 3}`]),
  ),
  objectives: [1, 2, 3, 4].map((n) => ({ id: `o${n}`, title: `Part ${n}`, after: n > 2 ? ["o1"] : [] })),
});

test("no two nodes overlap, and every step sits inside its own box only", () => {
  const p = projectFlow(SIXTY, false, t);
  const l = layoutFlow(p);
  const at = p.nodes.map((n) => ({ n, ...l.nodes.get(n.id)! }));
  for (const a of at)
    for (const b of at)
      if (a.n.id < b.n.id)
        expect(Math.abs(a.x - b.x) >= NODE.width || Math.abs(a.y - b.y) >= NODE.height, `${a.n.id} on ${b.n.id}`).toBe(true);
  for (const g of p.groups) {
    const box = l.groups.get(g.id)!;
    const inside = at.filter(
      (a) => a.x < box.x + box.width && a.x + NODE.width > box.x && a.y < box.y + box.height && a.y + NODE.height > box.y,
    );
    expect(inside.map((a) => a.n.id).sort()).toEqual([...g.members].sort());
  }
});

test("a state change is not a new layout", () => {
  const done = flow({ source: "run", steps: flow().steps.map((s) => ({ ...s, derived: "done" })) });
  expect(layoutKey(projectFlow(done, false, t))).toBe(layoutKey(projectFlow(flow(), false, t)));
});

test("60 steps are projected and laid out within the budget (16 ms at p95)", () => {
  const took: number[] = [];
  for (let i = 0; i < 60; i++) {
    const from = performance.now();
    layoutFlow(projectFlow(SIXTY, false, t));
    took.push(performance.now() - from);
  }
  took.sort((a, b) => a - b);
  expect(took[Math.floor(took.length * 0.95)]).toBeLessThan(16);
});
