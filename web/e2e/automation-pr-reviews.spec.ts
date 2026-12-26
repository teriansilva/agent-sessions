/** "Pull request reviews" in the wizard's step 2 (#2481), desktop and phone: when it is
 *  offered, what it refuses, and the body the page SENDS through the fake of `/api/automations`. */
import { expect, test, type Page } from "@playwright/test";

import { AUTOMATION_NEW_PATH } from "../src/lib/routes";
import { mockAutomations, targetsAndOverflow, toReview, wizardHeading, wizardNext } from "./automations";
import { mockRoster } from "./roster";
import { PR_SHAPE, mockWebhooks, webhook } from "./webhooks";

const HOOK = webhook({
  id: "3d4e5f6a7b8c9d0e",
  name: "chrononote",
  last_delivery_at: Math.floor(Date.now() / 1000) - 60,
  last_event: "pull request synchronized",
  last_shape: [
    ...PR_SHAPE,
    { path: "pull_request.number", type: "number" },
    { path: "pull_request.head.sha", type: "text" },
    { path: "pull_request.title", type: "text" },
    { path: "pull_request.body", type: "text" },
    { path: "pull_request.base.ref", type: "text" },
  ],
});

async function atEvents(page: Page, hook: Parameters<typeof mockWebhooks>[1][number] = HOOK) {
  const fake = await mockAutomations(page, { engines: [{ id: "claude-api", ok: true, reason: "" }] });
  await mockWebhooks(page, [hook]);
  await page.route("**/api/specialists", (r) => r.fulfill({ json: { specialists: [] } }));
  await mockRoster(page);
  await page.route("**/api/fs/dirs**", (r) =>
    r.fulfill({ json: { home: "/repo", path: "/repo", dirs: [] } }),
  );
  await page.goto(AUTOMATION_NEW_PATH);
  await page.getByTestId("trigger-kind").getByRole("button", { name: /When a webhook delivers/ }).click();
  await page.getByTestId("trigger-webhook").selectOption(hook.id);
  await wizardNext(page);
  await expect(wizardHeading(page)).toHaveText("Which events start it?");
  return fake;
}

test("offered only for a pull request revision, refuses a bad account, fits the screen", async ({ page }, info) => {
  await atEvents(page);
  await expect(page.getByTestId("pr-reviews")).toHaveCount(0);
  await page.getByTestId("once-revision").click();
  const block = page.getByTestId("pr-reviews");
  await expect(block.getByRole("heading", { name: "Pull request reviews (optional)" })).toBeVisible();
  const next = page.getByRole("button", { name: "Next", exact: true });
  await page.getByTestId("review-verdict").check();
  await expect(page.getByRole("status").filter({ hasText: "name the reviewer’s account" })).toBeVisible();
  await expect(next).toBeDisabled();
  await page.getByTestId("reviewer-account").fill("not an account!");
  await expect(page.getByRole("status").filter({ hasText: "not an account name" })).toBeVisible();
  await page.getByTestId("reviewer-account").fill("review-bot");
  await expect(next).toBeEnabled();
  await targetsAndOverflow(page, '[data-testid="pr-reviews"]');
  if (process.env.MOCKUP_DIR) {
    for (const scheme of ["dark", "light"] as const) {
      await page.evaluate((s) => document.documentElement.setAttribute("data-theme", s), scheme);
      await block.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${process.env.MOCKUP_DIR}/${info.project.name}-${scheme}.png` });
    }
  }
  // Another claim: the block goes, and with it what it would have sent.
  for (const p of ["head.sha", "title", "body", "base.ref"])
    await page.getByRole("button", { name: `Remove pull_request.${p}` }).click();
  await expect(block).toHaveCount(0);
  await expect(next).toBeEnabled();
});

test("what is sent", async ({ page }) => {
  const fake = await atEvents(page);
  await page.getByTestId("once-revision").click();
  await page.getByTestId("reviewer-account").fill("review-bot");
  await page.getByTestId("review-verdict").check();
  await wizardNext(page);
  await expect(wizardHeading(page)).toHaveText("What does it do?");
  await page.getByTestId("action-kind").getByRole("button", { name: /Start a session/ }).click();
  await page.getByTestId("session-engine").selectOption("claude-api");
  await page.getByRole("button", { name: "Choose…" }).click();
  await page.getByRole("dialog").getByRole("button", { name: /^Select/ }).click();
  await page.getByTestId("message-text").fill("Review the pull request");
  await toReview(page);
  await page.getByTestId("automation-name").fill("Review every PR");
  await page.getByTestId("editor-save").click();
  await expect(page.getByTestId("editor-notice")).toContainText("is off until you enable it");
  const sent = [...fake.requests].reverse().find((r) => r.method === "POST")!.body;
  const trigger = (sent as { trigger: Record<string, unknown> }).trigger;
  expect(trigger.done_when).toEqual({
    when: [
      {
        path: "review.type",
        op: "one_of",
        value: ["pull_request_review_approved", "pull_request_review_rejected"],
      },
      { path: "sender.login", op: "is", value: "review-bot" },
    ],
    same: [
      "repository.full_name",
      "pull_request.number",
      "pull_request.head.sha",
      "pull_request.title",
      "pull_request.body",
      "pull_request.base.ref",
    ],
  });
});

test("an issue revision offers the same, for a comment", async ({ page }) => {
  await atEvents(page, {
    ...HOOK,
    last_shape: ["action", "repository.full_name", "issue.title", "issue.body"]
      .map((path) => ({ path, type: "text" as const }))
      .concat([{ path: "issue.number", type: "number" as never }]),
  });
  await page.getByTestId("once-issue").click();
  const block = page.getByTestId("pr-reviews");
  await expect(block.getByRole("heading", { name: "Issue reviews (optional)" })).toBeVisible();
  await expect(block).toContainText("no comment from that account");
  await targetsAndOverflow(page, '[data-testid="pr-reviews"]');
});
