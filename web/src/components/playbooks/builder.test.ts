import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowNode, Positions } from "../../types/flowNodes";
import { HISTORY_MAX, historyReducer, startHistory } from "./boardHistory";
import { LayoutWriter, SETTLE_MS } from "./layoutWriter";
import { flowPath, type Draft, type Flow, type Step } from "./playbookDraft";
import { NODE_H, NODE_W, copySteps, pasteSteps, placeAfter, placeSteps, removeSteps, stepFromPart } from "./stepOps";

const MAIN = flowPath("main");
const step = (id: string, more: Partial<Step> = {}): Step => ({
  id,
  title: id.toUpperCase(),
  actor: { kind: "operator" },
  ...more,
});
/** build → review → ship; review sends back to build, must be someone else, and reads its output. */
const chain: Step[] = [
  step("build", { outputs: ["head_branch"], checklist: [{ key: "built", title: "Built" }] }),
  step("review", {
    after: ["build"],
    checklist: [
      { key: "ok", title: "OK", probe: "forge_review", probe_args: { branch: "{{steps.build.head_branch}}", repo: "{{repo}}" } },
    ],
    rework: { to: "build", when: "ok", max_rounds: 3 },
    distinct_from: [{ step: "build", constraint: "specialist" }],
  }),
  step("ship", { after: ["review"] }),
];
const auto = placeSteps(chain);

describe("copy and paste", () => {
  it("gives new ids and keeps every link inside the copy", () => {
    const out = pasteSteps(chain, auto, copySteps(chain, ["build", "review"], auto));
    expect(out.lost).toEqual([]);
    const [build, review] = out.steps.slice(3);
    expect(out.ids).toEqual([build.id, review.id]);
    expect(new Set(out.steps.map((s) => s.id)).size).toBe(5);
    expect(review.after).toEqual([build.id]);
    expect(review.rework).toEqual({ to: build.id, when: review.checklist![0].key, max_rounds: 3 });
    expect(review.distinct_from).toEqual([{ step: build.id, constraint: "specialist" }]);
    expect(review.checklist![0].probe_args).toEqual({
      branch: `{{steps.${build.id}.head_branch}}`,
      repo: "{{repo}}",
    });
    const keys = out.steps.flatMap((s) => (s.checklist ?? []).map((i) => i.key));
    expect(new Set(keys).size).toBe(keys.length);
    expect(out.steps.slice(0, 3)).toEqual(chain);
  });

  it("drops and names what would point outside the copy, never at a wrong step", () => {
    const out = pasteSteps(chain, auto, copySteps(chain, ["review"], auto));
    expect(out.lost).toEqual([{ title: "REVIEW", kinds: ["rework", "distinct", "output"] }]);
    const copy = out.steps[3];
    expect(copy.after).toEqual([]);
    expect(copy.rework).toBeUndefined();
    expect(copy.distinct_from).toBeUndefined();
    expect(copy.checklist![0].probe_args).toEqual({ repo: "{{repo}}" });
  });

  it("drops a rework whose arrows were not copied, which the server would refuse", () => {
    const far = [...chain.slice(0, 2), step("ship", { after: ["review"], rework: { to: "build", when: "x", max_rounds: 1 } })];
    const out = pasteSteps(far, auto, copySteps(far, ["build", "ship"], auto));
    expect(out.lost).toEqual([{ title: "SHIP", kinds: ["rework"] }]);
  });

  it("lies beside the original each time", () => {
    const clip = copySteps(chain, ["build"], auto);
    const once = pasteSteps(chain, auto, clip);
    const twice = pasteSteps(once.steps, once.positions, clip);
    const at = [...once.ids, ...twice.ids].map((id) => twice.positions[id].join());
    expect(new Set([auto.build.join(), ...at]).size).toBe(3);
  });
});

describe("removing", () => {
  it("takes the references to a removed step with it", () => {
    const out = removeSteps(chain, ["build"]);
    expect(out.lost).toEqual([{ title: "REVIEW", kinds: ["rework", "distinct", "output"] }]);
    expect(out.steps.map((s) => [s.id, s.after])).toEqual([["review", []], ["ship", ["review"]]]);
  });

  it("leaves alone what was already open", () => {
    const open = [step("a"), step("b", { rework: { to: "c", when: "x", max_rounds: 1 } }), step("c")];
    const out = removeSteps(open, ["a"]);
    expect(out.lost).toEqual([]);
    expect(out.steps[0].rework?.to).toBe("c");
  });
});

describe("places", () => {
  it("puts a step without a stored place clear of the placed ones", () => {
    const at = placeSteps(chain, { build: [300, 80], ship: [600, 80] });
    expect(at.build).toEqual([300, 80]);
    // Build is taller by what it hands over (#3054).
    expect(at.review).toEqual([300, 300]);
  });
  it("puts a new step right of its source, clear of the others", () => {
    const [x, y] = placeAfter(auto, "build");
    expect(x).toBe(auto.build[0] + 300);
    for (const [tx, ty] of Object.values(auto))
      expect(Math.abs(tx - x) >= NODE_W || Math.abs(ty - y) >= NODE_H).toBe(true);
  });
});

describe("a part as a step", () => {
  const part = (label: string, stepOf: FlowNode["step"]) => ({ label, step: stepOf }) as FlowNode;
  it("takes a specialist's skills and grade, and pins neither them nor their agent", () => {
    const role = { skills: ["tdd"], min_grade: "strong" };
    const s = stepFromPart(part("Developer", { actor: { kind: "agent" }, role, reason: null }));
    expect(s).toMatchObject({ title: "Developer", actor: { kind: "agent" }, role });
    expect(s.role!.skills).not.toBe(role.skills);
    expect(s.checklist).toHaveLength(1);
  });
  it("makes a note that holds nothing up", () => {
    expect(stepFromPart(part("", { actor: { kind: "none" }, role: null, reason: null })).checklist).toBeUndefined();
  });
});

describe("history", () => {
  const draft = (title: string, files = {}): Draft => ({
    files,
    readme: "",
    documents: { "playbook.toml": {}, [MAIN]: { format: 5, title, steps: [] } },
  });
  const title = (h: { present: { draft: Draft } }) => (h.present.draft.documents[MAIN] as Flow).title;

  it("undoes and redoes the draft and the layout together", () => {
    let h = startHistory(draft("a"), true);
    h = historyReducer(h, { type: "commit", draft: draft("b"), layouts: { [MAIN]: { x: [1, 2] } } });
    h = historyReducer(h, { type: "undo" });
    expect([title(h), h.present.layouts]).toEqual(["a", {}]);
    h = historyReducer(h, { type: "redo" });
    expect([title(h), h.present.layouts]).toEqual(["b", { [MAIN]: { x: [1, 2] } }]);
    expect(historyReducer(h, { type: "redo" })).toBe(h);
  });

  it("joins typing in one field, and starts anew once it settled", () => {
    let h = startHistory(draft("a"), true);
    for (const v of ["b", "c"]) h = historyReducer(h, { type: "commit", draft: draft(v), merge: "field" });
    h = historyReducer(h, { type: "settle" });
    h = historyReducer(h, { type: "commit", draft: draft("d"), merge: "field" });
    h = historyReducer(h, { type: "undo" });
    expect(title(h)).toBe("c");
    expect(title(historyReducer(h, { type: "undo" }))).toBe("a");
  });

  it("holds a bounded number of states", () => {
    let h = startHistory(draft("a"), true);
    for (let i = 0; i < HISTORY_MAX + 20; i++) h = historyReducer(h, { type: "commit", draft: draft(`${i}`) });
    expect(h.past).toHaveLength(HISTORY_MAX);
  });

  it("keeps its past over a save and never brings an older revision's raw files back", () => {
    let h = startHistory(draft("a", { [MAIN]: "raw a" }), true);
    h = historyReducer(h, { type: "commit", draft: draft("b", { [MAIN]: "raw a" }) });
    h = historyReducer(h, { type: "adopt", draft: draft("b", { [MAIN]: "raw b" }), keep: true });
    h = historyReducer(h, { type: "undo" });
    expect([title(h), h.present.draft.files]).toEqual(["a", { [MAIN]: "raw b" }]);
    h = historyReducer(h, { type: "adopt", draft: draft("other"), keep: false });
    expect([h.past, h.future]).toEqual([[], []]);
  });

  it("shows the workflow an undo changed, and one that still exists", () => {
    const two = draft("a");
    two.documents[flowPath("second")] = { format: 5, title: "2", steps: [] };
    let h = startHistory(draft("a"), true);
    h = historyReducer(h, { type: "commit", draft: two, path: flowPath("second") });
    h = historyReducer(h, { type: "undo" });
    expect(h.path).toBe(MAIN);
    expect(historyReducer(h, { type: "redo" }).path).toBe(flowPath("second"));
  });

  it("takes a late stored layout for granted, but never over a move", () => {
    let h = startHistory(draft("a"), true);
    h = historyReducer(h, { type: "commit", layouts: { [MAIN]: { x: [9, 9] } } });
    h = historyReducer(h, { type: "seed", path: MAIN, positions: { x: [1, 1] } });
    expect(h.present.layouts[MAIN]).toEqual({ x: [9, 9] });
    expect(historyReducer(h, { type: "undo" }).present.layouts[MAIN]).toEqual({ x: [1, 1] });
  });
});

describe("saving a layout", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const A: Positions = { x: [1, 1] };
  const B: Positions = { x: [2, 2] };
  function setup() {
    const sent: { flow: string; positions: Positions; done: () => void; fail: () => void }[] = [];
    const failed: boolean[] = [];
    const w = new LayoutWriter(
      (flow, positions) => new Promise((ok, no) => sent.push({ flow, positions, done: () => ok(null), fail: () => no(new Error()) })),
      (f) => failed.push(f),
    );
    w.loaded("main", A);
    return { w, sent, failed, tick: () => vi.advanceTimersByTimeAsync(SETTLE_MS) };
  }

  it("sends nothing for what is stored, and one write for a flurry", async () => {
    const { w, sent, tick } = setup();
    w.want("main", A);
    w.want("main", B);
    w.want("main", A);
    await tick();
    expect(sent).toHaveLength(0);
    w.want("main", { x: [3, 3] });
    w.want("main", B);
    await tick();
    expect(sent.map((s) => s.positions)).toEqual([B]);
  });

  it("a slow move followed by an undo ends with the undo", async () => {
    const { w, sent, tick } = setup();
    w.want("main", B);
    await tick();
    w.want("main", A);
    await tick();
    expect(sent).toHaveLength(1);
    sent[0].done();
    await tick();
    expect(sent.map((s) => s.positions)).toEqual([B, A]);
  });

  it("says when a write failed, and sends the newest state on Try again", async () => {
    const { w, sent, failed, tick } = setup();
    w.want("main", B);
    w.want("second", A);
    await tick();
    sent[0].fail();
    sent[1].done();
    await tick();
    expect(failed.at(-1)).toBe(true);
    // The failed write may have arrived all the same, so going back is sent too.
    w.want("main", A);
    w.flush();
    await tick();
    sent[2].done();
    await tick();
    expect([sent[2].positions, failed.at(-1)]).toEqual([A, false]);
  });
});
