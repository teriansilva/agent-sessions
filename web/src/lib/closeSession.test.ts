/** "Close a session" (#2489): which automations qualify, and what a match needs. */
import { describe, expect, test } from "vitest";

import type { Automation } from "../types/automations";
import { blankForm, formFromAutomation, stepProblems, bodyFromForm, withTrigger, type EditorForm } from "./automations";
import { closeSources, defaultMatch, identityPaths, matchFields } from "./closeSession";

const ONCE = ["repository.full_name", "pull_request.number", "pull_request.head.sha"];
const MAPPED = {
  repo: { path: "repository.full_name", type: "text" as const },
  number: { path: "pull_request.number", type: "number" as const },
  sha: { path: "pull_request.head.sha", type: "text" as const },
  title: { path: "pull_request.title", type: "text" as const },
};

function source(over: { once?: string[]; mapped?: object; trigger?: object } = {}): Automation {
  return {
    id: "a1",
    name: "Review every pull request",
    trigger: over.trigger ?? { kind: "webhook", webhook_id: "w", once_per: over.once ?? ONCE },
    action: {
      kind: "start_session",
      engine: "claude-api",
      folder: "/r",
      message: { template_id: "t", values: {}, from_delivery: over.mapped ?? MAPPED },
    },
  } as unknown as Automation;
}

const form = (over: Partial<EditorForm> = {}): EditorForm => ({
  ...blankForm("UTC"),
  triggerKind: "webhook",
  webhookId: "w",
  when: [{ path: "review.user.login", op: "is", values: [{ text: "reviewer", type: "text" }] } as never],
  actionKind: "close_session",
  closeFrom: "a1",
  closeMatch: defaultMatch(source()),
  ...over,
});

describe("the item", () => {
  test("a known revision never says which thing it is", () => {
    expect(identityPaths(ONCE)).toEqual(ONCE.slice(0, 2));
    expect(identityPaths(["run.id"])).toEqual(["run.id"]);
    expect(identityPaths(["pull_request.head.sha"])).toEqual(["pull_request.head.sha"]);
  });

  test("the whole item is required, a commit narrows, anything else is no part of it", () => {
    const { fields, problem } = matchFields(source());
    expect(problem).toBe("");
    expect(fields.map((x) => [x.name, x.required])).toEqual([
      ["repo", true],
      ["number", true],
      ["sha", false],
    ]);
  });

  test.each([
    [{ once: [] }, /run once per/],
    [{ trigger: { kind: "manual" } }, /webhook/],
    [{ mapped: { number: MAPPED.number } }, /repository\.full_name/],
  ])("an automation that can't be matched says why: %o", (over, why) => {
    expect(matchFields(source(over)).problem).toMatch(why);
    expect(closeSources([source(over), source()])).toHaveLength(1);
  });
});

describe("the form", () => {
  test("what is saved, and read back", () => {
    const action = bodyFromForm(form()).action;
    expect(action).toEqual({
      kind: "plugin",
      plugin: "close_session",
      version: 1,
      inputs: { automation_id: "a1" },
      from_delivery: { repo: MAPPED.repo, number: MAPPED.number, sha: MAPPED.sha },
    });
    const back = formFromAutomation(
      { ...source(), action, trigger: bodyFromForm(form()).trigger } as unknown as Automation,
      "UTC",
    );
    expect([back.closeFrom, Object.keys(back.closeMatch)]).toEqual(["a1", ["repo", "number", "sha"]]);
  });

  test("it needs an event, an automation and a field each, and no message", () => {
    expect(stepProblems(form()).what).toEqual([]);
    expect(stepProblems(form({ when: [] })).what.join()).toMatch(/which events/);
    expect(stepProblems(form({ closeFrom: "" })).what.join()).toMatch(/whose sessions/);
    const m = { ...defaultMatch(source()), number: { path: "", type: "number" as const, choices: [] } };
    expect(stepProblems(form({ closeMatch: m })).what.join()).toMatch(/number: pick a field/);
  });

  test("a schedule can't close a session", () => {
    expect(withTrigger(form(), "schedule").actionKind).toBe("start_session");
  });
});
