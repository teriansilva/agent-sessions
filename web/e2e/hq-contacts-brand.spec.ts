/** A brand's own HQ contacts (#2634 W3) in a real browser, desktop and mobile. The server is
 *  mocked (its roster, the editor, the call socket), so this pins what the page does with them:
 *  with the Generals off the gallery holds only the brand's contacts, a call shows the contact's
 *  own portrait, a stored choice that left the roster is Off (never another contact), and the
 *  Contacts editor's layout (44 px reorder targets, the form reachable on a short phone). */
import { readFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";

import { DASHBOARD_PATH } from "../src/lib/routes";
import { settingsPath } from "../src/routes/settingsTabs";
import { ACME } from "../src/test/brandFixture";
import { FAKE_MIC, connect, mockShell, say } from "./callFixture";
import { brandContact, brandRoster, mockHqRoster, type RawRoster } from "./hqRoster";
import { TOUCH_FLOOR } from "./touchTarget";

test.use(FAKE_MIC);

const HASH = ACME.hash;
const PORTRAIT = `/brand/${HASH}/hq/c-mia/portrait.jpg`;
const JPEG = readFileSync(new URL("../public/hq/europe-woman.jpg", import.meta.url));
const MIA = brandContact("c-mia", "Mia Keller", {
  role: "Operations assistant",
  media: { poster: PORTRAIT, webm: null, mp4: null },
});
const SAM = brandContact("c-sam", "Sam", { role: "Project coordinator", voice_group: "man" });

const editorFor = (roster: RawRoster) => ({
  contacts: roster.contacts
    .filter((c) => !c.builtin)
    .map((c) => ({
      id: c.id,
      name: c.name,
      role: c.role,
      personality: "You are {name}.",
      voice_group: c.voice_group,
      voice: "",
      call_style: c.call_style,
      call_speed: c.call_speed,
      media: c.media,
      source: "state",
      overridden: false,
    })),
  generals: roster.generals,
  editable: true,
  managed: false,
  pack_id: "",
  default_personality: "You are {name}, a calm and capable assistant for {user}.",
  limits: {
    contacts_max: 12,
    contact_name_max: 60,
    contact_role_max: 80,
    personality_max: 2000,
    portrait_max_bytes: 2 * 1024 * 1024,
    loop_max_bytes: 8 * 1024 * 1024,
    call_speed_min: 0.75,
    call_speed_max: 1.5,
  },
});

/** The call shell (`callFixture`), re-branded: a white-label instance whose roster is `roster`
 *  and whose stored choice is `choice`. */
async function brandShell(page: Page, roster: RawRoster, choice: string) {
  const srv = await mockShell(page);
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "csrf-x",
        auth_mode: "none",
        username: null,
        terminal_backend: "ws",
        pulse: { configured: true },
        new_session_engines: ["claude"],
        onboarded: true,
        hq_contact: choice,
        hq_contact_rev: 0,
        brand: { ...ACME, edition: "whitelabel" },
      },
    }),
  );
  await mockHqRoster(page, roster);
  await page.route("**/api/hq/contacts/editor", (r) => r.fulfill({ json: editorFor(roster) }));
  await page.route(`**${PORTRAIT}`, (r) => r.fulfill({ body: JPEG, contentType: "image/jpeg" }));
  return srv;
}

test("Generals off: the gallery offers only the brand's contacts", async ({ page }) => {
  await brandShell(page, brandRoster([MIA, SAM], { generals: false }), "c-mia");
  await page.goto(settingsPath("ai-hq"));
  const group = page.getByRole("radiogroup", { name: "Select your primary HQ contact" });
  const cards = group.getByTestId("hq-card");
  await expect(cards).toHaveCount(4);
  expect(await cards.evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.key))).toEqual([
    "random",
    "c-mia",
    "c-sam",
    "off",
  ]);
  await expect(group.locator('[data-key="c-mia"]')).toHaveAttribute("aria-checked", "true");
  await expect(group.locator('[data-key="c-sam"]')).toContainText("Project coordinator");
  // Sam has no portrait: the neutral placeholder, never a General's face.
  const placeholder = group.locator('[data-key="c-sam"] [data-state="placeholder"]');
  await expect(placeholder).toHaveCount(1);
  // ... centred in its frame, not pushed to a corner.
  const [frame, figure] = await Promise.all([placeholder.boundingBox(), placeholder.locator("svg").boundingBox()]);
  expect(Math.abs(figure!.x + figure!.width / 2 - (frame!.x + frame!.width / 2))).toBeLessThanOrEqual(2);
  expect(Math.abs(figure!.y + figure!.height / 2 - (frame!.y + frame!.height / 2))).toBeLessThanOrEqual(2);
  await expect(page.locator('img[src*="/hq/asia-"], video[poster*="/hq/asia-"]')).toHaveCount(0);
  // The editor above it: the switch reads Off, and the brand's contacts are listed in order.
  await expect(page.getByTestId("hq-generals-switch")).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("hq-contact-row")).toHaveCount(2);
});

test("a call shows the brand contact's own portrait and names them", async ({ page }) => {
  const srv = await brandShell(page, brandRoster([MIA, SAM], { generals: false }), "c-mia");
  const panel = await connect(page, srv);
  expect(srv.calls[0]).toMatchObject({ contact: "c-mia" });
  const portrait = panel.getByTestId("call-portrait");
  await expect(portrait).toHaveAttribute("data-contact", "c-mia");
  await expect(portrait).toHaveAttribute("src", PORTRAIT);
  // The image really loaded (not a broken frame).
  await expect
    .poll(() => portrait.evaluate((img) => (img as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  srv.connected[0] = true;
  say(srv, { t: "connected" });
  await expect(page.getByTestId("call-live")).toHaveText("Connected to HQ, Mia Keller.");
});

test("a removed contact that was chosen is Off, even though another contact could answer", async ({
  page,
}) => {
  // The stored choice still names Mia, who is gone; Sam is in the roster and Random would pick him.
  await brandShell(page, brandRoster([SAM], { generals: false, chosenRemoved: true }), "c-mia");
  await page.goto(DASHBOARD_PATH);
  const card = page.getByTestId("hq-primary-contact");
  await expect(card).toContainText("No HQ contact");
  await expect(card.locator("video, img")).toHaveCount(0);
  await page.goto(settingsPath("ai-hq"));
  const group = page.getByRole("radiogroup", { name: "Select your primary HQ contact" });
  await expect(group.locator('[data-key="off"]')).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("hq-contact-removed")).toHaveText(
    "Off (the chosen contact was removed).",
  );
});

test("the Contacts editor: 44 px reorder targets, and the New contact form reachable on any screen", async ({
  page,
}) => {
  await brandShell(page, brandRoster([MIA, SAM]), "random");
  await page.goto(settingsPath("ai-hq", "hq-contact"));
  const rows = page.getByTestId("hq-contact-row");
  await expect(rows).toHaveCount(2);
  const toggle = (await page.getByTestId("hq-generals-toggle").boundingBox())!;
  expect(toggle.height, "the Generals switch's target").toBeGreaterThanOrEqual(TOUCH_FLOOR);
  for (const id of ["hq-contact-up", "hq-contact-down", "hq-contact-edit", "hq-contact-remove"]) {
    const box = (await rows.first().getByTestId(id).boundingBox())!;
    expect(box.height, id).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    expect(box.width, id).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
  await expect(rows.first().getByTestId("hq-contact-up")).toHaveAttribute("aria-disabled", "true");
  await expect(rows.last().getByTestId("hq-contact-down")).toHaveAttribute("aria-disabled", "true");
  await page.getByTestId("hq-contact-new").click();
  const form = page.getByTestId("hq-contact-form");
  await expect(page.getByTestId("hq-contact-personality")).toHaveValue(/You are \{name\}/);
  // Name starts the form on every screen: on a phone it comes before the face and its uploads.
  const nameTop = (await form.getByTestId("hq-contact-name").boundingBox())!.y;
  const formTop = (await form.boundingBox())!.y;
  expect(nameTop - formTop).toBeLessThan(120);
  // Every field and the Create button can be reached by scrolling, and nothing scrolls sideways.
  for (const id of ["hq-contact-name", "hq-contact-voice", "hq-contact-speed", "hq-contact-save"]) {
    const el = form.getByTestId(id);
    await el.scrollIntoViewIfNeeded();
    await expect(el).toBeInViewport();
  }
  // Settings scrolls in its own container, not the document: measure that one.
  const sideways = await form.evaluate((el) => {
    let s: HTMLElement | null = el.parentElement;
    while (s && !/(auto|scroll)/.test(getComputedStyle(s).overflowX + getComputedStyle(s).overflowY)) s = s.parentElement;
    const box = s ?? document.scrollingElement!;
    return box.scrollWidth - box.clientWidth;
  });
  expect(sideways).toBeLessThanOrEqual(1);
});

test("Edit on a contact far down the list opens the form at its top; Cancel returns to the row", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 640 });
  const more = ["c-ana", "c-ben", "c-cy"].map((id, i) => brandContact(id, ["Ana", "Ben", "Cy"][i], { role: "Analyst" }));
  await brandShell(page, brandRoster([MIA, SAM, ...more]), "random");
  await page.goto(settingsPath("ai-hq", "hq-contact"));
  const last = page.locator('[data-testid="hq-contact-row"][data-contact="c-cy"]');
  await last.scrollIntoViewIfNeeded();
  await last.getByTestId("hq-contact-edit").click();
  // The form starts at its own top: its heading and the Name field are on screen.
  const form = page.getByTestId("hq-contact-form");
  await expect(form.getByRole("heading", { name: "Edit Cy" })).toBeInViewport();
  await expect(form.getByTestId("hq-contact-name")).toBeInViewport();
  // Mid-form, Cancel and Save stay on screen, flush on the scroller's bottom edge.
  await form.getByTestId("hq-contact-personality").scrollIntoViewIfNeeded();
  const save = form.getByTestId("hq-contact-save");
  await expect(save).toBeInViewport();
  const gap = await save.evaluate((el) => {
    const bar = el.parentElement!;
    let s: HTMLElement | null = bar.parentElement;
    while (s && !/(auto|scroll)/.test(getComputedStyle(s).overflowY)) s = s.parentElement;
    return s!.getBoundingClientRect().bottom - bar.getBoundingClientRect().bottom;
  });
  expect(Math.abs(gap)).toBeLessThanOrEqual(1);
  await form.getByRole("button", { name: "Cancel" }).click();
  await expect(last).toBeInViewport();
});
