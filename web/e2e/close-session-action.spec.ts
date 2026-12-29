/** "Close a session" (#2489) in a real browser, desktop and mobile: an action a webhook starts. The
 *  automations that qualify, the whole item always matched, the commit a choice with its
 *  consequence, a source that was deleted, and the body the page sends. */
import { expect, test, type Page } from "@playwright/test";

import { AUTOMATION_NEW_PATH, automationEditPath } from "../src/lib/routes";
import { ACTION_GALLERY, mockActions } from "./actions";
import { automation, mockAutomations, targetsAndOverflow, toStep } from "./automations";
import { animationsSettled } from "./nightjarShell";
import { mockRoster } from "./roster";
import { PR_SHAPE, mockWebhooks, webhook } from "./webhooks";


const HOOK = webhook({
  id: "0a1b2c3d4e5f6a7b",
  name: "shop repo",
  last_delivery_at: Math.floor(Date.now() / 1000) - 60,
  last_event: "pull request review submitted",
  last_shape: [
    ...PR_SHAPE,
    { path: "repository.full_name", type: "text" },
    { path: "pull_request.head.sha", type: "text" },
    { path: "review.user.login", type: "text" },
  ],
});

const MATCH = {
  repo: { path: "repository.full_name", type: "text" },
  number: { path: "pull_request.number", type: "number" },
  sha: { path: "pull_request.head.sha", type: "text" },
};

const REVIEWS = automation({
  id: "a5e55e",
  name: "Review every pull request",
  trigger: {
    kind: "webhook",
    webhook_id: HOOK.id,
    once_per: ["repository.full_name", "pull_request.number", "pull_request.head.sha"],
  },
  action: {
    kind: "start_session",
    engine: "claude-api",
    model: null,
    folder: "/repo",
    bypass: false,
    message: { template_id: "t", values: {}, from_delivery: MATCH },
  },
} as never);

async function setup(page: Page, automations: unknown[]) {
  const fake = await mockAutomations(page, {
    engines: [{ id: "claude-api", ok: true, reason: "" }],
    automations: automations as never,
  });
  await mockActions(page, ACTION_GALLERY);
  await mockWebhooks(page, [HOOK]);
  await mockRoster(page);
  return fake;
}

async function toWhat(page: Page) {
  await page.goto(AUTOMATION_NEW_PATH);
  await page.getByTestId("trigger-kind").getByRole("button", { name: /When a webhook delivers/ }).click();
  await page.getByTestId("trigger-webhook").selectOption(HOOK.id);
  await toStep(page, "What does it do?");
  await page.getByTestId("action-kind-close_session").click();
}

test("the whole item is matched, the commit is a choice, and the footer stays reachable", async ({ page }, info) => {
  await setup(page, [REVIEWS]);
  await toWhat(page);
  const next = page.getByRole("button", { name: "Next", exact: true });
  await expect(page.getByText("say which events close a session").first()).toBeVisible();
  await page.getByTestId("close-from").selectOption({ label: "Review every pull request" });
  const row = (n: string) => page.locator(`[data-testid="close-match-field"][data-field="${n}"]`);
  for (const n of ["repo", "number"]) {
    await expect(row(n).getByRole("checkbox")).toBeChecked();
    await expect(row(n).getByRole("checkbox")).toBeDisabled();
  }
  await expect(row("repo").getByLabel("repo in this delivery")).toHaveValue("repository.full_name");
  await expect(page.getByTestId("close-unnarrowed")).toHaveCount(0);
  await expect(page.getByTestId("close-narrowed")).toContainText("not proof of which one was reviewed");
  await row("sha").getByRole("checkbox").uncheck();
  await expect(page.getByTestId("close-unnarrowed")).toContainText("a newer revision");
  await expect(row("sha").getByRole("textbox")).toHaveCount(0);
  await expect(page.getByTestId("close-what")).toContainText("waited for up to 2 minutes");
  await row("number").getByRole("combobox").fill("");
  await expect(page.getByText("number: pick a field of the delivery").first()).toBeVisible();
  await row("number").getByRole("combobox").fill("pull_request.number");
  await animationsSettled(page);
  await targetsAndOverflow(page, "main");
  if (info.project.name === "mobile") await page.setViewportSize({ width: 390, height: 560 });
  await next.scrollIntoViewIfNeeded();
  await expect(next).toBeInViewport();
});

test("with no automation that qualifies it says what is missing", async ({ page }) => {
  await setup(page, [automation({ id: "b1", name: "Nightly" } as never)]);
  await toWhat(page);
  await expect(page.getByTestId("close-no-source")).toContainText("must start a session from a webhook");
  await expect(page.getByTestId("close-from").getByRole("option")).toHaveCount(1);
  await expect(page.getByText("Choose whose sessions it closes").first()).toBeVisible();
});

test("a stored one whose automation was deleted says so", async ({ page }) => {
  const stored = automation({
    id: "c1",
    name: "Close the review",
    trigger: {
      kind: "webhook",
      webhook_id: HOOK.id,
      when: [{ path: "review.user.login", op: "is", value: "reviewer" }],
    },
    action: {
      kind: "plugin",
      plugin: "close_session",
      version: 1,
      inputs: { automation_id: "gone" },
      from_delivery: MATCH,
    },
  } as never);
  await setup(page, [stored]);
  await page.goto(automationEditPath("c1"));
  await toStep(page, "What does it do?");
  await expect(page.getByTestId("close-source-problem")).toContainText("was deleted");
});

test("it is not offered on a schedule", async ({ page }) => {
  await setup(page, [REVIEWS]);
  await page.goto(AUTOMATION_NEW_PATH);
  await toStep(page, "What does it do?");
  await expect(page.getByTestId("action-kind-close_session")).toHaveCount(0);
});

for (const scheme of ["dark", "light"] as const)
  test(`frames for the issue (${scheme})`, async ({ page }, info) => {
    test.skip(!process.env.CLOSE_SESSION_SHOTS, "only for the issue's mockup");
    await page.setViewportSize(
      info.project.name === "mobile" ? { width: 412, height: 2500 } : { width: 1280, height: 1640 },
    );
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await setup(page, [REVIEWS]);
    await toWhat(page);
    await page.getByTestId("close-from").selectOption({ label: "Review every pull request" });
    if (scheme === "light")
      await page.locator('[data-testid="close-match-field"][data-field="sha"]').getByRole("checkbox").uncheck();
    await page.evaluate((s) => document.documentElement.setAttribute("data-theme", s), scheme);
    await animationsSettled(page);
    await page.screenshot({ path: `${process.env.CLOSE_SESSION_SHOTS}/${info.project.name}-${scheme}.png` });
  });
