/** A question the Commander wrote in their own Telegram or Matrix chat says so in HQ (#2739), in a
 *  real browser, desktop and phone: its "You" line reads "You · From Telegram", and a question
 *  typed here keeps a plain "You". A conversation that is HQ's chat in a messenger names it in
 *  the switcher and on HQ's page. The API is mocked.
 */
import { expect, test } from "@playwright/test";

import { openAsk, pickConversation } from "./askSidebar";
import { mockAskConversations, turnOf, type FakeTurn } from "./askStream";
import { mockNightjarShell } from "./nightjarShell";
import { openHqList } from "./hqList";

const CID = "ask_" + "7".repeat(32);
const TYPED = "ask_" + "8".repeat(32);

function turn(question: string, tid: string, via?: string): FakeTurn {
  return {
    ...turnOf(question, { answer: `Done: ${question}.` }, tid),
    ...(via ? { via } : {}),
  } as unknown as FakeTurn;
}

test("a messenger question is marked with its chat, a typed one is not", async ({ page }) => {
  await mockNightjarShell(page);
  await mockAskConversations(page, [
    {
      id: CID,
      created_at: 1,
      updated_at: 2,
      channel: "telegram",
      turns: [
        turn("file the meter readings", "11111111-2222-4333-8444-555555555551", "telegram"),
        turn("and the heating bill", "11111111-2222-4333-8444-555555555552", "matrix"),
        turn("show me the rental house", "11111111-2222-4333-8444-555555555553"),
      ],
    },
  ]);
  await page.goto("/dashboard");
  const panel = await openAsk(page);
  await pickConversation(panel);
  const turns = panel.getByTestId("ask-turn");
  await expect(turns).toHaveCount(3);
  await expect(turns.nth(0).getByTestId("ask-from")).toHaveText(" · From Telegram");
  await expect(turns.nth(1).getByTestId("ask-from")).toHaveText(" · From Matrix");
  await expect(turns.nth(2).getByTestId("ask-from")).toHaveCount(0);
  await expect(turns.nth(0).getByText("file the meter readings", { exact: true })).toBeVisible();
});

test("a messenger conversation names its chat in the switcher and on HQ's page", async ({
  page,
}) => {
  await mockNightjarShell(page);
  await mockAskConversations(page, [
    {
      id: CID,
      created_at: 1,
      updated_at: 3,
      channel: "matrix",
      turns: [turn("and the heating bill", "11111111-2222-4333-8444-555555555561", "matrix")],
    },
    {
      id: TYPED,
      created_at: 1,
      updated_at: 2,
      turns: [turn("show me the rental house", "11111111-2222-4333-8444-555555555562")],
    },
  ]);
  await page.goto("/dashboard");
  const panel = await openAsk(page);
  await panel.getByTestId("ask-switcher").click();
  const items = panel.getByTestId("ask-switcher-item");
  await expect(items).toHaveCount(2);
  await expect(items.filter({ hasText: "heating" }).getByTestId("ask-switcher-channel")).toHaveText(
    "Matrix",
  );
  await expect(items.filter({ hasText: "rental" }).getByTestId("ask-switcher-channel")).toHaveCount(0);
  await page.goto("/hq");
  await openHqList(page);
  const rows = page.getByTestId("hq-list-item");
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: "heating" }).getByTestId("hq-list-channel")).toHaveText(
    "Matrix ·",
  );
  await expect(rows.filter({ hasText: "rental" }).getByTestId("hq-list-channel")).toHaveCount(0);
});
