/** "Pull request reviews" (#2481): what the block writes, and that a rule it did not write stays. */
import { describe, expect, test } from "vitest";

import type { Automation, Trigger } from "../types/automations";
import {
  ISSUE_REVISION,
  PR_REVISION,
  blankForm,
  formFromAutomation,
  formTrigger,
  reviewProblems,
  reviewedKind,
  reviewerOfDoneWhen,
  verdictDoneWhen,
} from "./automations";

function form(extra: Partial<ReturnType<typeof blankForm>> = {}) {
  return {
    ...blankForm("UTC"),
    triggerKind: "webhook" as const,
    webhookId: "wh_1",
    actionKind: "start_session" as const,
    oncePer: [...PR_REVISION],
    ...extra,
  };
}

const stored = (trigger: Trigger): Automation =>
  ({ name: "x", trigger, action: null, policy: {} }) as unknown as Automation;

describe("the verdict rule", () => {
  test("is sent only when chosen, for a pull request revision and a started session", () => {
    const on = { reviewer: "review-bot", reviewVerdict: true };
    expect(formTrigger(form(on))).toMatchObject({ done_when: verdictDoneWhen("review-bot", PR_REVISION) });
    expect(formTrigger(form({ ...on, reviewVerdict: false }))).not.toHaveProperty("done_when");
    expect(formTrigger(form({ ...on, oncePer: ["pull_request.number"] }))).not.toHaveProperty("done_when");
    expect(formTrigger(form({ ...on, actionKind: "tell_hq" }))).not.toHaveProperty("done_when");
  });
  test("an issue's verdict is the reviewer's comment, and the comment's own time is no revision", () => {
    const oncePer = ["repository.full_name", "issue.number", "issue.updated_at"];
    const t = formTrigger(form({ reviewer: "review-bot", reviewVerdict: true, oncePer }));
    expect(t).toMatchObject({ done_when: { same: ["repository.full_name", "issue.number"] } });
    const back = formFromAutomation(stored(t), "UTC");
    expect([back.reviewer, back.reviewVerdict, back.doneWhenKept]).toEqual(["review-bot", true, null]);
  });
  test.each([
    [[...PR_REVISION], "pr"],
    [PR_REVISION.slice(0, 3), "pr"],
    [PR_REVISION.slice(0, 2), null],
    [[...ISSUE_REVISION], "issue"],
    [["repository.full_name", "issue.number", "comment.id"], null],
  ])("%j reviews %s", (paths, kind) => expect(reviewedKind(paths)).toBe(kind));
  test("round-trips", () => {
    const t = formTrigger(form({ reviewer: "review-bot", reviewVerdict: true }));
    const back = formFromAutomation(stored(t), "UTC");
    expect([back.reviewer, back.reviewVerdict, back.doneWhenKept]).toEqual(["review-bot", true, null]);
  });
  test("a rule this page did not write is kept as it is", () => {
    const own = { when: [{ path: "state", op: "is" as const, value: "done" }], same: ["pull_request.number"] };
    expect(reviewerOfDoneWhen(own, PR_REVISION)).toBe("");
    const t: Trigger = { kind: "webhook", webhook_id: "wh_1", once_per: PR_REVISION, done_when: own };
    const f = { ...formFromAutomation(stored(t), "UTC"), actionKind: "start_session" as const };
    expect(formTrigger(f)).toMatchObject({ done_when: own });
  });
  test.each([
    ["", "name the reviewer"],
    ["two words", "not an account name"],
    ["-dash", "not an account name"],
  ])("refuses the account %j", (reviewer, why) => {
    expect(reviewProblems(form({ reviewer, reviewVerdict: true })).join()).toContain(why);
  });
});
