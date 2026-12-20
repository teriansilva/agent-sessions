/** The mission's flow (#2795): a read-only picture of the plan above the board's rows.
 *
 *  What it must hold: positions come from ids and `after` only (a poll that changes states moves
 *  nothing); a node says the word its row says; one step draws no flow and offers no button; a
 *  tap goes to the row and does nothing else.
 */
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";

import { api } from "../../lib/api";
import type { MissionStep, MissionSteps, StepRun } from "../../types/missionSteps";

import { MissionFlow } from "./MissionFlow";
import { flowKey, flowLayout, MAX_COLUMNS } from "./missionFlowLayout";
import { MissionStepsCard } from "./MissionStepsCard";

vi.mock("../../lib/api", async () => {
  const actual =
    await vi.importActual<typeof import("../../lib/api")>("../../lib/api");
  return { ...actual, api: { missionSteps: vi.fn() } };
});

const KEY = "claude-api:9a41c0de-1111-4111-8111-2c7b2c7b2c7b";

function run(step: string, state: StepRun["state"], over = {}): StepRun {
  return {
    step_id: step,
    episode: 1,
    revision: 4,
    state,
    session_key: KEY,
    engine: "claude-api",
    model: "sonnet",
    effort: null,
    use_kind: "primary",
    alternate_index: null,
    use_reason: null,
    project_id: "p-synthetic01",
    cwd: "/home/operator/work",
    authority: "operator",
    detail: null,
    created_at: 1,
    updated_at: 1,
    ended_at: null,
    specialist: { id: "reviewer", version: 3 },
    ...over,
  };
}

function step(
  id: string,
  after: string[] = [],
  over: Partial<MissionStep> = {},
): MissionStep {
  return {
    id,
    title: `Title of ${id}`,
    actor: "agent",
    objective: id.split(".")[0],
    after,
    derived: "waiting",
    assignment: null,
    cwd: "/home/operator/work",
    can_start: false,
    why_not: "waiting for an earlier step",
    runs: [],
    ...over,
  };
}

function board(steps: MissionStep[], over: Partial<MissionSteps> = {}) {
  return {
    mission_id: "msn_flow",
    revision: 4,
    concurrency: { open: 0, cap: 2 },
    steps,
    ...over,
  } as MissionSteps;
}

/** One of every state the board can say, in one plan. */
const STATES: MissionStep[] = [
  step("o1.plan", [], { derived: "done", why_not: null }),
  step("o1.build", ["o1.plan"], {
    derived: "ready",
    why_not: null,
    held: true,
    hold_text: "Ready, and waiting for you: you asked to be asked before it starts.",
  }),
  step("o1.draft", ["o1.plan"], {
    derived: "ready",
    runs: [run("o1.draft", "running")],
    why_not: "already running",
  }),
  step("o1.lost", ["o1.plan"], {
    derived: "ready",
    runs: [run("o1.lost", "unknown", { detail: "the session could not be proved stopped" })],
  }),
  step("o1.review", ["o1.build", "o1.draft", "o1.lost"], {
    derived: "ready",
    runs: [run("o1.review", "failed", { detail: "the launch failed" })],
    rework: { round: 3, max_rounds: 3, exhausted: true, text: "rework used up: 3 of 3" },
    rework_edge: { to: "o1.draft", when: "o1.review_ok", max_rounds: 3 },
  }),
  step("o1.send", ["o1.review"], { actor: "operator", why_not: "the operator's step" }),
];

beforeEach(() => {
  cleanup();
  vi.mocked(api.missionSteps).mockReset();
});

const ids = (layout: ReturnType<typeof flowLayout>) => layout.map((o) => o.levels);

test("steps sit on the level of their longest path, and a branch shares one level", () => {
  const layout = flowLayout(
    [
      step("o1.review", ["o1.left", "o1.right"]),
      step("o1.left", ["o1.plan"]),
      step("o1.right", ["o1.plan"]),
      step("o1.plan"),
      step("o1.late", ["o1.plan", "o1.review"]),
    ],
    undefined,
  );
  expect(ids(layout)).toEqual([
    [["o1.plan"], ["o1.left", "o1.right"], ["o1.review"], ["o1.late"]],
  ]);
  expect(layout[0].columns).toBe(4);
});

test("a rework rule spans from its target's column to its own, and says its rule", () => {
  const layout = flowLayout(STATES, undefined);
  expect(layout[0].rules).toEqual([
    { from: "o1.review", to: "o1.draft", span: [2, 4] },
  ]);
  render(
    <MemoryRouter>
      <MissionFlow steps={STATES} onPick={() => {}} />
    </MemoryRouter>,
  );
  expect(screen.getByTestId("flow-rule").textContent).toBe(
    "Rework to Title of o1.draft when o1.review_ok is not met · max 3",
  );
  // The round the step is in, and that it is used up, in the server's words.
  expect(
    within(screen.getByTestId("flow-node-o1.review")).getByTestId("flow-rework")
      .textContent,
  ).toBe("rework used up: 3 of 3");
});

test("a flow wider than the columns wraps, and its rule spans the whole flow", () => {
  const chain = Array.from({ length: MAX_COLUMNS + 2 }, (_, i) =>
    step(`o1.s${i}`, i ? [`o1.s${i - 1}`] : []),
  );
  chain[chain.length - 1].rework_edge = { to: "o1.s0", when: "o1.ok", max_rounds: 2 };
  const [o] = flowLayout(chain, undefined);
  expect(o.columns).toBe(MAX_COLUMNS);
  expect(o.levels).toHaveLength(MAX_COLUMNS + 2);
  expect(o.rules[0].span).toBeNull();
});

test("several objectives: one flow each, in their order, the order said in words", () => {
  const steps = [
    step("o2.format"),
    step("o1.research"),
    step("o1.write", ["o1.research"]),
    step("o2.publish", ["o2.format"]),
  ];
  const objectives = [
    { id: "o1", title: "Research brief", after: [] },
    { id: "o2", title: "Publish", after: ["o1"] },
  ];
  expect(ids(flowLayout(steps, objectives))).toEqual([
    [["o1.research"], ["o1.write"]],
    [["o2.format"], ["o2.publish"]],
  ]);
  render(
    <MemoryRouter>
      <MissionFlow steps={steps} objectives={objectives} onPick={() => {}} />
    </MemoryRouter>,
  );
  expect(
    screen.getAllByTestId("flow-objective").map((p) => p.textContent),
  ).toEqual(["Objective 1 · Research brief", "Objective 2 · Publish after Objective 1"]);
  // A read without the objectives' titles still draws them, under their ids.
  cleanup();
  render(
    <MemoryRouter>
      <MissionFlow steps={steps} onPick={() => {}} />
    </MemoryRouter>,
  );
  expect(
    screen.getAllByTestId("flow-objective").map((p) => p.textContent),
  ).toEqual(["Objective 1 · o2", "Objective 2 · o1"]);
});

test("one step: no flow and no button", async () => {
  vi.mocked(api.missionSteps).mockResolvedValue(board([step("o1.only")]));
  render(
    <MemoryRouter>
      <MissionStepsCard missionId="msn_flow" />
    </MemoryRouter>,
  );
  await screen.findByTestId("step-o1.only");
  expect(screen.queryByTestId("mission-flow")).toBeNull();
  expect(screen.queryByTestId("flow-toggle")).toBeNull();
});

test("two steps: the flow is shown, and Hide flow / Show flow turns it off and on", async () => {
  vi.mocked(api.missionSteps).mockResolvedValue(
    board([step("o1.a"), step("o1.b", ["o1.a"])]),
  );
  render(
    <MemoryRouter>
      <MissionStepsCard missionId="msn_flow" />
    </MemoryRouter>,
  );
  await screen.findByTestId("mission-flow");
  const toggle = screen.getByRole("button", { name: "Hide flow" });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  await userEvent.click(toggle);
  expect(screen.queryByTestId("mission-flow")).toBeNull();
  expect(screen.getByTestId("step-o1.a")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Show flow" }));
  expect(screen.getByTestId("mission-flow")).toBeTruthy();
});

test("a hidden flow is shown again when the page is opened again", async () => {
  vi.mocked(api.missionSteps).mockResolvedValue(
    board([step("o1.a"), step("o1.b", ["o1.a"])]),
  );
  const first = render(
    <MemoryRouter>
      <MissionStepsCard missionId="msn_flow" />
    </MemoryRouter>,
  );
  await screen.findByTestId("mission-flow");
  await userEvent.click(screen.getByRole("button", { name: "Hide flow" }));
  expect(screen.queryByTestId("mission-flow")).toBeNull();
  first.unmount();
  render(
    <MemoryRouter>
      <MissionStepsCard missionId="msn_other" />
    </MemoryRouter>,
  );
  expect(await screen.findByTestId("mission-flow")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Hide flow" })).toBeTruthy();
});

test("a poll that changes only states moves nothing", () => {
  const before = STATES.map((s) => ({ ...s, derived: "waiting", runs: [] }));
  const picture = () =>
    screen.getAllByTestId("flow-level").map((li) =>
      Array.from(li.querySelectorAll("[data-testid^='flow-node-']")).map(
        (n) => (n as HTMLElement).dataset.testid,
      ),
    );
  expect(flowKey(before, undefined)).toBe(flowKey(STATES, undefined));
  const view = render(
    <MemoryRouter>
      <MissionFlow steps={before} onPick={() => {}} />
    </MemoryRouter>,
  );
  const first = picture();
  const rule = screen.getByTestId("flow-rule").getAttribute("style");
  view.rerender(
    <MemoryRouter>
      <MissionFlow steps={STATES} onPick={() => {}} />
    </MemoryRouter>,
  );
  expect(picture()).toEqual(first);
  expect(screen.getByTestId("flow-rule").getAttribute("style")).toBe(rule);
  // The states did change: the same node now says another word.
  expect(
    within(screen.getByTestId("flow-node-o1.draft")).getByTestId("flow-state")
      .textContent,
  ).toBe("running");
  // A changed `after` is a new layout.
  expect(
    flowKey(
      STATES.map((s) => (s.id === "o1.send" ? { ...s, after: [] } : s)),
      undefined,
    ),
  ).not.toBe(flowKey(STATES, undefined));
});

test("a node says the word its row says, and is a button named by title and state", async () => {
  vi.mocked(api.missionSteps).mockResolvedValue(board(STATES));
  render(
    <MemoryRouter>
      <MissionStepsCard missionId="msn_flow" />
    </MemoryRouter>,
  );
  await screen.findByTestId("mission-flow");
  const words: string[] = [];
  for (const s of STATES) {
    const row = within(screen.getByTestId(`step-${s.id}`)).getByTestId("step-state");
    const node = screen.getByTestId(`flow-node-${s.id}`);
    const word = within(node).getByTestId("flow-state").textContent ?? "";
    expect(word).toBe(row.textContent);
    expect(
      within(node).getByRole("button", { name: `${s.title}, ${word}` }),
    ).toBeTruthy();
    words.push(word);
  }
  expect(words).toEqual(["done", "held", "running", "unknown", "failed", "waiting"]);
  // Held and failed say why, in the server's words; the session link is its own target.
  expect(
    within(screen.getByTestId("flow-node-o1.build")).getByTestId("flow-why").textContent,
  ).toBe("Ready, and waiting for you: you asked to be asked before it starts.");
  expect(
    within(screen.getByTestId("flow-node-o1.review")).getByTestId("flow-why").textContent,
  ).toBe("the launch failed");
  const link = within(screen.getByTestId("flow-node-o1.draft")).getByTestId("flow-session");
  expect(link.closest("button")).toBeNull();
  expect(
    within(screen.getByTestId("flow-node-o1.draft")).getByTestId("flow-run").textContent,
  ).toBe("reviewer v3 · episode 1");
});

test("tapping a node focuses its row and sends nothing", async () => {
  vi.mocked(api.missionSteps).mockResolvedValue(board(STATES));
  render(
    <MemoryRouter>
      <MissionStepsCard missionId="msn_flow" />
    </MemoryRouter>,
  );
  await screen.findByTestId("mission-flow");
  await userEvent.click(
    screen.getByRole("button", { name: "Title of o1.review, failed" }),
  );
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByTestId("step-o1.review")),
  );
  expect(vi.mocked(api.missionSteps)).toHaveBeenCalledTimes(1);
});
