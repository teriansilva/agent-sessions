import { expect, test, type Page } from "@playwright/test";

import { animationsSettled } from "./nightjarShell";
import { ID, mockStructuredGuidance } from "./structuredGuidanceFixture";
import { TOUCH_FLOOR } from "./touchTarget";

// #2567: an API session's head carries the terminal session's facts (LED · agent · project ·
// updated) and its actions, nothing crammed in between: who drives it moved into Properties and
// the bar above the composer. "Plan & tools" is "Properties", and its first tab, Session, is the
// session brief (recap) extended with what the session runs on: driver, login, model, permission
// mode, worker. It replaces the Recap action and its modal for an API pane. Desktop + mobile, both
// themes. Red on origin/main: the head had the driver chip and there was no Properties action.

const NOW = Math.floor(Date.now() / 1000);
const KEY = `claude-api:${ID}`;
const TITLE = "Fix paging drops rows when a filter is active";
const ROW = {
  id: KEY,
  engine: "claude-api",
  uuid: ID,
  short_uuid: ID.slice(0, 8),
  cwd: "/home/u/demo",
  project: { kind: "project", id: "p1", name: "BattleLab", color: "#ffb000" },
  last_mtime: NOW - 120,
  first_user_message: "Fix paging",
  title: TITLE,
  sticky: false,
  archived: false,
  ai_summary: "Filtering ran per page, so later pages lost rows. The fix filters first.",
  ai_recap: [
    "Reproduced the gap with a 120-session fixture.",
    "Moved the filter ahead of paging in `sessions.list`.",
    "Running the snapshot-pin regression test now.",
  ].join("\n"),
  reviewed_at: NOW - 60,
  review_excluded: false,
  intervention_required: false,
  has_draft: false,
};
const PLAN = {
  entries: [
    { text: "Reproduce the gap", status: "completed" },
    { text: "Filter before paging", status: "completed" },
    { text: "Add the regression test", status: "in_progress" },
    { text: "Update the invariant doc", status: "pending" },
  ],
  entries_at: NOW - 60,
};

type Options = {
  native?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  row?: Record<string, unknown>;
  /** The session-account answer; a status other than 200 answers `{detail}`. */
  account?: { status: number; json: Record<string, unknown> };
};

async function session(page: Page, theme: string, opts: Options = {}) {
  const fixture = await mockStructuredGuidance(page, "claude-api", "interrupt", theme);
  fixture.state.state = "idle";
  fixture.state.active_turn = "";
  fixture.state.turns[0].state = "completed";
  fixture.state.turns = [fixture.state.turns[0]];
  Object.assign(fixture.state.native, { plan: PLAN, ...opts.native });
  Object.assign(fixture.state, {
    model_requested: "claude-opus-4-5",
    effort_requested: "high",
    driver: { who: "commander", generation: 1, can_hand_back: false },
    presence: { count: 1, visitors: [], shared: true },
    ...opts.extra,
  });
  const row = { ...ROW, ...opts.row };
  await page.route("**/api/sessions?**", (r) =>
    r.fulfill({ json: { sessions: [row], next_offset: null, total: 1, facets: { projects: [], engines: [] } } }),
  );
  await page.route(new RegExp(`/api/sessions/claude-api(?::|%3A)${ID}$`), (r) => r.fulfill({ json: row }));
  const accountReads: string[] = [];
  const account = opts.account ?? { status: 200, json: { account: "a-1", label: "Work (marcus@example.com)" } };
  await page.route(/\/api\/agent-accounts\/claude\/session-account\?/, (r) => {
    accountReads.push(new URL(r.request().url()).searchParams.get("key") ?? "");
    return r.fulfill({ status: account.status, json: account.json });
  });
  const reviews: string[] = [];
  await page.route(new RegExp(`/api/sessions/claude-api(?::|%3A)${ID}/review$`), (r) => {
    reviews.push(r.request().method());
    return r.fulfill({
      json: {
        ai_summary: "Paging fixed; the regression test is green.",
        ai_recap: "Reproduced the gap.\nFiltered before paging.\nThe regression test passes.",
        intervention_required: false,
        intervention_reason: "",
        reviewed_at: NOW,
      },
    });
  });
  await page.goto(`/s/claude-api/${ID}`);
  await expect(page.getByTestId("structured-pane")).toBeVisible();
  return { fixture, reviews, accountReads };
}

const head = (page: Page) => page.getByTestId("structured-pane").locator("[data-panel-head]");

/** Properties is a head action: a chip when it fits, else in the head's one menu. */
async function openProperties(page: Page) {
  const chip = head(page).locator("[data-head-action='properties']");
  if (await chip.isVisible()) return chip.click();
  await page.getByRole("button", { name: /^(Actions for this session|More session actions)$/ }).first().click();
  await page.getByRole("menuitem", { name: "Show properties" }).click();
}

for (const theme of ["dark", "light"] as const) {
  test(`#2567: the head carries the terminal's facts only; Properties → Session is the extended recap (${theme})`, async ({ page }, info) => {
    await session(page, theme);
    // The head: LED, agent, project · updated, then the actions. No driver chip, no "shared"
    // presence chip, and no Recap action of its own (Properties holds the brief).
    await expect(head(page).locator("[data-head-led]")).toBeVisible();
    await expect(head(page)).toContainText("BattleLab");
    await expect(head(page).getByTestId("structured-driver")).toHaveCount(0);
    await expect(head(page).getByTestId("structured-present")).toHaveCount(0);
    await expect(head(page).getByRole("button", { name: /open session brief/i })).toHaveCount(0);
    // Every member of the facts run shows whole: nothing squeezed to "Battl…" or "SK".
    const clipped = await head(page)
      .locator("[class*='headLeft'] > *")
      .evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent));
    expect(clipped).toEqual([]);
    await page.screenshot({ path: info.outputPath(`properties-head-${theme}.png`) });

    await openProperties(page);
    const rail = page.getByTestId("api-rail");
    await expect(rail).toBeVisible();
    await animationsSettled(page);
    await expect(rail).toHaveAttribute("aria-label", "Properties");
    // Session first, selected; then Plan and Tools as before.
    await expect(rail.getByRole("tab")).toHaveText(["Session", "Plan 2/4", "Tools"]);
    await expect(rail.getByRole("tab", { name: "Session" })).toHaveAttribute("aria-selected", "true");
    const tab = rail.getByTestId("api-rail-session");
    await expect(tab.getByRole("heading", { name: TITLE })).toBeVisible();
    await expect(tab).toContainText("Filtering ran per page");
    await expect(rail.getByTestId("api-rail-driver")).toContainText("You’re driving");
    await expect(rail.getByTestId("api-rail-login")).toContainText("Work (marcus@example.com)");
    await expect(rail.getByTestId("api-rail-model")).toContainText("claude-opus-4-5 · high");
    await expect(rail.getByTestId("api-rail-permissions")).toContainText("Asks before acting");
    await expect(rail.getByTestId("api-rail-worker")).toContainText("worker live");
    await expect(rail.getByTestId("api-rail-presence")).toContainText("shared by link");
    await expect(rail.getByTestId("api-rail-recap").locator("li")).toHaveCount(3);
    for (const target of [rail.getByRole("tab", { name: "Session" }), rail.getByRole("button", { name: "Review now" }), rail.getByRole("button", { name: "Close properties" })]) {
      expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`properties-session-${theme}.png`) });
  });
}

test("#2567: one name for the brief — the merged menu offers Properties, never a second Session brief", async ({ page }) => {
  await session(page, "dark");
  const trigger = page.getByRole("button", { name: /^(Actions for this session|More session actions)$/ }).first();
  const chips = await head(page).locator("[data-head-action]").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? ""));
  await trigger.click();
  const items = await page.getByRole("menuitem").evaluateAll((els) => els.map((e) => `${e.getAttribute("aria-label") ?? ""} ${e.textContent}`));
  const all = [...chips, ...items];
  expect(all.filter((n) => /brief|recap/i.test(n))).toHaveLength(0);
  expect(all.filter((n) => /properties/i.test(n))).toHaveLength(1);
  await page.keyboard.press("Escape");
});

test("#2567: Review now refreshes the recap in place; HQ driving and the default login read right", async ({ page }) => {
  const { reviews } = await session(page, "dark", {
    extra: { driver: { who: "hq", generation: 2, conversation: { id: "c1", title: "Polish rollout" } } },
    account: { status: 200, json: { account: "default", label: "default login" } },
  });
  await openProperties(page);
  const rail = page.getByTestId("api-rail");
  await expect(rail.getByTestId("api-rail-driver")).toContainText("HQ driving");
  await expect(rail.getByTestId("api-rail-driver").getByRole("link")).toHaveAttribute("href", /c1/);
  await expect(rail.getByTestId("api-rail-login")).toContainText("Claude Code’s default login");
  await rail.getByRole("button", { name: "Review now" }).click();
  await expect(rail.getByTestId("api-rail-recap").locator("li").last()).toHaveText("The regression test passes.");
  await expect(rail.getByTestId("api-rail-session")).toContainText("Paging fixed");
  expect(reviews).toEqual(["POST"]);
});

test("#2567: the login is read only while Session is shown, once per showing, never on snapshot updates", async ({ page }) => {
  const { accountReads } = await session(page, "dark");
  // Closed: no read, however long the pane runs.
  await page.waitForTimeout(1500);
  expect(accountReads).toEqual([]);
  await openProperties(page);
  const rail = page.getByTestId("api-rail");
  await expect(rail.getByTestId("api-rail-login")).toContainText("Work (marcus@example.com)");
  // Snapshot / stream updates meanwhile ask nothing more.
  await page.waitForTimeout(1500);
  expect(accountReads).toEqual([KEY]);
  // Plan and Tools never ask.
  await rail.getByRole("tab", { name: /^Plan/ }).click();
  await rail.getByRole("tab", { name: /^Tools/ }).click();
  await page.waitForTimeout(500);
  expect(accountReads).toEqual([KEY]);
});

test("#2567: honest empty and unavailable states — no recap yet, a refused login lookup", async ({ page }, info) => {
  await session(page, "dark", {
    row: { ai_summary: "", ai_recap: "", reviewed_at: null },
    account: { status: 409, json: { detail: "this session's account was removed" } },
  });
  await openProperties(page);
  const rail = page.getByTestId("api-rail");
  await expect(rail.getByTestId("api-rail-session")).toContainText("No summary yet.");
  await expect(rail.getByTestId("api-rail-recap")).toContainText("No recap yet");
  await expect(rail.getByTestId("api-rail-session")).toContainText("not reviewed yet");
  // Refused: "Unavailable", never a guessed default login.
  await expect(rail.getByTestId("api-rail-login")).toHaveText(/Unavailable/);
  await expect(rail.getByTestId("api-rail-login")).not.toContainText("default");
  await animationsSettled(page);
  await page.screenshot({ path: info.outputPath("properties-empty-dark.png") });
});

test("#2567: an agent that holds no accounts runs on its own login (the documented 404)", async ({ page }) => {
  await session(page, "dark", { account: { status: 404, json: { detail: "this agent does not hold several accounts" } } });
  await openProperties(page);
  await expect(page.getByTestId("api-rail").getByTestId("api-rail-login")).toContainText("Claude Code’s own login");
});

for (const theme of ["dark", "light"] as const) {
  test(`#2567: at 400 px the retained signals fit — Skip permissions, a visitor, a long project name, HQ driving (${theme})`, async ({ page }, info) => {
    await page.setViewportSize({ width: 400, height: 860 });
    await session(page, theme, {
      row: { project: { kind: "project", id: "p1", name: "BattleLab customer onboarding redesign", color: "#ffb000" } },
      extra: {
        bypass: true,
        presence: { count: 2, visitors: [{ name: "Jana" }], shared: true },
        driver: { who: "hq", generation: 2, conversation: { id: "c1", title: "Polish the rollout notes for the release" } },
      },
    });
    // Skip permissions stays in the head (#1339): a session that never asks is never mistaken
    // for one that does. The visitor chip is there too, both whole.
    const skip = head(page).getByTestId("structured-bypass");
    const present = head(page).getByTestId("structured-present");
    await expect(skip).toBeVisible();
    await expect(present).toBeVisible();
    await expect(head(page).getByTestId("structured-driver")).toHaveCount(0);
    for (const chip of [skip, present]) {
      expect(await chip.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
    }
    // No member's box runs into the next (a long project name ellipsizes inside its own box, as on
    // a terminal), and the Actions trigger sits after all of them.
    const geo = await head(page).evaluate((h) => {
      const run = h.querySelector("[class*='headLeft']")!;
      const members = Array.from(run.children).filter((k) => getComputedStyle(k).display !== "none");
      const overlaps = members
        .slice(0, -1)
        .map((k, i) => k.getBoundingClientRect().right - members[i + 1].getBoundingClientRect().left);
      const last = members[members.length - 1].getBoundingClientRect().right;
      const trigger = h.querySelector("[data-testid='head-actions-menu'], [data-fit-width]")!.getBoundingClientRect().left;
      return { overlaps, last, trigger };
    });
    for (const o of geo.overlaps) expect(o).toBeLessThanOrEqual(0.5);
    expect(geo.last).toBeLessThanOrEqual(geo.trigger + 0.5);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`properties-stress-head-${theme}.png`) });
    await openProperties(page);
    const rail = page.getByTestId("api-rail");
    await animationsSettled(page);
    await expect(rail.getByTestId("api-rail-driver")).toContainText("HQ driving");
    // The conversation's name reads whole (wrapped), never clipped by the chip.
    const chip = rail.getByTestId("structured-driver");
    expect(await chip.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
    await expect(rail.getByTestId("api-rail-permissions")).toContainText("Skip permissions");
    await expect(rail.getByTestId("api-rail-presence")).toContainText("You + 1 via public link");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`properties-stress-session-${theme}.png`) });
  });
}
