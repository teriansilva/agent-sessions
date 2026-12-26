/** HQ's ONE report back per batch of handed-out work (#2727, epic #2494 P3), in a real browser,
 *  desktop and phone, dark and light.
 *
 *  What a DOM emulator cannot show: the report is one plain HQ message (#2494 N1/N2) in the
 *  thread after the turn that handed the work out and before a later question; each session's
 *  words are a labelled quote; an open question is asked in plain words with its options and the
 *  recommendation, and nothing is a button: the Commander replies; the sessions' Open links hold
 *  44 px; text meets AA; nothing is clipped or scrolls sideways.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";

import { openAsk, pickConversation } from "./askSidebar";
import { mockAskConversations, turnOf, type FakeConversation } from "./askStream";
import { animationsSettled } from "./nightjarShell";
import { TOUCH_FLOOR } from "./touchTarget";

const K1 = "claude-api:aaaaaaaa-1111-4111-8111-111111111111";
const K2 = "claude-api:bbbbbbbb-2222-4222-8222-222222222222";
const K3 = "claude-api:cccccccc-3333-4333-8333-333333333333";
const RID = "0123456789abcdef";

async function mockShell(page: Page, seed: FakeConversation[]) {
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        auth_mode: "none",
        username: null,
        terminal_backend: "ws",
        pulse: { configured: true },
        new_session_engines: ["claude"],
        onboarded: true,
      },
    }),
  );
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({
      json: { sessions: [], total: 0, next_offset: null, facets: { projects: [], engines: [] } },
    }),
  );
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/engines", (r) => r.fulfill({ json: { engines: [] } }));
  await page.route(/\/api\/projects($|\?)/, (r) => r.fulfill({ json: { projects: [] } }));
  await page.route(/\/api\/pulse$/, (r) =>
    r.fulfill({ json: { cards: [], generated_at: 1, window_days: 3 } }),
  );
  await page.route("**/api/pulse/notifications", (r) =>
    r.fulfill({ json: { notifications: [], unread: 0, uncertain: 0, settled: [] } }),
  );
  await page.route("**/api/missions**", (r) =>
    r.fulfill({
      json: { missions: [], total: 0, next_offset: null, facets: { projects: [], states: [] } },
    }),
  );
  return mockAskConversations(page, seed);
}

function conversation(live = true): FakeConversation {
  const first = turnOf("This week's rental stuff, please file it.", {
    answer: "Handed to three sessions. I'll report back once they are done.",
  });
  const second = turnOf("anything else today?", { answer: "Nothing waits." });
  // Written between the two turns: after the first was asked, before the second.
  const at = first.asked_at + 0.5;
  return {
    id: "ask_" + "b".repeat(32),
    created_at: 1,
    updated_at: 2,
    turns: [first, second],
    reports: [
      {
        event_id: "e".repeat(32),
        for_turn: first.turn_id,
        reason: "all",
        opened_at: at - 0.1,
        ts: at,
        more: 0,
        members: [
          {
            key: K1,
            title: "Vermietung",
            state: "done",
            said: "Filed 5 items: deposit account (€1,104.18), 4 meter readings, swb contracts. Ledgers updated.",
            said_from: "report",
          },
          {
            key: K2,
            title: "Nebenkosten 2026",
            state: "done",
            said: "Booked the swb contract (water, upper flat) under 2026 operating costs.",
            said_from: "reply",
          },
          {
            key: K3,
            title: "Mieterliste",
            state: "asks",
            report_id: RID,
            question:
              "Achim Zweering no longer lives there. Remove him from the tenant list now, or at the end of the month?",
            options: ["Now", "At the end of the month"],
            recommended: "Now",
            answer: { live },
          },
        ],
      },
    ],
  };
}

/** Every control in `root` holds 44 px; nothing passes the right edge; nothing scrolls sideways. */
async function targetsAndOverflow(page: Page, root: Locator) {
  await animationsSettled(page);
  const report = await root.evaluate((scope) => {
    const small: string[] = [];
    for (const el of scope.querySelectorAll<HTMLElement>("button, a")) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (r.height < 43.99) small.push(`${el.tagName} "${el.textContent?.trim()}" ${r.height}`);
    }
    const clipped: string[] = [];
    for (const el of scope.querySelectorAll<HTMLElement>("p, span, [data-testid]")) {
      const r = el.getBoundingClientRect();
      if (r.width && r.right > document.documentElement.clientWidth + 0.5)
        clipped.push(`${el.tagName}.${el.dataset.testid ?? ""} past the edge`);
    }
    const doc = document.scrollingElement!;
    return { small, clipped, overflow: doc.scrollWidth - doc.clientWidth };
  });
  expect(report.small, "controls under 44px").toEqual([]);
  expect(report.clipped, "text past the right edge").toEqual([]);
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
    // Composite every translucent layer over the first opaque one behind it.
    const layers: number[][] = [];
    let n: Element | null = node;
    while (n) {
      const c = rgba(getComputedStyle(n).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] === 255) break;
      n = n.parentElement;
    }
    let bg = [0, 0, 0];
    for (const c of layers.reverse()) {
      const a = c[3] / 255;
      bg = [0, 1, 2].map((i) => c[i] * a + bg[i] * (1 - a));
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

for (const theme of ["dark", "light"] as const) {
  test(`one plain HQ message between the turns: the sessions' words and the open question — ${theme} (#2727)`, async ({
    page,
  }, info) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
    await mockShell(page, [conversation()]);
    const posted: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST") posted.push(r.url());
    });
    await page.goto("/dashboard");
    const panel = await openAsk(page);
    await pickConversation(panel);
    const msg = panel.getByTestId("ask-batch-report");
    await expect(msg).toHaveCount(1);
    await animationsSettled(page);
    const turns = panel.getByTestId("ask-turn");
    // In time order: inside the first turn's block, after its answer, never in the second.
    await expect(turns.nth(0).getByTestId("ask-batch-report")).toHaveCount(1);
    await expect(turns.nth(1).getByTestId("ask-batch-report")).toHaveCount(0);
    const box = (await msg.boundingBox())!;
    const second = (await turns.nth(1).boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(second.y + 1);

    // HQ's message: its speaker line, its note, the lines, the question, the reply line.
    await expect(msg.getByTestId("ask-speaker")).toHaveText("HQ");
    await expect(msg.getByTestId("ask-batch-lead")).toHaveText(
      "Of the 3 sessions I handed work to, 2 are done and 1 has a question for you.",
    );
    await expect(msg.getByTestId("ask-batch-member")).toHaveCount(3);
    await expect(msg).toContainText("its own words, unchecked");
    await expect(msg.getByTestId("ask-batch-said").first()).toContainText("€1,104.18");
    await expect(msg.getByTestId("ask-batch-question")).toContainText("Mieterliste asks:");
    await expect(msg.getByTestId("ask-batch-options").getByRole("listitem")).toHaveText([
      "Now (it recommends this)",
      "At the end of the month",
    ]);
    await expect(msg.getByTestId("ask-batch-reply")).toHaveText(
      "Reply here with your answer and I’ll pass it on.",
    );
    await expect(msg.getByRole("button")).toHaveCount(0); // nothing to tap: the Commander replies
    for (const open of await msg.getByTestId("ask-batch-open").all())
      expect((await open.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    await targetsAndOverflow(page, msg);
    for (const el of await msg
      .locator(
        '[data-testid="ask-batch-lead"], [data-testid="ask-batch-said"], [data-testid="ask-batch-question"] p, [data-testid="ask-batch-options"] li, [data-testid="ask-batch-reply"], [data-testid="ask-batch-member"] b',
      )
      .all())
      expect(await contrast(el), `${await el.textContent()}`).toBeGreaterThanOrEqual(4.5);
    for (const el of await msg.locator('[class*="batchWhose"]').all())
      expect(await contrast(el), `${await el.textContent()}`).toBeGreaterThanOrEqual(4.5);
    await page.screenshot({
      path: info.outputPath(`batch-report-${info.project.name}-${theme}.png`),
      fullPage: true,
    });
    expect(posted.filter((u) => u.includes("/report/answer"))).toEqual([]);
  });
}

test("a question that moved on is a past-tense line: no question, no reply line (#2727)", async ({
  page,
}) => {
  await mockShell(page, [conversation(false)]);
  await page.goto("/dashboard");
  const panel = await openAsk(page);
  await pickConversation(panel);
  const msg = panel.getByTestId("ask-batch-report");
  await expect(msg.getByTestId("ask-batch-question")).toHaveCount(0);
  await expect(msg.getByTestId("ask-batch-reply")).toHaveCount(0);
  await expect(msg.getByTestId("ask-batch-member").nth(2)).toContainText("that question has moved on");
  await targetsAndOverflow(page, msg);
});
