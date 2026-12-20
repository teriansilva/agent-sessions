/** Settings → AI → HQ → Safeguards (#2740, epic #2494 N5/N6 of comment 163551), in a real browser
 *  on desktop and mobile: Stop pauses HQ and Resume ends it; the runaway pause's limits save what
 *  was typed against the read revision (0 turns one off); the Ask me before list adds and removes
 *  items; a stale revision says so; an unreadable store says HQ does nothing on its own. Every
 *  control is a 44 px target, nothing is cut off or scrolls sideways, and the hint text meets AA
 *  contrast. Screenshots in both themes go to the test's output dir. */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { mockShell } from "./callFixture";
import { animationsSettled } from "./nightjarShell";

const LIMITS = {
  turns_hour: 10,
  sends_hour: 20,
  starts_hour: 10,
  acts_10min: 30,
  repeats_hour: 3,
  model_calls_day: 400,
};

async function safeguards(
  page: Page,
  opts: { conflict?: boolean; unreadable?: boolean; paused?: boolean } = {},
) {
  const saves: Record<string, unknown>[] = [];
  let revision = 3;
  let limits: Record<string, number> = { ...LIMITS };
  let askBefore: string[] = ["deleting files"];
  let paused: { at: number; reason: string; by: string } | null = opts.paused
    ? { at: 1_797_000_000, reason: "HQ acted on its own 30 times in 10 minutes", by: "guard" }
    : null;
  const view = () => ({
    revision,
    limits,
    limit_defaults: LIMITS,
    limit_max: 5000,
    usage: { turns_hour: 1, sends_hour: 2, starts_hour: 0, acts_10min: 4, repeats_hour: 1, model_calls_day: 41 },
    ask_before: askBefore,
    ask_before_max: 20,
    ask_before_chars: 200,
    paused,
    unreadable: opts.unreadable ?? false,
  });
  await mockShell(page);
  await page.route("**/api/hq/acts", (r) => r.fulfill({ json: { acts: [] } }));
  await page.route("**/api/hq/safeguards", async (r) => {
    if (r.request().method() === "GET") return r.fulfill({ json: view() });
    const body = r.request().postDataJSON() as Record<string, unknown>;
    saves.push(body);
    if (opts.conflict || body.revision !== revision)
      return r.fulfill({ status: 409, json: { detail: "changed elsewhere" } });
    if (body.limits) limits = { ...limits, ...(body.limits as object) };
    if (Array.isArray(body.ask_before)) askBefore = body.ask_before as string[];
    revision += 1;
    return r.fulfill({ json: view() });
  });
  await page.route(/\/api\/hq\/(stop|resume)$/, async (r) => {
    const url = new URL(r.request().url()).pathname;
    saves.push({ path: url });
    if (url.endsWith("/stop")) {
      paused = { at: 1_797_000_100, reason: "you stopped HQ", by: "app" };
      return r.fulfill({ json: { paused, stopped: 0, withdrawn: 0 } });
    }
    paused = null;
    return r.fulfill({ json: view() });
  });
  return saves;
}

async function targetsAndOverflow(page: Page, root: string) {
  await animationsSettled(page);
  const report = await page.evaluate((sel) => {
    const scope = document.querySelector(sel)!;
    const small: string[] = [];
    for (const el of scope.querySelectorAll<HTMLElement>("button, select, input, textarea, a")) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || getComputedStyle(el).visibility === "hidden") continue;
      // The shared dialog chrome's close: sized by HudDialog itself (44 px on touch).
      if (el.dataset.chrome === "close" && !matchMedia("(pointer: coarse)").matches) continue;
      if (el instanceof HTMLInputElement && el.type === "checkbox") {
        const row = el.closest("label")!.getBoundingClientRect();
        if (row.height < 43.99) small.push(`checkbox row ${Math.round(row.height)}`);
        continue;
      }
      if (r.height < 43.99 || (el.tagName === "BUTTON" && r.width < 43.99))
        small.push(`${el.tagName} "${(el.textContent || "").trim().slice(0, 30)}"`);
    }
    const clipped: string[] = [];
    for (const el of scope.querySelectorAll<HTMLElement>("h2, h3, p, label, [data-testid]")) {
      const r = el.getBoundingClientRect();
      if (r.width && r.right > document.documentElement.clientWidth + 0.5)
        clipped.push(`${el.tagName}.${el.dataset.testid ?? ""} right=${Math.round(r.right)}`);
    }
    const doc = document.scrollingElement!;
    return { small, clipped, overflow: doc.scrollWidth - doc.clientWidth };
  }, root);
  expect(report.small, "controls under 44px").toEqual([]);
  expect(report.clipped, "elements past the right edge").toEqual([]);
  expect(report.overflow, "the page scrolls sideways").toBeLessThanOrEqual(0);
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

test.describe("HQ safeguards settings", () => {
  test("Stop pauses HQ and Resume ends it; limits save; the list adds and removes", async ({
    page,
  }, info) => {
    const saves = await safeguards(page, { paused: true });
    await page.goto("/settings/ai-hq#hq-safeguards-h");
    const section = page.getByTestId("hq-safeguards");
    await expect(section.getByRole("heading", { name: "Safeguards" })).toBeVisible();
    const banner = section.getByTestId("hq-safeguards-paused");
    await expect(banner).toContainText("30 times in 10 minutes");
    await targetsAndOverflow(page, '[data-testid="hq-safeguards"]');
    for (const el of await section.locator("p").all()) {
      expect(await contrast(el), `${await el.textContent()}`).toBeGreaterThanOrEqual(4.5);
    }
    // The page scrolls inside its own panel: a tall window lets one shot hold the whole section.
    const vp = page.viewportSize()!;
    await page.setViewportSize({ width: vp.width, height: 2400 });
    for (const theme of ["dark", "light"]) {
      await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
      await section.screenshot({ path: info.outputPath(`safeguards-paused-${theme}.png`) });
    }
    await page.setViewportSize(vp);

    await section.getByTestId("hq-safeguards-resume").click();
    await expect(banner).toHaveCount(0);
    await section.getByTestId("hq-safeguards-stop").click();
    await expect(section.getByTestId("hq-safeguards-paused")).toContainText("you stopped HQ");
    expect(saves.map((x) => x.path)).toEqual(["/api/hq/resume", "/api/hq/stop"]);

    const sends = section.getByTestId("hq-safeguards-limit-sends_hour");
    await expect(sends).toHaveValue("20");
    await sends.fill("x");
    await expect(section.getByText("Each limit is a whole number from 0 to 5000.")).toBeVisible();
    await expect(section.getByTestId("hq-safeguards-limits-save")).toHaveCount(0);
    await sends.fill("0");
    await section.getByTestId("hq-safeguards-limits-save").click();
    await expect.poll(() => saves.at(-1)).toEqual({ revision: 3, limits: { sends_hour: 0 } });
    await expect(sends).toHaveValue("0");

    const list = section.getByTestId("hq-safeguards-ask-list");
    await expect(list).toContainText("deleting files");
    await section.getByTestId("hq-safeguards-ask-input").fill("sending to people outside");
    await section.getByTestId("hq-safeguards-ask-add").click();
    await expect.poll(() => saves.at(-1)).toEqual({
      revision: 4,
      ask_before: ["deleting files", "sending to people outside"],
    });
    await expect(list).toContainText("sending to people outside");
    await expect(section.getByTestId("hq-safeguards-ask-input")).toHaveValue("");
    await list.getByRole("button", { name: "Remove “deleting files”" }).click();
    await expect.poll(() => saves.at(-1)).toEqual({
      revision: 5,
      ask_before: ["sending to people outside"],
    });
    await expect(section.getByRole("status")).toHaveText("Saved.");
    await targetsAndOverflow(page, '[data-testid="hq-safeguards"]');
    await page.setViewportSize({ width: vp.width, height: 2400 });
    for (const theme of ["dark", "light"]) {
      await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
      await section.screenshot({ path: info.outputPath(`safeguards-${theme}.png`) });
    }
  });

  test("a stale revision says so and saves nothing more", async ({ page }) => {
    await safeguards(page, { conflict: true });
    await page.goto("/settings/ai-hq#hq-safeguards-h");
    const section = page.getByTestId("hq-safeguards");
    await section.getByTestId("hq-safeguards-ask-input").fill("paying anyone");
    await section.getByTestId("hq-safeguards-ask-add").click();
    await expect(section.getByRole("alert")).toContainText("changed elsewhere");
    await expect(section.getByTestId("hq-safeguards-ask-input")).toBeDisabled();
  });

  test("an unreadable store says HQ does nothing on its own", async ({ page }) => {
    await safeguards(page, { unreadable: true });
    await page.goto("/settings/ai-hq#hq-safeguards-h");
    const section = page.getByTestId("hq-safeguards");
    await expect(section.getByTestId("hq-safeguards-unreadable")).toContainText(
      "does nothing on its own",
    );
  });
});
