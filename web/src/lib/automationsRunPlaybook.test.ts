/** "Run a playbook" in the wizard's form (#2221 P3): what the form sends is exactly the stored
 *  plugin shape, the item's mapping is three typed fields and nothing else, and a stored one reads
 *  back into the same form. */
import { describe, expect, it } from "vitest";

import type { Automation } from "../types/automations";
import {
  blankForm,
  formAction,
  formFromAutomation,
  ledgerWords,
  stepProblems,
  validRepoAddress,
  withTrigger,
  type EditorForm,
} from "./automations";

type PluginShape = { inputs: Record<string, unknown> };

const TEAM = { "o1.fix": { id: "fixer", version: 1 }, "o1.review": { id: "reviewer", version: 3 } };

function form(over: Partial<EditorForm>): EditorForm {
  return {
    ...blankForm("UTC"),
    actionKind: "run_playbook",
    triggerKind: "manual",
    projectId: "p1",
    playFlow: "review",
    playTeam: TEAM,
    ...over,
  };
}

const hooked = (over: Partial<EditorForm> = {}) =>
  form({
    triggerKind: "webhook",
    webhookId: "0a1b2c3d4e5f6a7b",
    playItem: "pull_request",
    playRepos: "https://forge.example/org/app\n\n https://forge.example/org/site ",
    ...over,
  });

describe("run_playbook", () => {
  it("sends the project, the procedure, the team and who approves; nothing about an item", () => {
    expect(formAction(form({}))).toEqual({
      kind: "plugin",
      plugin: "run_playbook",
      version: 1,
      inputs: { project_id: "p1", flow_id: "review", team: TEAM, start: "approval" },
    });
  });

  it("names the item with three typed fields of the delivery and the approved repositories", () => {
    expect(formAction(hooked({ playVariable: "work_branch", playPerItem: 2 }))).toEqual({
      kind: "plugin",
      plugin: "run_playbook",
      version: 1,
      inputs: {
        project_id: "p1",
        flow_id: "review",
        team: TEAM,
        start: "approval",
        item: "pull_request",
        per_item: 2,
        variable: "work_branch",
      },
      from_delivery: {
        repo: {
          path: "repository.html_url",
          type: "choice",
          choices: ["https://forge.example/org/app", "https://forge.example/org/site"],
        },
        number: { path: "pull_request.number", type: "number" },
        revision: { path: "pull_request.head.sha", type: "text" },
      },
    });
  });

  it("leaves the revision out when none is named, and an issue picks no branch", () => {
    const a = formAction(hooked({ playItem: "issue", playRevisionPath: " ", playVariable: "work_branch" }));
    expect(a).toMatchObject({ inputs: { item: "issue" } });
    expect((a as { inputs: Record<string, unknown> }).inputs).not.toHaveProperty("variable");
    expect(Object.keys((a as { from_delivery: object }).from_delivery)).toEqual(["repo", "number"]);
  });

  it("reads a stored one back into the same form", () => {
    const action = formAction(hooked({ playStart: "unattended", playPerItem: 7 }));
    const stored = {
      name: "n",
      trigger: { kind: "webhook", webhook_id: "0a1b2c3d4e5f6a7b" },
      action,
      policy: null,
    } as unknown as Automation;
    const f = formFromAutomation(stored, "UTC");
    expect(f.actionKind).toBe("run_playbook");
    expect(f.playStart).toBe("unattended");
    expect(f.playTeam).toEqual(TEAM);
    expect(f.playRepos).toBe("https://forge.example/org/app\nhttps://forge.example/org/site");
    expect(formAction(f)).toEqual(action);
  });

  it("sends who closes only when the mission closes itself, and the wake-only conditions", () => {
    expect((formAction(form({ playClose: "operator" })) as PluginShape).inputs).not.toHaveProperty("close");
    expect((formAction(form({ playClose: "routine" })) as PluginShape).inputs.close).toBe("routine");
    expect((formAction(form({ bypass: false })) as PluginShape).inputs).not.toHaveProperty("bypass");
    expect((formAction(form({ bypass: true })) as PluginShape).inputs.bypass).toBe(true);
    const wake = [
      { path: "review.state", op: "exists" as const, values: [] },
      { path: "action", op: "is" as const, values: [{ text: "reviewed", type: "text" as const }] },
    ];
    const a = formAction(hooked({ playWake: wake, playClose: "routine" })) as PluginShape;
    expect(a.inputs.wake_when).toEqual([
      { path: "review.state", op: "exists" },
      { path: "action", op: "is", value: "reviewed" },
    ]);
    // …and both read back.
    const stored = {
      name: "n",
      trigger: { kind: "webhook", webhook_id: "0a1b2c3d4e5f6a7b" },
      action: a,
      policy: null,
    } as unknown as Automation;
    const f = formFromAutomation(stored, "UTC");
    expect(f.playClose).toBe("routine");
    expect(formAction(f)).toEqual(a);
    // No item, no wake: there is nothing a wake could be about.
    expect((formAction(form({ playWake: wake })) as PluginShape).inputs).not.toHaveProperty("wake_when");
    expect(withTrigger(hooked({ playWake: wake }), "manual").playWake).toEqual([]);
  });

  it("holds the step for a wake-only condition that names no field or has no value", () => {
    const bad = hooked({ playWake: [{ path: "", op: "exists", values: [] }] });
    expect(stepProblems(bad).what).toContain(
      "Wake-only condition 1: pick a field of the delivery (like pull_request.draft)",
    );
    const empty = hooked({ playWake: [{ path: "action", op: "is", values: [] }] });
    expect(stepProblems(empty).what).toContain("Wake-only condition 1: give it a value");
  });

  it("a trigger that is not a webhook runs for no item", () => {
    const f = withTrigger(hooked(), "manual");
    expect(f.playItem).toBe("");
    expect(formAction(f)).not.toHaveProperty("from_delivery");
  });

  it("holds the step until a project and a procedure are chosen", () => {
    expect(stepProblems(form({ projectId: "" })).what).toContain("Choose a project");
    expect(stepProblems(form({ playFlow: "" })).what).toContain("Choose a procedure");
    expect(stepProblems(form({})).what).toEqual([]);
  });

  it("holds the Limits step until an unattended run has an expiry at most 30 days ahead", () => {
    const soon = Date.now() / 1000 + 7 * 86400;
    const far = Date.now() / 1000 + 60 * 86400;
    const why = "An unattended run needs an expiry at most 30 days ahead";
    expect(stepProblems(form({ playStart: "unattended" })).limits).toEqual([why]);
    expect(stepProblems(form({ playStart: "unattended", expiresAt: far })).limits).toEqual([why]);
    expect(stepProblems(form({ playStart: "unattended", expiresAt: soon })).limits).toEqual([]);
    // The What step is not held by it: the expiry is set one step later.
    expect(stepProblems(form({ playStart: "unattended" })).what).toEqual([]);
    expect(stepProblems(form({})).limits).toEqual([]);
  });

  it("asks for repository addresses, fields of the delivery and a count in range", () => {
    expect(stepProblems(hooked({ playRepos: "" })).what).toContain(
      "Name at least one repository an item may come from",
    );
    expect(stepProblems(hooked({ playRepos: "org/app" })).what[0]).toContain("is not a repository address");
    expect(stepProblems(hooked({ playNumberPath: "" })).what).toContain("Number: pick a field of the delivery");
    expect(stepProblems(hooked({ playPerItem: 0 })).what).toContain("Runs per item: a whole number from 1 to 20");
    expect(stepProblems(hooked()).what).toEqual([]);
  });
});

describe("validRepoAddress", () => {
  it.each([
    ["https://forge.example/org/app", true],
    ["https://forge.example:3000/org/sub/app", true],
    ["org/app", false],
    ["https://forge.example/org", false],
    ["https://user:pw@forge.example/org/app", false],
    ["https://forge.example/org/app?x=1", false],
    ["ssh://forge.example/org/app", false],
  ])("%s → %s", (raw, ok) => {
    expect(validRepoAddress(raw)).toBe(ok);
  });
});

describe("ledgerWords", () => {
  it("says whether a run is going, how the last one ended and how many it had", () => {
    expect(ledgerWords({ state: "open", outcome: "started", sorties: 1 })).toBe("a run is going · 1 run");
    expect(ledgerWords({ state: "open", outcome: "review", sorties: 2 })).toBe("waiting for your review · 2 runs");
    expect(ledgerWords({ state: "closed", outcome: "ok", sorties: 3 })).toBe("done · 3 runs");
    expect(ledgerWords({ state: "closed", outcome: "cleared", sorties: 1 })).toBe("cleared by you · 1 run");
    expect(ledgerWords({ state: "unknown", outcome: "interrupted", sorties: 1 })).toBe("outcome unknown · 1 run");
  });
});
