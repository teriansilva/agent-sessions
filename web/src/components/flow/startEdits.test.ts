import { describe, expect, it } from "vitest";
import { blankForm } from "../../lib/automations";
import type { FlowStart, FlowStarts } from "../../types/flowChanges";
import type { FlowNode } from "../../types/flowNodes";
import { historyReducer, startHistory } from "../playbooks/boardHistory";
import { flowPath, type Draft } from "../playbooks/playbookDraft";
import { changesOf, leftAfter, newStart, startsOf, without, type StartEdits } from "./startEdits";

const part = (op: string) => ({ type: `start:${op}`, source: "start", op }) as FlowNode;
const saved = (id: string, name: string, more: Partial<FlowStart> = {}): FlowStart => ({
  id,
  name,
  flow_id: "main",
  project_id: "p1",
  revision: 3,
  enabled: true,
  state: "enabled",
  reapproval_reason: "",
  trigger: { kind: "manual" },
  ...more,
});
const read: FlowStarts = {
  starts: [saved("b", "Beta"), saved("a", "Alpha"), saved("x", "Elsewhere", { flow_id: "other" })],
  projects: [
    { id: "p1", name: "Shop", ready: true, reason: null },
    { id: "p2", name: "Old", ready: false, reason: null },
  ],
  unreadable: 0,
};

describe("a playbook's starts on the canvas", () => {
  it("shows one workflow's starts as they will be after Save", () => {
    const made = newStart(part("manual"), "Gamma", "main", "UTC", read.projects);
    const edits: StartEdits = {
      n1: made,
      a: { op: "remove", revision: 3, flow: "main", name: "Alpha" },
      b: { op: "change", revision: 3, flow: "main", form: { ...blankForm("UTC"), name: "Beta 2", projectId: "p1" } },
    };
    expect(startsOf(read, edits, "main", null).map((s) => [s.ref, s.name, s.mark, s.project])).toEqual([
      ["b", "Beta 2", "changed", "Shop"],
      ["n1", "Gamma", "new", "Shop"],
    ]);
  });

  it("says that a start waits only while it is on and its project has other steps", () => {
    const of = (more: Partial<FlowStart>) =>
      startsOf({ ...read, starts: [saved("s", "S", { project_id: "p2", ...more })] }, {}, "main", null)[0].waits;
    expect(of({})).toBe(true);
    expect(of({ enabled: false })).toBe(false);
    expect(of({ project_id: "p1" })).toBe(false);
  });

  it("chooses the project for a new start only when there is no choice", () => {
    const two = [...read.projects, { id: "p3", name: "Third", ready: true, reason: null }];
    expect(newStart(part("schedule"), "n", "main", "UTC", read.projects).form.projectId).toBe("p1");
    expect(newStart(part("schedule"), "n", "main", "UTC", two).form.projectId).toBe("");
    const form = newStart(part("schedule"), "n", "main", "UTC", two).form;
    expect([form.triggerKind, form.actionKind, form.playFlow]).toEqual(["schedule", "run_playbook", "main"]);
  });

  it("sends what is finished and names what is not", () => {
    const { automations, unfinished } = changesOf({
      n1: newStart(part("manual"), "", "main", "UTC", []),
      a: { op: "remove", revision: 3, flow: "main", name: "Alpha" },
    });
    expect(automations).toEqual([{ op: "remove", id: "a", revision: 3 }]);
    expect(unfinished.map((u) => u.ref)).toEqual(["n1"]);
    expect(unfinished[0].why).not.toBe("");
  });
});

describe("what is left once a save is taken over", () => {
  const made = newStart(part("manual"), "New", "main", "UTC", read.projects);
  const renamed = { ...made, form: { ...made.form, name: "Later" } };
  const ready = (e: typeof made) => ({ ...e, form: { ...e.form, playTeam: {} } });
  const sent = changesOf({ n1: ready(made) }).automations;
  const now: FlowStarts = { ...read, starts: [...read.starts, saved("a9", "New", { revision: 5 })] };

  it("drops what was sent, and keeps what is not part of the save", () => {
    const other = { op: "remove" as const, revision: 3, flow: "main", name: "Alpha" };
    expect(leftAfter({ n1: ready(made), a: other }, [{ ref: "n1", id: "a9" }], sent, now)).toEqual({ a: other });
  });

  it("turns a new start edited since then into a change of the saved one", () => {
    const left = leftAfter({ n1: ready(renamed) }, [{ ref: "n1", id: "a9" }], sent, now);
    expect(left).toEqual({ a9: { op: "change", revision: 5, flow: "main", form: ready(renamed).form } });
  });

  it("keeps a change that was set back before its save was answered", () => {
    const form = { ...ready(made).form, name: "Beta" };
    const change = changesOf({ a9: { op: "change", revision: 3, flow: "main", form: { ...form, name: "Beta 2" } } });
    const back = { op: "change" as const, revision: 3, flow: "main", form };
    expect(leftAfter({ a9: back }, [{ ref: "a9", id: "a9" }], change.automations, now)).toEqual({
      a9: { ...back, revision: 5 },
    });
  });

  it("keeps the removal of a new start whose save was not answered yet", () => {
    const gone = { op: "remove", revision: 5, flow: "main", name: "New" };
    expect(leftAfter({}, [{ ref: "n1", id: "a9" }], sent, now)).toEqual({ a9: gone });
    // A removal that was sent and is done leaves nothing.
    expect(leftAfter({}, [{ ref: "a", id: "a" }], [{ op: "remove", id: "a", revision: 3 }], now)).toEqual({});
  });

  it("keeps a removal made after a change was sent, over the saved revision", () => {
    const gone = { op: "remove" as const, revision: 3, flow: "main", name: "Beta" };
    const change = [{ op: "change" as const, id: "a9", revision: 3, config: {} as never }];
    expect(leftAfter({ a9: gone }, [{ ref: "a9", id: "a9" }], change, now)).toEqual({ a9: { ...gone, revision: 5 } });
  });
});

describe("starts in the builder's history", () => {
  const draft = (title: string) =>
    ({ documents: { [flowPath("main")]: { title, steps: [] } }, readme: "", files: {} }) as unknown as Draft;
  const start = newStart(part("manual"), "S", "main", "UTC", read.projects);

  it("is undone together with the steps, and what came after a change joins it", () => {
    let h = startHistory(draft("one"), true);
    h = historyReducer(h, { type: "commit", starts: { n1: start } });
    h = historyReducer(h, { type: "amend", starts: { n1: { ...start, flow: "read" } } });
    expect(h.past).toHaveLength(1);
    h = historyReducer(h, { type: "undo" });
    expect(h.present.starts).toEqual({});
    h = historyReducer(h, { type: "redo" });
    expect(h.present.starts.n1.flow).toBe("read");
  });

  it("cannot take back a start that is saved, but still takes back steps when none was", () => {
    let h = startHistory(draft("one"), true);
    h = historyReducer(h, { type: "commit", draft: draft("two"), starts: { n1: start, n2: start } });
    const steps = historyReducer(h, { type: "adopt", draft: draft("two"), keep: true });
    expect(steps.past).toHaveLength(1);
    const both = historyReducer(h, { type: "adopt", draft: draft("two"), keep: true, starts: without(h.present.starts, ["n1"]) });
    expect(both.past).toHaveLength(0);
    expect(Object.keys(both.present.starts)).toEqual(["n2"]);
  });
});
