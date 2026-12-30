/** One automation's flow, mocked in the server's shape (`tests/test_automation_flow.py`): a playbook
 *  with a fix, its review and the operator's merge, planned and as a run went. */
import type { Page } from "@playwright/test";

import { automation, mockAutomations } from "./automations";

export type Json = Record<string, unknown>;
export const NOW = Math.floor(Date.now() / 1000);
export const MISSION = "msn_" + "1a2b3c4d".repeat(4);

export const agentRun = (id: string, state: string, session_key = "claude-api:9a41c0de-1111-4111-8111-2c7b2c7b2c7b") => ({
  step_id: id,
  episode: 1,
  revision: 1,
  state,
  session_key,
  detail: null,
  specialist: { id: "reviewer", version: 3 },
});
export const step = (id: string, title: string, after: string[], over: Json = {}): Json => ({
  id,
  title,
  actor: "agent",
  objective: id.split(".")[0],
  after,
  derived: "planned",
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
export const EDGE = { to: "o1.fix", when: "o1.review_ok", max_rounds: 3 };
export const PLAN = [
  step("o1.fix", "Fix the finding", []),
  step("o1.review", "Review the fix", ["o1.fix"], { rework_edge: EDGE }),
  step("o1.merge", "Merge it", ["o1.review"], { actor: "operator", assignment: null }),
];
export const RAN = [
  step("o1.fix", "Fix the finding", [], { derived: "done", runs: [agentRun("o1.fix", "done")] }),
  step("o1.review", "Review the fix", ["o1.fix"], {
    derived: "ready",
    rework_edge: EDGE,
    rework: { round: 1, max_rounds: 3, exhausted: false, text: "rework 1 of 3" },
    runs: [agentRun("o1.review", "running")],
  }),
  step("o1.merge", "Merge it", ["o1.review"], {
    actor: "operator",
    assignment: null,
    derived: "waiting",
    why_not: "waiting for an earlier step",
  }),
];
export const RUN = {
  id: "run-1",
  trigger: "webhook",
  slot: "",
  catch_up: false,
  covered: 1,
  state: "done",
  outcome: "started",
  result_class: "pending",
  reason: "",
  mission_id: MISSION,
  session_key: null,
  created_at: NOW - 600,
  finished_at: null,
};
export const HISTORY = [
  { at: NOW - 600, step: null, event: "claimed", episode: null },
  { at: NOW - 590, step: "o1.fix", event: "started", episode: 1 },
  { at: NOW - 300, step: "o1.fix", event: "done", episode: 1 },
  { at: NOW - 299, step: "o1.review", event: "started", episode: 1 },
];
export function answer(run: string | null, over: Json = {}): Json {
  return {
    automation: {
      id: "a1",
      name: "Fix review findings",
      revision: 1,
      state: "enabled",
      trigger: { kind: "webhook" },
      action: { kind: "plugin", id: "run_playbook", label: "Run a playbook", plugin: "run_playbook", start: "approval" },
      blocks: [
        { kind: "webhook", id: "0a1b2c3d4e5f6a7b", name: "Forge" },
        { kind: "playbook", id: "fix-and-review", name: "Fix and review" },
      ],
    },
    run: run ? RUN : null,
    runs: [RUN],
    total_runs: 1,
    source: run ? "run" : "plan",
    steps: run ? RAN : PLAN,
    objectives: [{ id: "o1", title: "Fix a review finding", after: [] }],
    mission: run ? { id: MISSION, title: "Fix: PR 12", state: "running", revision: 1 } : null,
    reason: null,
    history: run ? HISTORY : [],
    history_omitted: 0,
    ...over,
  };
}

/** `plan`: what the plan says instead, where a run's answer has what no plan can (sessions). */
export async function stub(page: Page, over: Json = {}, plan: Json = over) {
  const writes: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET" && r.url().includes("/api/automations")) writes.push(r.url());
  });
  await mockAutomations(page, { automations: [automation({ name: "Fix review findings" })] });
  await page.route(/\/api\/automations\/a1\/flow(\?.*)?$/, (r) => {
    const run = new URL(r.request().url()).searchParams.get("run");
    return r.fulfill({ json: answer(run, run ? over : plan) });
  });
  return writes;
}
