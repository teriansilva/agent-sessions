import { describe, expect, it } from "vitest";
import { historyReducer, startHistory, type History } from "./boardHistory";
import { hqChanges, samePlaybook, takeDraft } from "./hqChanges";
import { MANIFEST, changedFrom, draftFiles, flowPath, type Draft, type Flow, type Step } from "./playbookDraft";

const MAIN = flowPath("main");
const step = (id: string, more: Partial<Step> = {}): Step => ({ id, title: id, actor: { kind: "operator" }, ...more });
const draft = (steps: Step[], more: Partial<Draft> = {}): Draft => ({
  files: { [MANIFEST]: "# m", [MAIN]: "# f", "README.md": "read", "prompts/a.md": "old" },
  documents: {
    [MANIFEST]: { format: 2, identity: { id: "x", name: "X" }, flows: { default: "main" } },
    [MAIN]: { format: 2, title: "Main", steps },
  },
  readme: "read",
  ...more,
});
const saved = draft([step("fix"), step("docs", { after: ["fix"] }), step("review", { after: ["docs"] })]);
/** What the card sends: HQ's draft as the server reads it. */
const sent = (d: Draft) => ({
  files: d.files as Record<string, string>,
  documents: d.documents,
  readme: d.readme,
});
const said = (a: Draft, b: Draft) => hqChanges(a, b).list.map((c) => `${c.kind} ${c.what} ${c.name}`.trim());
const withSteps = (d: Draft, steps: Step[]): Draft => ({
  ...d,
  documents: { ...d.documents, [MAIN]: { ...(d.documents[MAIN] as Flow), steps } },
});

describe("what HQ changed", () => {
  it("names an added, a renamed, a relinked and a removed step", () => {
    const next = draft([
      step("fix", { title: "Fix it" }),
      step("lint", { after: ["fix"] }),
      step("review", { after: ["lint"] }),
    ]);
    const out = hqChanges(saved, next);
    expect(said(saved, next)).toEqual([
      "changed step Fix it",
      "new step lint",
      "changed step review",
      "removed step docs",
    ]);
    expect(out.marks).toEqual({ [MAIN]: { fix: "changed", lint: "new", review: "changed" } });
  });

  it("sees a rework rule, a removed check and the order", () => {
    const rule = draft([step("fix"), step("review", { rework: { to: "fix", when: "ok", max_rounds: 3 } })]);
    const more = draft([step("fix"), step("review", { rework: { to: "fix", when: "ok", max_rounds: 4 } })]);
    expect(said(rule, more)).toEqual(["changed step review"]);
    const checked = draft([step("fix", { checklist: [{ key: "a", title: "A" }] })]);
    expect(said(checked, draft([step("fix")]))).toEqual(["changed step fix"]);
    expect(said(draft([step("a"), step("b")]), draft([step("b"), step("a")]))).toEqual(["changed order Main"]);
  });

  it("names workflows, details, inputs, README and other files", () => {
    const next: Draft = {
      ...saved,
      documents: {
        [MANIFEST]: { ...saved.documents[MANIFEST], identity: { id: "x", name: "Y" }, variables: [{ name: "v" }] },
        [flowPath("two")]: { format: 2, title: "Two", steps: [step("s")] },
      },
      readme: "new",
      others: { "prompts/a.md": "changed", "prompts/b.md": "added" },
    };
    expect(said(saved, next)).toEqual([
      "removed flow Main",
      "new flow Two",
      "new step s",
      "changed inputs",
      "changed details",
      "changed readme",
      "changed file prompts/a.md",
      "new file prompts/b.md",
    ]);
  });

  it("is silent about what says the same", () => {
    const same = draft([
      { after: [], actor: { kind: "operator" }, title: "fix", id: "fix" },
      step("docs", { after: ["fix"] }),
      step("review", { after: ["docs"] }),
    ]);
    expect(said(saved, same)).toEqual([]);
    expect(samePlaybook(saved, { ...same, files: {} , others: { "prompts/a.md": "old" } })).toBe(true);
  });
});

describe("HQ's draft on the canvas", () => {
  const theirs = draft([step("fix")], {
    files: { [MANIFEST]: "# m2", [MAIN]: "# f2", "README.md": "read", "prompts/b.md": "b" },
  });
  const put = (h: History) => {
    const next = takeDraft(h.present.draft, sent(theirs));
    return historyReducer(h, { type: "commit", draft: next, hq: hqChanges(h.present.draft, next) });
  };
  const start = startHistory(saved, true);

  it("is saved with its own files, and without the ones it removed", () => {
    const h = put(start);
    expect(changedFrom(h.present.draft, saved)).toBe(true);
    const files = draftFiles(h.present.draft, saved);
    expect(files["prompts/b.md"]).toBe("b");
    expect("prompts/a.md" in files).toBe(false);
    expect(files[MANIFEST]).toBe("# m");
  });

  it("names a removed TOML file that is no workflow as removed, once, and as new when it returns", () => {
    const CONFIG = "config.toml";
    const had = draft([step("fix")]);
    const withConfig: Draft = {
      ...had,
      files: { ...had.files, [CONFIG]: "a = 1" },
      documents: { ...had.documents, [CONFIG]: { a: 1 } },
    };
    const gone = takeDraft(withConfig, sent(had));
    expect(said(withConfig, gone)).toEqual([`removed file ${CONFIG}`]);
    expect(CONFIG in draftFiles(gone, withConfig)).toBe(false);
    expect(said(gone, takeDraft(gone, sent(had)))).toEqual([]);
    const back = takeDraft(gone, sent(withConfig));
    expect(said(gone, back)).toEqual([`new file ${CONFIG}`]);
    expect(draftFiles(back, withConfig)).toEqual(withConfig.files);
    const other = { ...withConfig, documents: { ...withConfig.documents, [CONFIG]: { a: 2 } } };
    expect(said(withConfig, takeDraft(withConfig, sent(other)))).toEqual([`changed file ${CONFIG}`]);
  });

  it("Undo brings back exactly what was there, files too", () => {
    const back = historyReducer(put(start), { type: "undo" });
    expect(back.present.draft).toEqual(saved);
    expect(back.present.hq).toBeUndefined();
    expect(changedFrom(back.present.draft, saved)).toBe(false);
    expect(historyReducer(back, { type: "redo" }).present.hq).toBeDefined();
  });

  it("Undo all goes back before HQ's change, over what was edited since; Redo brings it back", () => {
    let h = historyReducer(start, { type: "commit", draft: withSteps(saved, [step("mine")]) });
    h = put(h);
    h = historyReducer(h, { type: "commit", draft: withSteps(h.present.draft, [step("after")]) });
    expect(h.present.hq).toBeDefined();
    const back = historyReducer(h, { type: "undoHq" });
    expect((back.present.draft.documents[MAIN] as Flow).steps[0].id).toBe("mine");
    expect(back.future).toHaveLength(2);
  });

  it("of two drafts, Undo all takes back the last one only", () => {
    const one = put(start);
    const next = takeDraft(one.present.draft, sent(saved));
    const two = historyReducer(one, { type: "commit", draft: next, hq: hqChanges(one.present.draft, next) });
    const back = historyReducer(two, { type: "undoHq" });
    expect(back.present.hq).toBe(one.present.hq);
  });

  it("Keep and a save leave no mark anywhere", () => {
    const h = historyReducer(put(start), { type: "undo" });
    const kept = historyReducer(h, { type: "keepHq" });
    expect([...kept.past, kept.present, ...kept.future].some((b) => b.hq)).toBe(false);
    const stored = historyReducer(put(start), { type: "adopt", draft: theirs, keep: true });
    expect(stored.present.hq).toBeUndefined();
    // No earlier state knows the old text of the files it saved.
    expect(stored.past).toEqual([]);
  });
});

it("what was edited while a save had no answer never brings old files back", () => {
  const mine = withSteps(saved, [step("first")]);
  let h = historyReducer(startHistory(saved, true), { type: "commit", draft: mine });
  // Saved as `mine`; meanwhile the README was edited.
  h = historyReducer(h, { type: "commit", draft: { ...mine, readme: "later" } });
  const stored: Draft = { ...mine, files: { ...mine.files, [MAIN]: "# first" } };
  h = historyReducer(h, { type: "rebase", files: stored.files });
  const files = draftFiles(h.present.draft, stored);
  expect(files[MAIN]).toBe("# first");
  expect(files["README.md"]).toBe("later");
});
