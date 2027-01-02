/** A shared room between two REAL installs (#1246, #2594, #2597), nothing mocked: alpha invites
 *  beta, beta brings its own bot, and a message from alpha is answered by both bots, each from its
 *  own install.
 *
 *  Both pages stay open throughout, and nothing is reloaded: beta's Rooms list is already on
 *  screen when the invitation arrives, and alpha's room is on screen when beta's bot joins. Both
 *  used to need a reload. The agents are scripted (`echo:<what they were given>`). */
import { expect, test } from "@playwright/test";

import { PY_STACK_AVAILABLE } from "./appmode";
import { ACROSS_MS, dumpLogs, twoOperators } from "./federationJourney";
import { startFederationPair, type FederationPair } from "./federationPair";
import { HOOK_TIMEOUT_MS } from "./harness";
import { ROOMS_PATH } from "../src/lib/routes";
import { closePeople, openPeople, roomShare } from "./roomPane";

test.setTimeout(180_000);
test.skip(!PY_STACK_AVAILABLE, "needs the Python stack (uv)");

let pair: FederationPair;

test.beforeAll(async () => {
  test.setTimeout(HOOK_TIMEOUT_MS);
  pair = await startFederationPair({ api: true });
});
test.afterAll(async () => {
  await pair?.stop();
});

test("a peer's invitation and its bot show on pages that are already open, and both bots answer", async ({
  browser,
}) => {
  const { alpha, beta, close } = await twoOperators(browser, pair);
  try {
    // beta is looking at its Rooms list before there is anything to see.
    await beta.goto(`${pair.b.origin}${ROOMS_PATH}`);
    await expect(beta.getByTestId("rooms-page")).toContainText("No rooms yet");

    // alpha: a room with its own bot, which answers everyone.
    await alpha.goto(`${pair.a.origin}${ROOMS_PATH}`);
    await alpha.getByTestId("room-new").first().click();
    const create = alpha.getByRole("dialog");
    await create.getByRole("textbox").fill("Checkout redesign");
    await create.getByRole("button", { name: "Create room" }).click();
    await alpha.getByTestId("room-empty-add").click();
    await alpha.getByTestId("bot-nickname").fill("pixel");
    await alpha.getByRole("radio", { name: "A folder" }).click();
    await alpha.getByTestId("bot-folder").fill(pair.a.workdir);
    await alpha.getByRole("radio", { name: "Everyone in the room" }).click();
    await alpha.getByTestId("bot-add").click();
    const to = alpha.getByTestId("room-to");
    await expect(to.getByRole("button", { name: "@pixel" })).toBeVisible({ timeout: ACROSS_MS });

    // alpha invites beta, which may bring bots.
    await roomShare(alpha, "invite");
    const invite = alpha.getByTestId("room-invite-dialog");
    await invite.getByTestId("room-invite-bots").getByRole("button", { name: "Up to 3" }).click();
    await invite.getByTestId("room-invite-submit").click();
    await expect(invite).toHaveCount(0);

    // The invitation appears in beta's open list; beta brings its own bot.
    await beta.getByRole("link", { name: "Checkout redesign" }).click({ timeout: ACROSS_MS });
    await openPeople(beta);
    await expect(beta.getByTestId("my-bot-add")).toBeEnabled({ timeout: ACROSS_MS });
    await beta.getByTestId("my-bot-add").click();
    const form = beta.getByTestId("peer-add-bot");
    await form.getByTestId("bot-nickname").fill("scout");
    const folder = form.getByRole("radio", { name: "A folder" });
    if (await folder.count()) await folder.click();
    await form.getByTestId("bot-folder").fill(pair.b.workdir);
    await form.getByRole("radio", { name: "Everyone in the room" }).click();
    await form.getByTestId("bot-add").click();
    await expect(beta.locator('[data-my-bot="scout"]')).toBeVisible({ timeout: ACROSS_MS });

    await closePeople(beta);

    // alpha's open room learns of it, and one message reaches both bots.
    await expect(to.getByRole("button", { name: "@scout" })).toBeVisible({ timeout: ACROSS_MS });
    await alpha.getByTestId("room-box").fill("@pixel @scout please review the checkout");
    await alpha.getByTestId("room-send").click();
    for (const page of [alpha, beta]) {
      await expect(page.getByText(/echo:/)).toHaveCount(2, { timeout: ACROSS_MS });
    }
  } catch (e) {
    dumpLogs(pair);
    throw e;
  } finally {
    await close();
  }
});
