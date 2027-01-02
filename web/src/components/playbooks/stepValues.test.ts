/** Values between steps (#3054): what may be given, what follows a change, what is lost. */
import { describe, expect, it } from "vitest";
import { said } from "../../lib/i18n/said";
import { t } from "../../lib/i18n/runtime";
import { MANIFEST, needsUpgrade, newDraft, withSteps, type Flow, type Manifest, type Step } from "./playbookDraft";
import { graphLayout, nodeHeight } from "./playbookGraph";
import { free, pasteSteps, copySteps, placeSteps, removeSteps, settle } from "./stepOps";
import { freeName, gets, give, leave, nameProblem, offers, renameGive, spell, takeProblem } from "./stepValues";

const agent = (id: string, more: Partial<Step> = {}): Step => ({
  id,
  title: id.toUpperCase(),
  actor: { kind: "agent" },
  role: { skills: [] },
  checklist: [],
  ...more,
});
const flow = (): Step[] => [
  agent("a", { gives: [{ name: "summary" }, { name: "kind", type: "choice", choices: ["bug", "idea"] }], outputs: ["pr_number"] }),
  agent("b", { after: ["a"], takes: [{ from: "a.summary" }] }),
  agent("c", { after: ["b"] }),
];
const takes = (steps: Step[], id: string) => steps.find((s) => s.id === id)!.takes;
const id = (said: unknown) => (typeof said === "string" ? said : (said as { id: string }).id);

describe("giving a value", () => {
  it("offers what every earlier step has, its checked facts too, and not what is taken", () => {
    const names = (s: Step[], i: number) => offers(s, s[i]).map((o) => `${o.step.id}.${o.value.name}`);
    expect(names(flow(), 1)).toEqual(["a.pr_number", "a.kind"]);
    expect(names(flow(), 2)).toEqual(["a.pr_number", "a.summary", "a.kind"]);
    expect(names(flow(), 0)).toEqual([]);
  });
  it("adds the order only when the step does not come later yet", () => {
    const later = give(flow(), "a", "kind", "c");
    expect(later[2]).toMatchObject({ after: ["b"], takes: [{ from: "a.kind" }] });
    const loose = [...flow(), agent("d")];
    expect(give(loose, "a", "kind", "d")[3]).toMatchObject({ after: ["a"], takes: [{ from: "a.kind" }] });
  });
  it("calls a second value of the same name something else", () => {
    const steps = flow();
    steps[1].gives = [{ name: "summary" }];
    const out = give(give(steps, "a", "summary", "c"), "b", "summary", "c");
    expect(takes(out, "c")).toEqual([{ from: "a.summary" }, { from: "b.summary", as: "summary_2" }]);
    expect(freeName("a".repeat(32), ["a".repeat(32)])).toHaveLength(32);
  });
  it("refuses itself, a loop, a taken value and a step no agent does", () => {
    const steps = [...flow(), { ...agent("o"), actor: { kind: "operator" } } as Step];
    steps[2].gives = [{ name: "answer" }];
    expect(takeProblem(steps, "a", "kind", "c")).toBe("");
    expect(id(takeProblem(steps, "a", "kind", "a"))).toBe("builder.values.self");
    expect(id(takeProblem(steps, "a", "summary", "b"))).toBe("builder.values.twice");
    expect(id(takeProblem(steps, "a", "kind", "o"))).toBe("builder.values.agentOnly");
    expect(takeProblem(steps, "c", "answer", "a")).not.toBe("");
  });
});

describe("a value's name", () => {
  it("is spelled from what a person types", () => {
    expect(spell("What changed?")).toBe("what_changed");
    expect(spell("  Größe 2 ")).toBe("gro_e_2");
    expect(spell("42")).toBe("");
  });
  it("is refused when empty, used, or something BattleLab reads itself", () => {
    const step = flow()[0];
    expect(id(nameProblem(step, 0, "", "Northwind"))).toBe("builder.values.nameShape");
    expect(id(nameProblem(step, 0, "kind", "Northwind"))).toBe("builder.values.nameTwice");
    expect(id(nameProblem(step, 0, "branch", "Northwind"))).toBe("builder.values.nameFact");
    expect(said(t, nameProblem(step, 0, "branch", "Northwind"))).toContain("Northwind uses this name");
    expect(nameProblem(step, 0, "summary", "Northwind")).toBe("");
  });
  it("is followed by every step that gets it", () => {
    const out = renameGive(flow(), "a", 0, "gist");
    expect(out[0].gives![0].name).toBe("gist");
    expect(takes(out, "b")).toEqual([{ from: "a.gist" }]);
    expect(gets(out, out[1])[0]).toMatchObject({ name: "gist", value: { type: "text" } });
    expect(settle(out, flow()).lost).toEqual([]);
  });
});

describe("what a change takes away", () => {
  const lost = (next: Step[], was = flow()) => settle(next, was);
  it("drops and names a value whose order is gone", () => {
    const steps = flow();
    const out = lost(steps.map((s) => (s.id === "b" ? { ...s, after: [] } : s)));
    expect(takes(out.steps, "b")).toBeUndefined();
    expect(out.lost).toEqual([{ title: "B", kinds: ["value"], values: ["Summary"] }]);
  });
  it("keeps a rework path while its order is drawn again, and drops it with its step", () => {
    const rework = { to: "a", when: "checked", max_rounds: 3 };
    const was = flow().map((s) => (s.id === "b" ? { ...s, rework } : s));
    const out = lost(was.map((s) => (s.id === "b" ? { ...s, after: [] } : s)), was);
    expect(out.steps.find((s) => s.id === "b")!.rework).toEqual(rework);
    expect(out.lost[0].kinds).toEqual(["value"]);
    expect(removeSteps(was, ["a"]).lost[0].kinds).toEqual(["rework", "value"]);
  });
  it("drops and names a value its step no longer hands over", () => {
    const out = lost(flow().map((s) => (s.id === "a" ? { ...s, gives: s.gives!.slice(1) } : s)));
    expect(out.lost).toEqual([{ title: "B", kinds: ["value"], values: ["Summary"] }]);
  });
  it("leaves no values on a step an agent no longer does", () => {
    const out = lost(flow().map((s) => (s.id === "a" ? { ...s, actor: { kind: "operator" } } : s)));
    expect(out.steps[0].gives).toBeUndefined();
    expect(takes(out.steps, "b")).toBeUndefined();
    expect(out.lost.map((l) => l.title)).toEqual(["B"]);
  });
  it("leaves what was already open, and every edit that wires nothing, alone", () => {
    const open = flow();
    open[1].takes = [{ from: "a.gone" }];
    const next = open.map((s) => (s.id === "c" ? { ...s, after: ["a"] } : s));
    expect(takes(lost(next, open).steps, "b")).toEqual([{ from: "a.gone" }]);
    const titled = open.map((s) => (s.id === "b" ? { ...s, title: "New" } : s));
    expect(lost(titled, open).steps).toBe(titled);
  });
  it("names it when the giving step is removed, and keeps it inside a copy", () => {
    expect(removeSteps(flow(), ["a"]).lost).toEqual([{ title: "B", kinds: ["value"], values: ["Summary"] }]);
    const at = placeSteps(flow());
    const both = pasteSteps(flow(), at, copySteps(flow(), ["a", "b"], at));
    expect(both.lost).toEqual([]);
    expect(takes(both.steps, both.ids[1])).toEqual([{ from: `${both.ids[0]}.summary` }]);
    const alone = pasteSteps(flow(), at, copySteps(flow(), ["b"], at));
    expect(alone.lost[0].kinds).toEqual(["value"]);
    expect(takes(alone.steps, alone.ids[0])).toBeUndefined();
  });
  it("takes one value away without the order", () => {
    expect(leave(flow()[1], "a.summary")).toEqual(agent("b", { after: ["a"] }));
  });
});

describe("the newer format", () => {
  const formats = (steps: Step[], format = 5) => {
    const draft = newDraft();
    const path = "flows/main.toml";
    draft.documents[path] = { ...(draft.documents[path] as Flow), format };
    const out = withSteps(draft, path, steps).documents;
    return [(out[MANIFEST] as Manifest).format, (out[path] as Flow).format];
  };
  it("comes with the first value, never before and never to an older workflow", () => {
    expect(formats([agent("a")])).toEqual([5, 5]);
    expect(formats(flow())).toEqual([6, 6]);
    expect(formats([agent("a")], 4)).toEqual([5, 4]);
  });
});

describe("an older workflow", () => {
  it("is upgraded before a checked value is given, never by giving it", () => {
    const steps = [agent("a", { outputs: ["branch"] }), agent("b", { after: ["a"] })];
    const given = give(steps, "a", "branch", "b");
    expect(given[1].takes).toEqual([{ from: "a.branch" }]);
    const at = (format: number): Flow => ({ format, title: "Flow", steps });
    for (const format of [1, 2, 3, 4]) expect(needsUpgrade(at(format), given)).toBe(true);
    expect(needsUpgrade(at(4), steps)).toBe(false);
    for (const format of [5, 6]) expect(needsUpgrade(at(format), given)).toBe(false);
  });
});

describe("room for values", () => {
  it("makes a step taller, and places the others clear of it", () => {
    const steps = [agent("a", { gives: Array.from({ length: 8 }, (_, i) => ({ name: `v${i}` })) }), agent("b")];
    const { positions } = graphLayout(steps);
    expect(positions.get("b")!.y).toBeGreaterThan(positions.get("a")!.y + nodeHeight(steps[0]));
    expect(nodeHeight(steps[1])).toBe(136);
    const [, y] = free([0, 200], [[0, 0, nodeHeight(steps[0])]]);
    expect(y).toBeGreaterThanOrEqual(nodeHeight(steps[0]));
  });
});
