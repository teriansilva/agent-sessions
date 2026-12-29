/** HQ asks once where something goes (#2728, epic #2494 P2), in a real browser, desktop and mobile,
 *  dark and light.
 *
 *  What a DOM emulator cannot prove: that the question reads as plain words in the conversation
 *  (no card, no buttons) with every COMPLETE file name wrapped, never cut or scrolled sideways;
 *  that the quiet line keeps AA contrast against the first opaque background in both themes; and
 *  that the Commander answers by writing an ordinary message in the composer (no question id, no
 *  option, no flag), after which the line under the question reads what the answer did.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { minTarget, noSidewaysScroll, shell } from "./askOperationShell";
import { openAsk, pickConversation } from "./askSidebar";
import { ASK_STREAM, fulfillAsk, type FakeAsk } from "./askStream";
import { contrast } from "./measure";

const QID = "0d1e2f30-4a5b-4c6d-8e7f-901234567890";
const RENT = "p-0a1b2c3d";
const PRIVATE = "p-4e5f6a7b";
const FILES = [
  "Utility-contract-gas-and-power-confirmation-customer-number-redacted-pages-1-3.pdf",
  "Meter_reading_water_upper_floor_Example-Street-12_2026-12-03_photo-from-phone.jpg",
];

function routeAsk(outcome?: Record<string, unknown>) {
  return {
    question_id: QID,
    question: "Is the utility contract for the rental house or private papers?",
    options: [],
    allow_text: true,
    answered: false,
    route: {
      about: "utility contracts",
      projects: [
        { id: RENT, name: "Rental house", color: "#2a9d8f" },
        { id: PRIVATE, name: "Private papers", color: "" },
      ],
      files: FILES,
      ...(outcome ? { outcome } : {}),
    },
  };
}

async function setUp(page: Page, scheme: "dark" | "light"): Promise<FakeAsk> {
  await page.addInitScript((t) => localStorage.setItem("tr-theme", t), scheme);
  const fake = await shell(page, {});
  const t = fake.conversations[0].turns[0];
  t.question = "From this week";
  // As the server stores it: a turn that ends on a question says the question as its answer.
  t.answer = "Is the utility contract for the rental house or private papers?";
  t.proposals = [];
  t.ask = routeAsk();
  return fake;
}

async function openCard(page: Page): Promise<{ panel: Locator; card: Locator }> {
  await page.goto("/dashboard");
  const panel = await openAsk(page);
  await pickConversation(panel);
  const card = panel.getByTestId("ask-question");
  await expect(card).toBeVisible();
  return { panel, card };
}

/** HQ's question reads once, as HQ's own words: the line under it never repeats it. */
async function askedOnce(panel: Locator, card: Locator) {
  const q = "Is the utility contract for the rental house or private papers?";
  await expect(panel.getByTestId("ask-answer").filter({ hasText: q })).toHaveCount(1);
  await expect(card).not.toContainText(q);
}

/** The Commander writes back in the ordinary composer. */
async function reply(panel: Locator, words: string) {
  const input = panel.getByTestId("composer-input");
  await input.fill(words);
  await input.press("Enter");
}

/** Each element's content fits its own box: nothing is clipped or scrolls sideways inside. */
async function noOverflow(l: Locator) {
  const over = await l.evaluate((root) =>
    [root, ...Array.from(root.querySelectorAll("*"))]
      .filter(
        (el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== "visible",
      )
      .map((el) => `${el.tagName}.${el.className}`),
  );
  expect(over).toEqual([]);
  const box = (await l.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(l.page().viewportSize()!.width + 1);
}

for (const scheme of ["dark", "light"] as const) {
  test(`the routing question is plain words with every file whole in ${scheme}`, async ({
    page,
  }) => {
    await setUp(page, scheme);
    const { panel, card } = await openCard(page);
    await askedOnce(panel, card);
    await expect(card.getByRole("button")).toHaveCount(0);
    await expect(card.getByRole("checkbox")).toHaveCount(0);
    await expect(card).not.toContainText("Where does it go?");
    const files = card.getByTestId("ask-route-files");
    for (const f of FILES) await expect(files).toContainText(f);
    expect(await contrast(files)).toBeGreaterThanOrEqual(4.5);
    await noOverflow(card);
    await noSidewaysScroll(page);
  });
}

test("a written answer is an ordinary message, and the line reads what it did", async ({
  page,
}) => {
  const fake = await setUp(page, "dark");
  let sent: Record<string, unknown> | null = null;
  await page.route(ASK_STREAM, async (r) => {
    sent = r.request().postDataJSON();
    fake.conversations[0].turns[0].ask = routeAsk({
      project_id: RENT,
      remembered: true,
      dropped: [],
    });
    await fulfillAsk(r, {
      answer: "Sent both files to the Rental house session.",
      answers: QID,
      route: { project: RENT, remembered: true, dropped: [] },
    });
  });
  const { panel, card } = await openCard(page);
  await reply(panel, "the rental house");
  await expect.poll(() => sent).not.toBeNull();
  expect(sent).toMatchObject({ text: "the rental house" });
  expect(sent).not.toHaveProperty("answers"); // the server matches it, not the page
  expect(sent).not.toHaveProperty("option");
  expect(sent).not.toHaveProperty("remember");
  const outcome = card.getByTestId("ask-route-outcome");
  await expect(outcome).toContainText("Remembered: utility contracts → Rental house");
  const link = outcome.getByRole("link", { name: "Change in project settings" });
  await expect(link).toHaveAttribute("href", `/projects/${RENT}`);
  await minTarget(link);
  await expect(card.getByTestId("ask-route-files")).toHaveCount(0);
  await askedOnce(panel, card);
  await noOverflow(card);
  await noSidewaysScroll(page);
});

test("an answer naming none of the projects remembers nothing and says so", async ({ page }) => {
  const fake = await setUp(page, "light");
  await page.route(ASK_STREAM, async (r) => {
    fake.conversations[0].turns[0].ask = routeAsk({
      project_id: null,
      remembered: false,
      dropped: [FILES[1]],
    });
    await fulfillAsk(r, {
      answer: "I'll keep them here.",
      answers: QID,
      route: { project: null, remembered: false, dropped: [FILES[1]] },
    });
  });
  const { panel, card } = await openCard(page);
  await reply(panel, "neither, keep them");
  const outcome = card.getByTestId("ask-route-outcome");
  await expect(outcome).toContainText("Not remembered: your answer named none of these projects.");
  await expect(outcome).toContainText(`Could no longer go along: ${FILES[1]}`);
  await noOverflow(card);
});
