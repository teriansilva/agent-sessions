/** The bell's panel is readable, compact and tappable (#1316, #2745).
 *
 * #1316: chrome at 8.4–8.7px, body text at 10.4–11.5px, five controls on one header line, a 30px
 * Open link and a translucent light drawer. #2745: a single row took ~175px, and nothing told a
 * decision an agent waits on from a usage limit, a shared session or an FYI. Every one of those is
 * computed style or box geometry, which jsdom cannot measure, so this is a real-browser spec on
 * both projects. The floors are the design doc's: the 14px body (§4), the `.hud-h` 11px chrome
 * spec, and the 44px touch floor (§8).
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { mockMissions } from "./mission-console";
import { TOUCH_FLOOR } from "./touchTarget";

const NOW = Math.floor(Date.now() / 1000);

const CONFIG = {
  csrf: "x",
  new_session_engines: ["claude"],
  terminal_backend: "ws",
  auth_mode: "none",
  overview_expanded: [],
  projects_hidden: [],
  pulse: { configured: true },
};

type Row = Record<string, unknown>;
const row = (id: string, read: boolean, extra: Row = {}): Row => ({
  id,
  title: "Awaiting your decision on the PR #20 merge path",
  reason:
    "Hermes approved, but the merge path needs a human call before the agent continues.",
  project: "a-rather-long-project-name-that-must-not-wrap-the-first-line-of-the-row",
  engine: "claude",
  session_id: `claude:abc${id}`,
  action_id: `act-${id}`,
  ts: NOW - 120,
  read,
  category: "needs_you",
  priority: "act",
  ...extra,
});

/** One row per priority, newest first, the way the server lists them (#2745). */
const ROWS = [
  row("1", false),
  row("2", false, {
    title: "Claude: 5-hour limit used up (100%)",
    reason: "Account work · resets 14:00",
    project: "",
    session_id: "",
    category: "limit",
    priority: "problem",
  }),
  row("3", true, {
    title: "Partner release prep",
    reason: "A paired instance shared a session with you",
    project: "",
    category: "shared",
    priority: "info",
  }),
];
const SETTLED = [{ ...row("s1", true), title: "Approved: continue the flaky-test fix" }];
const LIVE = ROWS.length;

async function mockApp(page: Page, theme: "dark" | "light", dismissed: unknown[] = [], read: unknown[] = []) {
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
  const list = { notifications: ROWS, unread: 2, uncertain: 0, settled: SETTLED };
  await page.route(/\/api\/pulse\/notifications$/, (r) => r.fulfill({ json: list }));
  await page.route(/\/api\/pulse\/notifications\/dismiss$/, async (r) => {
    dismissed.push(r.request().postDataJSON());
    await r.fulfill({ json: { ...list, dismissed: 1 } });
  });
  await page.route(/\/api\/pulse\/notifications\/read$/, async (r) => {
    read.push(r.request().postDataJSON());
    await r.fulfill({ json: { ...list, marked: 1 } });
  });
  await mockMissions(page);
}

async function openPanel(page: Page): Promise<Locator> {
  await page.goto("/mission");
  await page.getByRole("button", { name: /^Notifications/ }).click();
  const panel = page.getByRole("dialog", { name: "Notifications" });
  await expect(panel.locator("li")).toHaveCount(LIVE + SETTLED.length);
  await panel.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  return panel;
}

const live = (panel: Locator) => panel.locator("li[data-priority]");
const px = (l: Locator, prop: string) =>
  l.evaluate((el, p) => parseFloat(getComputedStyle(el).getPropertyValue(p)), prop);

for (const theme of ["dark", "light"] as const) {
  test(`every row says its type and priority, compactly (${theme})`, async ({ page }) => {
    await mockApp(page, theme);
    const panel = await openPanel(page);
    const rows = live(panel);
    await expect(rows).toHaveCount(LIVE);

    // The type word on every row, the priority word unless it is Info (#2745).
    const words = await rows.evaluateAll((els) =>
      els.map((el) => [
        el.querySelector('[data-testid="notification-type"]')?.textContent ?? "",
        el.querySelector('[data-testid="notification-priority"]')?.textContent ?? "",
      ]),
    );
    expect(words).toEqual([
      ["Needs you", "Act now"],
      ["Usage limit", "Problem"],
      ["Shared", ""],
    ]);

    // The rail carries the priority's colour: three different colours for three priorities.
    const rails = await rows.evaluateAll((els) =>
      els.map((el) => getComputedStyle(el, "::before").backgroundColor),
    );
    expect(new Set(rails).size).toBe(3);

    // Compact: a row is three short lines, not the ~175px it was. The title and the reason are
    // each ONE line, cut rather than wrapped, even with a long project name.
    for (const r of await rows.all()) {
      const b = (await r.boundingBox())!;
      expect(b.height).toBeLessThanOrEqual(100);
    }
    const first = rows.first();
    const title = first.getByText(/^Awaiting your decision/);
    const reason = first.getByText(/^Hermes approved/);
    for (const line of [title, reason]) {
      const lh = await px(line, "line-height");
      const h = (await line.boundingBox())!.height;
      expect(h).toBeLessThan(lh * 1.5);
    }

    // Readable: the title at the body size, the reason and chrome no smaller than the design's
    // row and chrome sizes.
    expect(await px(title, "font-size")).toBeGreaterThanOrEqual(14);
    expect(await px(reason, "font-size")).toBeGreaterThanOrEqual(12);
    expect(await px(first.getByText(/ago$/), "font-size")).toBeGreaterThanOrEqual(11);
    expect(await px(panel.getByText("Notifications", { exact: true }), "font-size")).toBeGreaterThanOrEqual(11);

    // Uncrammed: the list's actions sit on their own row BELOW the heading.
    const heading = (await panel.getByText("Notifications", { exact: true }).boundingBox())!;
    const markAll = (await panel.getByRole("button", { name: "Mark all read" }).boundingBox())!;
    expect(markAll.y).toBeGreaterThanOrEqual(heading.y + heading.height);

    // Breathing room: a row's text is inset at least 12px from the panel edge.
    const pb = (await panel.boundingBox())!;
    expect((await title.boundingBox())!.x - pb.x).toBeGreaterThanOrEqual(12);

    // No horizontal overflow.
    expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    for (const li of await panel.locator("li").all()) {
      const b = (await li.boundingBox())!;
      expect(b.x + b.width).toBeLessThanOrEqual(pb.x + pb.width + 1);
    }

    // A solid ground: page content must not read through the rows (light-theme drawer was 96%).
    const alpha = await panel.evaluate((el) => {
      const m = getComputedStyle(el).backgroundColor.match(/rgba?\(([^)]+)\)/);
      const parts = m ? m[1].split(",").map((s) => parseFloat(s)) : [];
      return parts.length === 4 ? parts[3] : 1;
    });
    expect(alpha).toBe(1);
  });
}

test("every control in the panel is a 44px target", async ({ page }, testInfo) => {
  await mockApp(page, "dark");
  const panel = await openPanel(page);
  const phone = testInfo.project.name === "mobile";
  const first = live(panel).first();

  const targets: Locator[] = [
    first.getByRole("button", { name: /^Dismiss:/ }),
    first.getByTestId("notification-open"),
    ...(await panel.getByRole("group", { name: "Show by priority" }).getByRole("button").all()),
  ];
  if (phone) {
    targets.push(panel.getByRole("button", { name: "Mark all read" }));
    targets.push(panel.getByRole("button", { name: "Clear all" }));
    targets.push(panel.getByRole("button", { name: "Close notifications" }));
  }
  for (const t of targets) {
    const b = (await t.boundingBox())!;
    const label = (await t.getAttribute("aria-label")) ?? (await t.textContent());
    expect(b.height, `${label} height`).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    expect(b.width, `${label} width`).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
  // Open is the title + reason block, named by what it does AND what it opens.
  await expect(first.getByTestId("notification-open")).toHaveAccessibleName(/^Open: Awaiting your decision/);
});

test("the priority filter narrows, acts on the shown rows only, and resets", async ({ page }) => {
  const dismissed: unknown[] = [];
  const read: unknown[] = [];
  await mockApp(page, "dark", dismissed, read);
  let panel = await openPanel(page);
  const chips = panel.getByRole("group", { name: "Show by priority" });

  // The counts cover every listed row.
  await expect(chips.getByRole("button")).toHaveText(["All 3", "Act now 1", "Problems 1", "Info 1"]);
  await expect(chips.getByRole("button", { name: "All 3" })).toHaveAttribute("aria-pressed", "true");

  await chips.getByRole("button", { name: /^Problems/ }).click();
  await expect(live(panel)).toHaveCount(1);
  await expect(live(panel).first()).toHaveAttribute("data-priority", "problem");

  // While filtered, the actions say "shown" and send the shown ids only, after the confirm.
  // Row 1 is unread too, but hidden: it must be in neither request.
  await panel.getByRole("button", { name: "Mark shown read" }).click();
  await expect.poll(() => read).toEqual([{ ids: ["2"] }]);
  await panel.getByRole("button", { name: "Clear shown" }).click();
  await expect(panel.getByText("Clear 1 shown?")).toBeVisible();
  await panel.getByRole("button", { name: "Yes" }).click();
  await expect.poll(() => dismissed).toEqual([{ ids: ["2"] }]);

  // A filter with nothing in it says so, offers the way back, and shows no actions.
  await page.unroute(/\/api\/pulse\/notifications$/);
  await page.route(/\/api\/pulse\/notifications$/, (r) =>
    r.fulfill({
      json: { notifications: [ROWS[0], ROWS[2]], unread: 1, uncertain: 0, settled: [] },
    }),
  );
  await page.keyboard.press("Escape"); // close
  await expect(panel).toHaveCount(0);
  await page.getByRole("button", { name: /^Notifications/ }).click(); // reopen: back to All
  panel = page.getByRole("dialog", { name: "Notifications" });
  await expect(panel.getByRole("button", { name: "All 2" })).toHaveAttribute("aria-pressed", "true");
  await panel.getByRole("button", { name: /^Problems/ }).click();
  await expect(panel.getByTestId("bell-filter-empty")).toContainText("Nothing at this priority.");
  await expect(panel.getByRole("button", { name: /^Clear/ })).toHaveCount(0);
  await panel.getByRole("button", { name: "Show all 2" }).click();
  await expect(live(panel)).toHaveCount(2);
});

/** Fully inside the panel horizontally, and at least `floor` in BOTH dimensions. */
async function assertTarget(panel: Locator, t: Locator, floor: number) {
  const pb = (await panel.boundingBox())!;
  const b = (await t.boundingBox())!;
  const label = (await t.getAttribute("aria-label")) ?? (await t.textContent());
  expect(b.height, `${label} height`).toBeGreaterThanOrEqual(floor);
  expect(b.width, `${label} width`).toBeGreaterThanOrEqual(floor);
  expect(b.x, `${label} left`).toBeGreaterThanOrEqual(pb.x - 0.5);
  expect(b.x + b.width, `${label} right`).toBeLessThanOrEqual(pb.x + pb.width + 0.5);
}

// The widths a Pixel 7 does not cover (Hermes on #1316, #2745): a narrow phone, the narrowest
// phone, and a 700px tablet. Since #1531 the drawer takes over at the shell's one phone line
// (800px). The armed `Clear all?` row, the settled `Clear` and the filter chips are what crowd.
for (const vp of [
  { name: "narrowest phone (320px)", width: 320, height: 640 },
  { name: "narrow phone (360px)", width: 360, height: 740 },
  { name: "tablet (700px)", width: 700, height: 900 },
]) {
  test(`${vp.name}: every state keeps 44px targets inside the panel`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "one pass per width is enough");
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await mockApp(page, "light");
    const panel = await openPanel(page);
    const first = live(panel).first();

    await assertTarget(panel, panel.getByRole("button", { name: "Mark all read" }), 44);
    await assertTarget(panel, panel.getByRole("button", { name: "Clear all" }), 44);
    await assertTarget(panel, first.getByRole("button", { name: /^Dismiss:/ }), 44);
    await assertTarget(panel, first.getByTestId("notification-open"), 44);
    await assertTarget(panel, panel.getByTestId("bell-clear-settled"), 44);
    await assertTarget(panel, panel.getByRole("button", { name: "Close notifications" }), 44);

    // The heading, the count and ✕ share one line without running into each other.
    const word = (await panel.getByText("Notifications", { exact: true }).boundingBox())!;
    const count = (await panel.getByText("2 unread", { exact: true }).boundingBox())!;
    const close = (await panel.getByRole("button", { name: "Close notifications" }).boundingBox())!;
    expect(word.x + word.width).toBeLessThanOrEqual(count.x);
    expect(count.x + count.width).toBeLessThanOrEqual(close.x);

    // Every filter chip is reachable, scrolled into view if the line is wider than the panel.
    const chips = panel.getByRole("group", { name: "Show by priority" });
    for (const chip of await chips.getByRole("button").all()) {
      await chip.scrollIntoViewIfNeeded();
      await assertTarget(panel, chip, 44);
    }
    await chips.getByRole("button", { name: /^Info/ }).click();
    await expect(live(panel)).toHaveCount(1);
    await chips.getByRole("button", { name: /^All/ }).click();

    // Armed: the confirm row holds its targets, stays on one line under the heading, and fits.
    await panel.getByRole("button", { name: "Clear all" }).click();
    await expect(panel.getByText("Clear all?")).toBeVisible();
    const yes = panel.getByRole("button", { name: "Yes" });
    const cancel = panel.getByRole("button", { name: "Cancel" });
    await assertTarget(panel, yes, 44);
    await assertTarget(panel, cancel, 44);
    const heading = (await panel.getByText("Notifications", { exact: true }).boundingBox())!;
    const yb = (await yes.boundingBox())!;
    const cb = (await cancel.boundingBox())!;
    expect(yb.y).toBeGreaterThanOrEqual(heading.y + heading.height);
    expect(Math.abs(yb.y - cb.y)).toBeLessThanOrEqual(1);
    expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await cancel.click();
    await expect(panel.getByRole("button", { name: "Mark all read" })).toBeVisible();
  });
}

test("keyboard reaches Open and shows the accent focus reticle", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "keyboard path is the desktop dropdown");
  await mockApp(page, "dark");
  const panel = await openPanel(page);
  const open = live(panel).first().getByTestId("notification-open");
  // Start inside the panel and Tab through it, so `:focus-visible` (a keyboard heuristic) applies.
  // The panel is portalled to <body>, so a Tab from the bell walks the rest of the page first.
  await panel.getByRole("button", { name: "Mark all read" }).focus();
  for (let i = 0; i < 12; i++) {
    if (await open.evaluate((el) => el === document.activeElement)) break;
    await page.keyboard.press("Tab");
  }
  await expect(open).toBeFocused();
  const outline = await open.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) };
  });
  expect(outline.style).toBe("solid");
  expect(outline.width).toBeGreaterThanOrEqual(1.5);
});
