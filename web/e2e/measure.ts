/** What a real browser can measure about a surface (#2624), as `workflows.spec.ts` does for the
 *  Workflows page: every control holds 44 px, nothing passes the right edge or is cut off, and
 *  text meets WCAG AA against the first opaque background behind it. */
import { expect, type Locator, type Page } from "@playwright/test";

import { animationsSettled } from "./nightjarShell";

/** Every control in `root` holds 44px; nothing passes the right edge; nothing scrolls sideways. */
export async function targetsAndOverflow(page: Page, root: string) {
  await animationsSettled(page);
  const report = await page.evaluate((sel) => {
    const scope = document.querySelector(sel)!;
    const small: string[] = [];
    for (const el of scope.querySelectorAll<HTMLElement>("button, select, input, textarea, summary, a")) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || getComputedStyle(el).visibility === "hidden") continue;
      // A link inside a sentence is running text, not a target of its own.
      if (el.tagName === "A" && el.closest("p")) continue;
      // A checkbox or radio is hit through its 44 px label row, and so is a switch inside a label
      // (a label activates the button it holds).
      const inLabelSwitch = el.getAttribute("role") === "switch" && !!el.closest("label");
      if (inLabelSwitch || (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio"))) {
        const row = el.closest("label")!.getBoundingClientRect();
        if (row.height < 43.99) small.push(`${inLabelSwitch ? "switch" : (el as HTMLInputElement).type} row ${Math.round(row.height)}`);
        continue;
      }
      if (r.height < 43.99 || (el.tagName === "BUTTON" && r.width < 43.99))
        small.push(`${el.tagName} "${(el.textContent || "").trim().slice(0, 30)}" ${Math.round(r.width)}×${Math.round(r.height)}`);
    }
    const clipped: string[] = [];
    for (const el of scope.querySelectorAll<HTMLElement>("h1, h2, li, p, [data-testid]")) {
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
export async function contrast(el: Locator): Promise<number> {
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

/** Every element `loc` matches meets AA (4.5:1). */
export async function meetsAA(loc: Locator) {
  const all = await loc.all();
  expect(all.length, "nothing to measure").toBeGreaterThan(0);
  for (const el of all)
    expect(await contrast(el), `${await el.textContent()}`).toBeGreaterThanOrEqual(4.5);
}
