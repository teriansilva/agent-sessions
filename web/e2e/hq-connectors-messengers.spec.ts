/** Settings → AI → HQ connectors, messenger recipients and the send switch (#1832), in a real
 *  browser on desktop and a phone, against a stateful fake that enforces the server's rules
 *  (`messengerFixture.ts`). Nothing is sent in this phase. */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { settingsPath } from "../src/routes/settingsTabs";
import { BOT_PASSWORD, BOT_TOKEN, OTHER_BOT_TOKEN, messenger, mockMessengers } from "./messengerFixture";
import { TOUCH_FLOOR } from "./touchTarget";

const PHONE = (page: Page) => (page.viewportSize()?.width ?? 1280) <= 800;
const CHATS = [
  { id: "42", label: "Marcus (@marcus)", kind: "private chat" },
  { id: "-1009", label: "Release crew", kind: "supergroup" },
];

async function open(page: Page) {
  await page.goto(settingsPath("ai-hq-connectors"));
  await expect(page.getByTestId("connectors-catalog")).toBeVisible();
}

const card = (page: Page) => page.getByTestId("connector-card");

async function checks(page: Page, scope: Locator) {
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(over).toBeLessThanOrEqual(0);
  if (!PHONE(page)) return;
  for (const el of await scope.locator("button:visible, input:visible").all()) {
    const target =
      (await el.getAttribute("type")) === "checkbox" ? el.locator("xpath=ancestor::label[1]") : el;
    expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
}

test("Telegram: test the bot, pick chats the server listed, save, then switch sending on", async ({ page }) => {
  const srv = await mockMessengers(page);
  srv.candidates = CHATS;
  await open(page);
  await page.getByRole("button", { name: "Add Telegram" }).click();
  const c = card(page);
  await expect(c.getByLabel("Address")).toHaveValue("https://api.telegram.org");
  await c.getByLabel("Access token").fill(BOT_TOKEN);
  await c.getByRole("button", { name: "Save and test" }).click();
  await expect(c.getByTestId("connector-tested")).toHaveText("Signed in as hq_bot");
  await expect(c.getByTestId("connector-status")).toHaveText("Tested · sending is off");
  // No read controls on a connector that reads nothing.
  await expect(c.getByRole("checkbox", { name: "Let HQ read through this connector" })).toHaveCount(0);

  const rec = c.getByTestId("connector-recipients");
  const send = rec.getByRole("checkbox", { name: "Let HQ send messages" });
  // A passing test is all it takes: no recipient has to be chosen first (#2494).
  await expect(send).toBeEnabled();
  await send.check();
  await expect(c.getByTestId("connector-status")).toHaveText("HQ may send messages");
  await expect(rec.getByText(/HQ can write to every chat or room this bot can use/)).toBeVisible();
  // The saved list is what automations and notifications may name.
  await rec.getByRole("button", { name: "Refresh" }).click();
  await expect(rec.getByTestId("connector-recipient")).toHaveCount(2);
  await rec.getByRole("checkbox", { name: /Marcus/ }).check();
  await rec.getByRole("button", { name: "Save recipients" }).click();
  expect(srv.saves).toEqual([{ ids: ["42"] }]); // ids only: the label is the server's
  await expect(send).toBeChecked();

  // Keyboard: Tab walks the recipients, then Refresh (Save is disabled until something changes).
  await rec.getByRole("checkbox", { name: /Marcus/ }).focus();
  await page.keyboard.press("Tab");
  await expect(rec.getByRole("checkbox", { name: /Release crew/ })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(rec.getByRole("button", { name: "Refresh" })).toBeFocused();
  await checks(page, c);
});

test("discovery that finds nothing, and a bot with a webhook, say what to do", async ({ page }) => {
  const srv = await mockMessengers(page, [
    messenger({ token: BOT_TOKEN, login: "hq_bot" }),
  ]);
  await open(page);
  const rec = card(page).getByTestId("connector-recipients");
  await rec.getByRole("button", { name: "Refresh" }).click();
  await expect(rec.getByTestId("connector-recipients-empty")).toContainText(
    "No chats yet. Send any message to your bot",
  );
  srv.failList = [502, "webhook_active", "This bot has a webhook, so BattleLab can't see its chats. Use a separate bot for BattleLab."];
  await rec.getByRole("button", { name: "Refresh" }).click();
  await expect(rec.getByTestId("connector-recipients-error")).toContainText("Use a separate bot");
  await checks(page, card(page));
});

test("a save after the connector changed is refused and asks to list again", async ({ page }) => {
  const srv = await mockMessengers(page, [messenger({ token: BOT_TOKEN, login: "hq_bot" })]);
  srv.candidates = CHATS;
  await open(page);
  const rec = card(page).getByTestId("connector-recipients");
  await rec.getByRole("button", { name: "Refresh" }).click();
  await rec.getByRole("checkbox", { name: /Release crew/ }).check();
  srv.instances[0].generation += 1; // another tab replaced the token meanwhile
  await rec.getByRole("button", { name: "Save recipients" }).click();
  await expect(rec.getByTestId("connector-recipients-error")).toContainText("list the chats again");
});

test("an encrypted room can't be chosen, and a saved room that became unusable is dropped on the next save", async ({
  page,
}) => {
  const srv = await mockMessengers(page, [
    messenger({
      manifest_id: "matrix",
      origin: "https://matrix.example.org",
      token: BOT_TOKEN,
      login: "hq_bot",
      recipients: [{ id: "!ops:example.org", label: "Ops", kind: "room" }],
      bound: { origin: "https://matrix.example.org", identity: "hq_bot" },
      send: true,
    }),
  ]);
  srv.candidates = [
    { id: "!ops:example.org", label: "Ops", kind: "room", members: 4, unavailable: "encrypted, and the bot needs a session of its own for that: sign the bot in" },
    { id: "!dev:example.org", label: "Dev", kind: "room", members: 6 },
  ];
  await open(page);
  const rec = card(page).getByTestId("connector-recipients");
  await expect(rec.getByText(/To add a room, invite the bot to it/)).toBeVisible();
  await rec.getByRole("button", { name: "Refresh" }).click();
  const ops = rec.getByRole("checkbox", { name: /Ops/ });
  await expect(ops).toBeDisabled();
  await expect(ops).not.toBeChecked();
  await expect(rec.getByText(/can’t be used: encrypted/)).toBeVisible();
  await rec.getByRole("checkbox", { name: /Dev/ }).check();
  await rec.getByRole("button", { name: "Save recipients" }).click();
  expect(srv.saves).toEqual([{ ids: ["!dev:example.org"] }]);
  await checks(page, card(page));
});

test("a different bot switches sending off, says why, and only a re-save brings it back", async ({ page }) => {
  const srv = await mockMessengers(page, [
    messenger({
      token: BOT_TOKEN,
      login: "hq_bot",
      recipients: [{ id: "42", label: "Marcus (@marcus)", kind: "private chat" }],
      bound: { origin: "https://api.telegram.org", identity: "hq_bot" },
      send: true,
    }),
  ]);
  srv.candidates = CHATS;
  await open(page);
  const c = card(page);
  await expect(c.getByTestId("connector-status")).toHaveText("HQ may send messages");
  await c.getByRole("button", { name: "Replace token" }).click();
  await c.getByLabel("Access token").fill(OTHER_BOT_TOKEN);
  await c.getByRole("button", { name: "Save and test" }).click();
  await expect(c.getByTestId("connector-tested")).toHaveText("Signed in as other_bot");
  const rec = c.getByTestId("connector-recipients");
  await expect(rec.getByTestId("connector-send-off")).toContainText(
    "Sending was switched off because this connector now signs in as other_bot",
  );
  const send = rec.getByRole("checkbox", { name: "Let HQ send messages" });
  await expect(send).not.toBeChecked();
  await expect(send).toBeEnabled();
  await expect(rec.getByTestId("connector-recipient").getByText(/chosen for hq_bot/)).toBeVisible();

  await rec.getByRole("button", { name: "Refresh" }).click();
  await rec.getByRole("button", { name: "Save recipients" }).click(); // the same list, re-bound
  await expect(rec.getByTestId("connector-send-off")).toHaveCount(0);
  await expect(send).toBeEnabled();
  await send.check();
  await expect(c.getByTestId("connector-status")).toHaveText("HQ may send messages");
  await checks(page, c);
});

test("a chat the new bot can't see is shown as removed, never kept out of sight (Hermes 7603)", async ({ page }) => {
  const srv = await mockMessengers(page, [
    messenger({
      token: BOT_TOKEN,
      login: "hq_bot",
      recipients: [{ id: "42", label: "Marcus (@marcus)", kind: "private chat" }],
      bound: { origin: "https://api.telegram.org", identity: "hq_bot" },
      send: true,
    }),
  ]);
  // The replacement bot has only ever seen the group.
  srv.candidates = CHATS.filter((c) => c.id !== "42");
  await open(page);
  const c = card(page);
  await c.getByRole("button", { name: "Replace token" }).click();
  await c.getByLabel("Access token").fill(OTHER_BOT_TOKEN);
  await c.getByRole("button", { name: "Save and test" }).click();
  await expect(c.getByTestId("connector-tested")).toHaveText("Signed in as other_bot");
  const rec = c.getByTestId("connector-recipients");
  await rec.getByRole("button", { name: "Refresh" }).click();
  const marcus = rec.getByRole("checkbox", { name: /Marcus/ });
  await expect(marcus).toBeVisible();
  await expect(marcus).not.toBeChecked();
  await expect(marcus).toBeDisabled();
  await expect(rec.getByText(/this bot can’t see it, so saving removes it/)).toBeVisible();
  const group = srv.candidates[0];
  await rec.getByRole("checkbox", { name: new RegExp(group.label) }).check();
  await rec.getByRole("button", { name: "Save recipients" }).click();
  expect(srv.saves).toEqual([{ ids: [group.id] }]);
  await expect(rec.getByRole("checkbox", { name: /Marcus/ })).toHaveCount(0);
  await checks(page, c);
});

const matrixBot = () =>
  messenger({ manifest_id: "matrix", origin: "https://matrix.example.org", token: BOT_TOKEN, login: "hq_bot" });

test("a room invitation is accepted or declined here, and accepting saves no recipient", async ({ page }) => {
  const srv = await mockMessengers(page, [matrixBot()]);
  srv.invites = [
    { id: "!games:example.org", name: "Games", inviter: "@marcus:example.org", encrypted: null },
    { id: "!spam:example.org", name: "", inviter: "@stranger:example.org", encrypted: true },
  ];
  await open(page);
  const rec = card(page).getByTestId("connector-recipients");
  await rec.getByRole("button", { name: "Refresh" }).click();
  const invites = rec.getByTestId("connector-invite");
  await expect(invites).toHaveCount(2);
  await expect(invites.nth(0)).toContainText("Invited by @marcus:example.org");
  await expect(invites.nth(1)).toContainText("Room without a name");
  await expect(invites.nth(1)).toContainText("Encrypted");
  expect(srv.answers).toEqual([]); // nothing is accepted by itself
  await checks(page, card(page));

  await rec.getByRole("button", { name: "Accept the invitation to Games from @marcus:example.org" }).click();
  const games = rec.getByRole("checkbox", { name: /Games/ });
  await expect(games).toBeVisible();
  await expect(games).not.toBeChecked();
  await expect(rec.getByRole("checkbox", { name: "Let HQ send messages" })).not.toBeChecked();
  expect(srv.saves).toEqual([]);
  await rec.getByRole("button", { name: /^Decline the invitation/ }).click();
  await expect(rec.getByTestId("connector-invites")).toHaveCount(0);
  await expect(rec.getByTestId("connector-recipient")).toHaveCount(1);
  expect(srv.answers).toEqual([
    { room: "!games:example.org", inviter: "@marcus:example.org", accept: true },
    { room: "!spam:example.org", inviter: "@stranger:example.org", accept: false },
  ]);
  await games.check();
  await rec.getByRole("button", { name: "Save recipients" }).click();
  expect(srv.saves).toEqual([{ ids: ["!games:example.org"] }]);
});

test("an invitation that is gone, and invitations that can't be read, say so", async ({ page }) => {
  const srv = await mockMessengers(page, [matrixBot()]);
  srv.candidates = [{ id: "!dev:example.org", label: "Dev", kind: "room", members: 6 }];
  srv.invites = [{ id: "!games:example.org", name: "Games", inviter: "@marcus:example.org", encrypted: null }];
  await open(page);
  const rec = card(page).getByTestId("connector-recipients");
  await rec.getByRole("button", { name: "Refresh" }).click();
  await expect(rec.getByTestId("connector-invite")).toHaveCount(1);
  srv.invites = [];
  await rec.getByRole("button", { name: /^Accept the invitation/ }).click();
  await expect(rec.getByTestId("connector-recipients-error")).toContainText("changed or is gone");
  srv.invites = null;
  await rec.getByRole("button", { name: "Refresh" }).click();
  await expect(rec.getByTestId("connector-invites-failed")).toBeVisible();
  await expect(rec.getByRole("checkbox", { name: /Dev/ })).toBeVisible();
});

test("a Matrix bot is signed in here, and encrypted rooms are then ready", async ({ page }) => {
  const srv = await mockMessengers(page);
  await open(page);
  await page.getByRole("button", { name: "Add Matrix" }).click();
  const c = card(page);
  const signIn = c.getByRole("button", { name: "Sign in", exact: true });
  await c.getByLabel("Address").fill("https://matrix.example.org");
  await c.getByLabel("Bot's user name").fill("hq");
  await expect(signIn).toBeDisabled();
  await c.getByLabel("Password").fill("a typo");
  await signIn.click();
  await expect(c.getByRole("alert")).toContainText("didn't accept that user name and password");
  // The name stays, the password doesn't.
  await expect(c.getByLabel("Bot's user name")).toHaveValue("hq");
  await expect(c.getByLabel("Password")).toHaveValue("");
  await checks(page, c);
  await c.getByLabel("Password").fill(BOT_PASSWORD);
  await page.keyboard.press("Enter");
  await expect(c.getByTestId("connector-tested")).toHaveText("Signed in as @hq:example.org");
  await expect(c.getByTestId("connector-encryption")).toHaveText("Encrypted rooms: ready.");
  await expect(c.getByLabel("Password")).toHaveCount(0);
  expect(srv.signIns.at(-1)).toEqual({ origin: "https://matrix.example.org", user: "hq", password: BOT_PASSWORD });
  await checks(page, c);
});

test("a pasted Matrix token still works, and says when encrypted rooms need a sign-in", async ({ page }) => {
  await mockMessengers(page, [{ ...matrixBot(), encryption: "foreign_keys" }]);
  await open(page);
  const c = card(page);
  await expect(c.getByTestId("connector-encryption")).toHaveText(
    "Encrypted rooms: sign the bot in here to use them.",
  );
  await c.getByRole("button", { name: "Sign the bot in", exact: true }).click();
  await c.getByRole("button", { name: "Paste an access token instead" }).click();
  await c.getByLabel("Access token").fill(BOT_TOKEN);
  await checks(page, c);
  await c.getByRole("button", { name: "Save and test" }).click();
  await expect(c.getByTestId("connector-tested")).toBeVisible();
  await c.getByRole("button", { name: "Replace token" }).click();
  await c.getByRole("button", { name: "Sign the bot in instead" }).click();
  await expect(c.getByLabel("Password")).toBeVisible();
});
