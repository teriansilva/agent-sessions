/** Every notification row names its source (#2627, #2603 P7).
 *
 * The chip is the first thing in a row's foot: the kind word and the name. It is a link only when
 * the source has a page of its own and Open goes somewhere else; a removed workflow keeps its name,
 * is stamped and is not a link; a row the server gave no source (an older server) draws none.
 * Geometry, clipping and contrast are what a real browser measures, so this runs on both projects:
 * 44 px targets on the phone, nothing clipped or overflowing with a long name, AA contrast on both
 * themes.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { mockMissions } from "./mission-console";

const NOW = Math.floor(Date.now() / 1000);
const WF = "5d0e9c1a2b3c4d5e";
const GONE = "0123456789abcdef";
const MISSION = `msn_${"a".repeat(32)}`;
const LONG = "Keep the quarterly competitor pricing and availability report up to date for sales";

const CONFIG = {
  csrf: "x",
  new_session_engines: ["claude"],
  terminal_backend: "ws",
  auth_mode: "none",
  overview_expanded: [],
  projects_hidden: [],
  pulse: { configured: true },
};

const src = (kind: string, label: string, name = "", id = "", link = "", gone = false) => ({
  kind,
  id,
  name,
  label,
  link,
  gone,
});

const base = { project: "", engine: "", session_id: "", action_id: "", read: true };

const ROWS = [
  {
    ...base,
    id: "n1",
    ts: NOW - 120,
    read: false,
    title: "Price watch run",
    category: "needs_you",
    priority: "act",
    reason: "Asks you a question",
    session_id: "claude-api:7f3a",
    engine: "claude-api",
    needs_you: true,
    source: src("workflow", "Workflow", "Watch a price", WF, `/workflows/${WF}`),
  },
  {
    ...base,
    id: "n2",
    ts: NOW - 840,
    read: false,
    title: `Workflow failed: ${LONG}`,
    category: "automation",
    priority: "problem",
    reason: "failed: the session could not start (no agent signed in)",
    action_id: "automation:a81c:r1",
    source: src("workflow", "Workflow", LONG, WF, `/workflows/${WF}`),
  },
  {
    ...base,
    id: "n3",
    ts: NOW - 3600,
    read: false,
    title: "Workflow run stopped: Watch a price",
    category: "automation",
    priority: "problem",
    reason: "Stopped after 30 minutes, its time limit. The session and its files are kept.",
    action_id: `workflow:${WF}:stopped:r2`,
    source: src("workflow", "Workflow", "Watch a price", WF, `/workflows/${WF}`),
  },
  {
    ...base,
    id: "n4",
    ts: NOW - 10800,
    title: "Workflow finished: Watch a price",
    category: "automation",
    priority: "info",
    reason: "Its run reported a result. Open the workflow to read it.",
    action_id: `workflow:${WF}:finished:r3`,
    source: src("workflow", "Workflow", "Watch a price", WF, `/workflows/${WF}`),
  },
  {
    ...base,
    id: "n5",
    ts: NOW - 300,
    read: false,
    title: "Importer: tests fail after the schema change",
    category: "mission",
    priority: "act",
    reason: "mission supervisor",
    project: "importer",
    session_id: "codex:22b9",
    engine: "codex",
    escalation: true,
    source: src("mission", "Mission", "Ship the importer", MISSION, `/mission?m=${MISSION}`),
  },
  {
    ...base,
    id: "n6",
    ts: NOW - 1320,
    title: "Refactor the billing module",
    category: "needs_you",
    priority: "act",
    reason: "Waiting for your approval",
    project: "billing",
    session_id: "claude:abc1",
    engine: "claude",
    needs_you: true,
    source: src("session", "Session"),
  },
  {
    ...base,
    id: "n7",
    ts: NOW - 21600,
    title: "Automation failed: Nightly sync",
    category: "automation",
    priority: "problem",
    reason: "failed: exit 2",
    action_id: "automation:nightly:r9",
    source: src("automation", "Automation", "Nightly sync", "nightly", "/mission/automations/nightly"),
  },
  {
    ...base,
    id: "n8",
    ts: NOW - 172800,
    title: "Workflow failed: Old report",
    category: "automation",
    priority: "problem",
    reason: "failed: timed out",
    action_id: "automation:gone1:r1",
    source: src("workflow", "Workflow", "Old report", GONE, "", true),
  },
  {
    // A row the server sent without a source (an older server): drawn as before, no chip.
    ...base,
    id: "n9",
    ts: NOW - 200000,
    title: "claude is at 90% of its 5-hour limit",
    category: "limit",
    priority: "info",
    reason: "Resets in 40 minutes.",
    action_id: "usage:claude:5h:90",
  },
];

async function mockApp(page: Page, theme: "dark" | "light") {
  await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
  await page.route("**/api/config", (r) => r.fulfill({ json: CONFIG }));
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "t" } }));
  await page.route("**/api/prefs", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/engines", (r) => r.fulfill({ json: { engines: [] } }));
  await page.route("**/api/system", (r) => r.fulfill({ json: {} }));
  await page.route(/\/api\/folders(\?.*)?$/, (r) => r.fulfill({ json: { folders: [] } }));
  await page.route(/\/api\/projects($|\?)/, (r) => r.fulfill({ json: { projects: [] } }));
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({
      json: { sessions: [], next_offset: null, total: 0, facets: { projects: [], engines: [] } },
    }),
  );
  await page.route("**/api/pulse/orchestrator", (r) =>
    r.fulfill({ status: 500, json: { detail: "off" } }),
  );
  await page.route(/\/api\/pulse\/notifications$/, (r) =>
    r.fulfill({ json: { notifications: ROWS, unread: 4, uncertain: 0, settled: [] } }),
  );
  await mockMissions(page);
}

async function openPanel(page: Page): Promise<Locator> {
  await page.goto("/mission");
  await page.getByRole("button", { name: /^Notifications/ }).click();
  const panel = page.getByRole("dialog", { name: "Notifications" });
  await expect(panel.locator("li")).toHaveCount(ROWS.length);
  await panel.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  return panel;
}

/** The row whose TITLE matches: since #2745 a row's text starts with its type and priority, so an
 *  anchored pattern over the whole row would match nothing. */
const rowOf = (panel: Locator, title: string | RegExp) =>
  panel.locator("li").filter({
    has: panel.page().locator('[class*="_title_"]', { hasText: title }),
  });
const chip = (row: Locator) => row.getByTestId("notification-source");

/** WCAG contrast of a text element against the first opaque background behind it, with every
 *  translucent layer in between composited (an unread row's ground is a tint). */
async function contrast(el: Locator): Promise<number> {
  return el.evaluate((node) => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const rgba = (css: string) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    };
    const layers: number[][] = [];
    for (let n: Element | null = node; n; n = n.parentElement) {
      const bg = rgba(getComputedStyle(n).backgroundColor);
      if (bg[3] > 0) layers.push(bg);
      if (bg[3] === 255) break;
    }
    let bg = [255, 255, 255];
    for (const l of layers.reverse()) {
      const a = l[3] / 255;
      bg = bg.map((c, i) => l[i] * a + c * (1 - a));
    }
    const fg = rgba(getComputedStyle(node).color);
    const lum = ([r, g, b]: number[]) =>
      [r, g, b]
        .map((v) => v / 255)
        .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
        .reduce((acc, c, i) => acc + c * [0.2126, 0.7152, 0.0722][i], 0);
    const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  });
}

test("each row names its source, and links to it only when Open goes elsewhere", async ({ page }) => {
  await mockApp(page, "dark");
  const panel = await openPanel(page);

  // A workflow run's session: Open goes to the session, the chip to the workflow.
  const asks = rowOf(panel, "Price watch run");
  await expect(chip(asks)).toHaveText("WorkflowWatch a price");
  await expect(chip(asks)).toHaveAttribute("href", `/workflows/${WF}`);
  await expect(chip(asks)).toHaveAccessibleName("Workflow Watch a price");
  await expect(asks.getByTestId("notification-open")).toHaveAttribute("href", "/s/claude-api/7f3a");

  // A workflow's failure: Open is the automation's run history, the chip the workflow.
  const failed = rowOf(panel, /^Workflow failed: Keep/);
  await expect(chip(failed)).toHaveAttribute("href", `/workflows/${WF}`);
  await expect(failed.getByTestId("notification-open")).toHaveAttribute(
    "href",
    "/mission/automations/a81c",
  );

  // A workflow's own notice opens the workflow, so the chip is plain: one target, not two.
  for (const title of ["Workflow run stopped: Watch a price", "Workflow finished: Watch a price"]) {
    const r = rowOf(panel, title);
    await expect(r.getByTestId("notification-open")).toHaveAttribute("href", `/workflows/${WF}`);
    await expect(chip(r)).toHaveText("WorkflowWatch a price");
    expect(await chip(r).evaluate((el) => el.tagName)).toBe("SPAN");
  }

  const mission = rowOf(panel, /^Importer:/);
  await expect(chip(mission)).toHaveText("MissionShip the importer");
  await expect(chip(mission)).toHaveAttribute("href", `/mission?m=${MISSION}`);

  // A plain session is named by its kind; its project stays where it was.
  const session = rowOf(panel, "Refactor the billing module");
  await expect(chip(session)).toHaveText("Session");
  expect(await chip(session).evaluate((el) => el.tagName)).toBe("SPAN");
  await expect(session).toContainText("billing");

  // An automation's Open already is its page.
  const auto = rowOf(panel, "Automation failed: Nightly sync");
  await expect(chip(auto)).toHaveText("AutomationNightly sync");
  expect(await chip(auto).evaluate((el) => el.tagName)).toBe("SPAN");

  // A removed workflow keeps its name, is stamped, and is never a link.
  const gone = rowOf(panel, "Workflow failed: Old report");
  await expect(chip(gone)).toHaveText("WorkflowOld reportremoved");
  expect(await chip(gone).evaluate((el) => el.tagName)).toBe("SPAN");
  await expect(chip(gone).locator(".nj-stamp")).toHaveText("removed");

  // No source from the server: the row is drawn as before.
  const plain = rowOf(panel, /^claude is at 90%/);
  await expect(plain).toHaveCount(1);
  await expect(chip(plain)).toHaveCount(0);

  // The chip is on the row's first line, right after the type and priority words (#2745).
  const line = await asks
    .getByTestId("notification-source")
    .evaluate((el) => [...el.parentElement!.children].map((c) => (c as HTMLElement).dataset.testid ?? ""));
  expect(line.slice(0, 3)).toEqual(["notification-type", "notification-priority", "notification-source"]);

  // The link works: it leaves the panel for the workflow's page.
  await chip(asks).click();
  await expect(page).toHaveURL(new RegExp(`/workflows/${WF}$`));
});

for (const theme of ["dark", "light"] as const) {
  test(`targets, clipping and contrast with a long name (${theme})`, async ({ page }, testInfo) => {
    await mockApp(page, theme);
    const panel = await openPanel(page);
    const phone = testInfo.project.name === "mobile";
    const pb = (await panel.boundingBox())!;

    // Every source link is a real target: 44 px on the phone, 36 px with a pointer (as Open).
    const links = panel.locator('a[data-testid="notification-source"]');
    await expect(links).toHaveCount(3);
    for (const a of await links.all()) {
      const b = (await a.boundingBox())!;
      expect(b.height, await a.textContent() ?? "").toBeGreaterThanOrEqual(phone ? 44 : 36);
      expect(b.x).toBeGreaterThanOrEqual(pb.x);
      expect(b.x + b.width).toBeLessThanOrEqual(pb.x + pb.width + 0.5);
    }
    for (const a of await panel.getByTestId("notification-open").all())
      expect((await a.boundingBox())!.height).toBeGreaterThanOrEqual(phone ? 44 : 36);

    // Nothing scrolls sideways, the long name included. Since #2745 a row's lines are CUT, not
    // wrapped: whatever is narrower than its text must say so with an ellipsis, and nothing else
    // may clip.
    expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
    const clipped = await panel.locator("li, li *").evaluateAll((els) =>
      els
        .filter((el) => el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0)
        // Words for a screen reader only ("Unread, ", "Open: ") are clipped by design.
        .filter((el) => !el.classList.contains("nj-sr-only"))
        .filter((el) => getComputedStyle(el).overflowX !== "visible")
        .filter((el) => getComputedStyle(el).textOverflow !== "ellipsis")
        .map((el) => `${el.tagName}.${el.className}`),
    );
    expect(clipped).toEqual([]);
    const long = chip(rowOf(panel, /^Workflow failed: Keep/));
    await expect(long).toContainText(LONG);
    const lb = (await long.boundingBox())!;
    expect(lb.x + lb.width).toBeLessThanOrEqual(pb.x + pb.width + 0.5);

    // AA for every piece of text in every row: the type and priority words, the chip's kind and
    // name, the stamp, the project, the age, the title and the reason (the age was 3.6 to 4.2:1
    // before #2627).
    for (const li of await panel.locator("li").all()) {
      const texts = li.locator(
        '[data-testid="notification-type"], [data-testid="notification-priority"], [data-testid="notification-source"] > span, [class*="proj"], [class*="age"], [class*="title"], [class*="reason"]',
      );
      for (const el of await texts.all()) {
        const text = ((await el.textContent()) ?? "").trim();
        if (!text) continue;
        expect(await contrast(el), `${theme}: "${text}"`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
}

test("keyboard reaches a source link and it shows the focus ring", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === "mobile", "keyboard focus is a desktop check");
  await mockApp(page, "dark");
  const panel = await openPanel(page);
  const row = rowOf(panel, "Price watch run");
  const link = chip(row);
  // By keyboard, so the ring is the `:focus-visible` one: the chip, on the first line, comes just
  // before the row's dismiss.
  await row.getByRole("button", { name: /^Dismiss/ }).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(link).toBeFocused();
  expect(await link.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe("none");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/workflows/${WF}$`));
});
