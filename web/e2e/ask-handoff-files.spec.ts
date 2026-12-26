/** Files travel with HQ handoffs (#2572), in a real browser, desktop and mobile, dark and light.
 *
 *  What a DOM emulator cannot prove: that a card handing four long-named files to a session shows
 *  every COMPLETE name (wrapped, never cut or scrolled sideways) beside its kind and size, in both
 *  themes on a phone and a desktop; that its Start / Confirm keep the 44px floor with the extra
 *  row; that the quiet kind/size text keeps AA contrast on the card's face; and that a send whose
 *  file was taken back reads its failure, naming the file, after the confirm.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

import {
  decideRoute,
  minTarget,
  noSidewaysScroll,
  open,
  PID,
  shell,
} from "./askOperationShell";
import { openAsk, pickConversation } from "./askSidebar";

const FILES = [
  {
    name: "Meter_reading_water_upper_floor_Example-Street-12_2026-12-03_photo-from-phone.jpg",
    kind: "image",
    size: 2_211_840,
  },
  {
    name: "Meter_reading_power_ground_floor_and_shared_basement_December_2026.jpeg",
    kind: "image",
    size: 1_992_294,
  },
  {
    name: "Utility-contract-gas-and-power-confirmation-customer-number-redacted-pages-1-3.pdf",
    kind: "other",
    size: 348_160,
  },
  {
    name: "Deposit-account-statement-screenshot-with-balance-and-interest-November-2026.png",
    kind: "image",
    size: 839_680,
  },
];

function sessionCard(
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  const state = (over.state as string | undefined) ?? "pending";
  return {
    action_id: PID,
    kind: "session",
    title: "Rental flat",
    agent: "Claude — API",
    text: 'File the attached meter photos and the utility contract per the "File a receipt" routine.',
    state,
    engine: "claude-api",
    runtime: "api",
    bypass_default: false,
    bypass: null,
    can_bypass: false,
    session_key: "",
    reason: "",
    notice: "",
    can_start: state === "pending",
    can_dismiss: state === "pending",
    files: FILES,
    ...over,
  };
}

function sendCard(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action_id: PID,
    kind: "operation",
    op: "session.send",
    risk: "external",
    label: "Send to session",
    verb: "Send",
    title: "Rental · receipts",
    text: "Sends this as the session's next message: “File these too.”",
    needs: [],
    state: "pending",
    summary: "",
    reason: "",
    can_confirm: true,
    can_dismiss: true,
    files: FILES,
    ...over,
  };
}

/** Each element's content fits its own box: nothing is clipped or scrolls sideways inside. */
async function noOverflow(l: Locator) {
  const over = await l.evaluate((root) =>
    [root, ...Array.from(root.querySelectorAll("*"))]
      .filter(
        (el) =>
          el.scrollWidth > el.clientWidth + 1 &&
          getComputedStyle(el).overflowX !== "visible",
      )
      .map((el) => `${el.tagName}.${el.className}`),
  );
  expect(over).toEqual([]);
  const box = (await l.boundingBox())!;
  const vw = l.page().viewportSize()!.width;
  expect(box.x + box.width).toBeLessThanOrEqual(vw + 1);
}

/** WCAG contrast of an element's text against the face of the card it sits on (`--nj-face`). */
async function contrast(l: Locator, cardId: string): Promise<number> {
  return l.evaluate((el, id) => {
    const face = getComputedStyle(
      el.closest(`[data-testid="${id}"]`) as HTMLElement,
    )
      .getPropertyValue("--nj-face")
      .trim();
    const probe = document.createElement("span");
    probe.style.color = face;
    document.body.append(probe);
    const bg = getComputedStyle(probe).color;
    probe.remove();
    const fg = getComputedStyle(el).color;
    const rgb = (s: string) => {
      const n = (s.match(/[\d.]+/g) || []).map(Number).slice(0, 3);
      return s.startsWith("color(") ? n.map((v) => v * 255) : n;
    };
    const lum = ([r, g, b]: number[]) => {
      const f = (v: number) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const [a, b] = [lum(rgb(fg)), lum(rgb(bg))];
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }, cardId);
}

async function expectFiles(page: Page, card: Locator, cardId: string) {
  const rows = card.getByTestId("ask-card-files").locator("li");
  await expect(rows).toHaveCount(FILES.length);
  for (const [i, f] of FILES.entries()) {
    // The complete name, never an ellipsis or a cut.
    await expect(rows.nth(i)).toContainText(f.name);
  }
  await expect(rows.nth(0)).toContainText("image · 2.1 MB");
  await expect(rows.nth(2)).toContainText("file · 340.0 KB");
  expect(
    await contrast(rows.nth(0).locator("span").last(), cardId),
  ).toBeGreaterThanOrEqual(4.5);
  await noOverflow(card);
  await noSidewaysScroll(page);
}

for (const scheme of ["dark", "light"] as const) {
  test(`a session card names every file it hands over, whole, in ${scheme}`, async ({
    page,
  }) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), scheme);
    await shell(page, sessionCard());
    await page.goto("/dashboard");
    const panel = await openAsk(page);
    await pickConversation(panel);
    const card = panel.getByTestId("ask-session");
    await expect(card).toBeVisible();
    await expectFiles(page, card, "ask-session");
    await expect(card.getByTestId("ask-card-files-note")).toContainText(
      "copied to the session with its first message",
    );
    await minTarget(
      card.getByRole("button", {
        name: /Start API session in Rental flat/,
      }),
    );
  });

  test(`a send card names every file it hands over, whole, in ${scheme}`, async ({
    page,
  }) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), scheme);
    await shell(page, sendCard());
    const c = await open(page);
    await expectFiles(page, c, "ask-operation");
    await expect(c.getByTestId("ask-card-files-note")).toContainText(
      "copied to the session with this message",
    );
    await minTarget(c.getByTestId("ask-operation-confirm"));
  });
}

test("a send whose file was taken back reads its failure, naming the file", async ({
  page,
}) => {
  const fake = await shell(page, sendCard());
  const bodies = await decideRoute(fake, page, {
    state: "failed",
    summary: `Not sent: ${FILES[3].name} was taken back from the chat before it could be handed over. Nothing was sent.`,
  });
  const c = await open(page);
  await c.getByTestId("ask-operation-confirm").click();
  expect(bodies).toEqual([{ decision: "confirm" }]);
  const outcome = c.getByTestId("ask-operation-outcome");
  await expect(outcome).toContainText("taken back", { timeout: 20_000 });
  await expect(outcome).toContainText(FILES[3].name);
  // The files the card showed stay listed; the pending note does not.
  await expect(c.getByTestId("ask-card-files").locator("li")).toHaveCount(
    FILES.length,
  );
  await expect(c.getByTestId("ask-card-files-note")).toHaveCount(0);
  await noOverflow(c);
  await noSidewaysScroll(page);
});
