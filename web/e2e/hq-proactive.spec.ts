/** Settings → AI → HQ → Looks for ways to help (#2738, epic #2494 P16), in a real browser on
 *  desktop and phone: the switch ships off and says what turning it on means the first time;
 *  turning it on saves exactly that against the read revision; the settle time, the quiet-period
 *  look and the turn limit save together; a password change reads as held; a stale revision says
 *  so and offers Reload. Every control is a 44 px target, nothing is cut off or scrolls sideways,
 *  the text keeps AA contrast. A proactive conversation is tagged at its head (the tag opens these
 *  settings) and its turns open with why HQ woke, never a "You" bubble. Screenshots in both themes
 *  go to the test's output dir. */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { hqConversationPath } from "../src/lib/routes";
import { mockAskConversations, turnOf } from "./askStream";
import { mockShell } from "./callFixture";
import { animationsSettled } from "./nightjarShell";

const CONVO = "ask_" + "e".repeat(32);

async function proactive(
  page: Page,
  opts: { conflict?: boolean; state?: string; lastWake?: number | null } = {},
) {
  const writes: unknown[] = [];
  let revision = 4;
  let enabled = opts.state === "needs_consent";
  let settle = 10;
  let quiet = 4;
  let turn = 10;
  const view = () => ({
    enabled,
    state: opts.state === "needs_consent" ? "needs_consent" : enabled ? "on" : "off",
    settle_min: settle,
    quiet_look_h: quiet,
    turn_min: turn,
    revision,
    unreadable: false,
    last_wake: opts.lastWake === undefined ? 1766050000 : opts.lastWake,
    next_look: enabled ? { at: 1766080000, reason: "see whether the infra deploy check finished" } : null,
    conversation: opts.lastWake === null ? null : CONVO,
    today: 2,
    limits: { settle_min: 120, quiet_look_h: 48, turn_min: 60 },
  });
  await mockShell(page);
  await page.route("**/api/hq/proactive", async (r) => {
    if (r.request().method() === "GET") return r.fulfill({ json: view() });
    const body = r.request().postDataJSON() as Record<string, unknown>;
    writes.push(body);
    if (opts.conflict || body.revision !== revision)
      return r.fulfill({ status: 409, json: { detail: "changed elsewhere" } });
    if (typeof body.enabled === "boolean") enabled = body.enabled;
    if (typeof body.settle_min === "number") settle = body.settle_min;
    if (typeof body.quiet_look_h === "number") quiet = body.quiet_look_h;
    if (typeof body.turn_min === "number") turn = body.turn_min;
    revision += 1;
    return r.fulfill({ json: view() });
  });
  return writes;
}

async function targetsAndOverflow(page: Page, root: string) {
  await animationsSettled(page);
  const report = await page.evaluate((sel) => {
    const scope = document.querySelector(sel)!;
    const small: string[] = [];
    for (const el of scope.querySelectorAll<HTMLElement>("button, select, input, textarea, a")) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || getComputedStyle(el).visibility === "hidden") continue;
      if (el instanceof HTMLInputElement && el.type === "checkbox") {
        const row = el.closest("label")!.getBoundingClientRect();
        if (row.height < 43.99) small.push(`checkbox row ${Math.round(row.height)}`);
        continue;
      }
      if (r.height < 43.99 || (el.tagName === "BUTTON" && r.width < 43.99))
        small.push(`${el.tagName} "${(el.textContent || "").trim().slice(0, 30)}" ${Math.round(r.width)}×${Math.round(r.height)}`);
    }
    const clipped: string[] = [];
    for (const el of scope.querySelectorAll<HTMLElement>("h2, h3, li, p, label, [data-testid]")) {
      const r = el.getBoundingClientRect();
      if (r.width && r.right > document.documentElement.clientWidth + 0.5)
        clipped.push(`${el.tagName}.${el.dataset.testid ?? ""} right=${Math.round(r.right)}`);
      if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== "visible")
        clipped.push(`${el.tagName}.${el.dataset.testid ?? ""} cut ${el.scrollWidth}>${el.clientWidth}`);
    }
    const doc = document.scrollingElement!;
    return { small, clipped, docOverflow: doc.scrollWidth - doc.clientWidth };
  }, root);
  expect(report.small, "controls under 44px").toEqual([]);
  expect(report.clipped, "elements past the right edge or cut off").toEqual([]);
  expect(report.docOverflow, "document overflows horizontally").toBeLessThanOrEqual(0);
}

/** WCAG contrast of a text element against the first opaque background behind it. */
async function contrast(el: Locator): Promise<number> {
  return el.evaluate((node) => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    const rgba = (css: string) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    };
    let bgNode: Element | null = node;
    let bg = [0, 0, 0, 0];
    while (bgNode) {
      bg = rgba(getComputedStyle(bgNode).backgroundColor);
      if (bg[3] === 255) break;
      bgNode = bgNode.parentElement;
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

/** The page scrolls inside its own panel: a tall window lets one shot hold the whole section. */
async function tall(page: Page) {
  const vp = page.viewportSize()!;
  if (vp.height < 2600) await page.setViewportSize({ width: vp.width, height: 2600 });
}

async function open(page: Page, theme: string) {
  await page.goto("/settings/ai-hq#hq-proactive-h");
  await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
  const section = page.getByTestId("hq-proactive");
  await section.scrollIntoViewIfNeeded();
  return section;
}

for (const theme of ["dark", "light"] as const) {
  test(`looks for ways to help: first use, on, the limits · ${theme}`, async ({ page }, info) => {
    const writes = await proactive(page, { lastWake: null });
    const section = await open(page, theme);
    const sw = section.getByTestId("hq-proactive-switch");
    await expect(sw.getByRole("switch")).not.toBeChecked();
    await expect(sw).toContainText("HQ first looks after the quiet period");
    await expect(section.getByTestId("hq-proactive-status")).toContainText("has not looked on its own yet");
    await targetsAndOverflow(page, '[data-testid="hq-proactive"]');
    for (const el of [section.locator("h2"), sw.locator("span").first(), section.getByTestId("hq-proactive-status")])
      expect(await contrast(el), `${await el.textContent()}`).toBeGreaterThanOrEqual(4.5);
    await tall(page);
    await section.screenshot({ path: info.outputPath(`hq-proactive-off-${theme}.png`) });

    await sw.getByRole("switch").click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toEqual({ revision: 4, enabled: true });
    await expect(sw).toContainText(": on.");
    await expect(section.getByTestId("hq-proactive-status")).toContainText("see whether the infra deploy check finished");

    await expect(section.getByTestId("hq-proactive-limits-save")).toBeDisabled();
    await section.getByTestId("hq-proactive-settle").fill("15");
    await section.getByTestId("hq-proactive-turn").fill("20");
    await section.getByTestId("hq-proactive-limits-save").click();
    await expect.poll(() => writes.length).toBe(2);
    expect(writes[1]).toEqual({ revision: 5, settle_min: 15, quiet_look_h: 4, turn_min: 20 });
    await targetsAndOverflow(page, '[data-testid="hq-proactive"]');
    await section.screenshot({ path: info.outputPath(`hq-proactive-on-${theme}.png`) });
  });
}

test("looks for ways to help: a password change holds it", async ({ page }) => {
  await proactive(page, { state: "needs_consent" });
  const section = await open(page, "dark");
  await expect(section.getByTestId("hq-proactive-switch")).toContainText("your password changed");
  await expect(section.getByTestId("hq-proactive-switch")).toContainText("HELD");
  await expect(section.getByTestId("hq-proactive-open")).toHaveAttribute("href", hqConversationPath(CONVO));
});

test("looks for ways to help: a stale revision says so and offers Reload", async ({ page }) => {
  await proactive(page, { conflict: true });
  const section = await open(page, "dark");
  await section.getByTestId("hq-proactive-switch").getByRole("switch").click();
  await expect(section.getByRole("alert")).toContainText("changed elsewhere");
  await expect(section.getByRole("alert").getByRole("button", { name: "Reload" })).toBeVisible();
});

for (const theme of ["dark", "light"] as const) {
  test(`a proactive conversation: its head and why HQ woke · ${theme}`, async ({ page }, info) => {
    await mockShell(page);
    await mockAskConversations(page, [
      {
        id: CONVO,
        title: "Looking for ways to help",
        started_by_hq: { proactive: true },
        created_at: 10,
        updated_at: 30,
        turns: [
          {
            ...turnOf("[BattleLab, not the Commander: you are looking for ways to help …]", {
              answer: "The infra deploy failed again, so I started a session to find out why.",
            }),
            via: "initiative",
            initiative: { proactive: true, trigger: "event" },
          },
        ],
      },
    ]);
    await page.goto(hqConversationPath(CONVO));
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    const thread = page.getByTestId("hq-thread");
    const line = thread.getByTestId("ask-started-by-hq");
    await expect(line).toContainText("looking for ways to help · something happened");
    await expect(thread.getByRole("article", { name: "You" })).toHaveCount(0);
    await expect(thread).not.toContainText("not the Commander");
    const tag = thread.getByTestId("ask-started-tag");
    await expect(tag).toHaveAttribute("href", "/settings/ai-hq#hq-proactive-h");
    expect(await contrast(tag)).toBeGreaterThanOrEqual(4.5);
    expect(await contrast(line.locator("span").last())).toBeGreaterThanOrEqual(4.5);
    const doc = await page.evaluate(() => document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth);
    expect(doc).toBeLessThanOrEqual(0);
    await animationsSettled(page);
    await thread.screenshot({ path: info.outputPath(`hq-proactive-conversation-${theme}.png`) });
  });
}
