/** Settings → AI → HQ → On its own (#2726, epic #2494 P13), in a real browser on desktop and phone:
 *  the switch ships off and turning it on saves exactly that against the read revision; Pause now
 *  needs no revision; the stricter row is off by default (R2) and, turned on, saves per class and
 *  shows the locked classes as always a card; the digest is off by default and saves a time or
 *  none (R10); a new standing instruction is written with its schedule and projects and appears in
 *  the list; a stale revision says so and offers Reload, and after Reload an open editor saves
 *  against the current revision. Every control in the section
 *  is a 44 px target, nothing is cut off or scrolls sideways, and the text keeps AA contrast.
 *  A conversation HQ started itself (slice 2) is tagged in the list and at its head, the tag opens
 *  the instructions, and its turns open with the trigger line instead of a "You" bubble.
 *  Screenshots in both themes go to the test's output dir (the issue and PR attach them). */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { hqConversationPath } from "../src/lib/routes";
import { mockAskConversations, turnOf } from "./askStream";
import { mockShell } from "./callFixture";
import { animationsSettled } from "./nightjarShell";
import { openHqList } from "./hqList";

const PROJECTS = [
  { id: "p-rent", name: "Rental house", color: "", folders: [], default_folder: "", archived: false, created_at: 1, session_count: 2 },
  { id: "p-app", name: "agent-sessions", color: "", folders: [], default_folder: "", archived: false, created_at: 1, session_count: 5 },
];

const RENT = {
  id: "in_0123456789ab",
  title: "Monthly rent check",
  text: "On the 3rd, check the rent ledger and start the rent routine if a payment is missing.",
  triggers: [{ kind: "schedule", every: "month", day: 3, at: "09:00" }],
  projects: ["p-rent"],
  paused: false,
  revision: 3,
  created_at: 1766000000,
  updated_at: 1766000000,
  next_due: 1767427200,
};

async function initiative(page: Page, opts: { conflict?: boolean; instructions?: unknown[] } = {}) {
  const writes: { method: string; url: string; body: unknown }[] = [];
  let revision = 2;
  let enabled = false;
  let strict = false;
  let digest: string | null = null;
  let classes: Record<string, string> = { reversible: "act", starts: "act", destructive: "ask" };
  let instructions: Record<string, unknown>[] = [...((opts.instructions ?? [RENT]) as Record<string, unknown>[])];
  const view = () => ({
    enabled,
    state: enabled ? "on" : "off",
    strict,
    classes,
    locked: ["external", "widens", "runs_commands"],
    digest_at: digest,
    revision,
    unreadable: false,
    runs: false,
    instructions,
    limits: { title: 80, text: 2000, triggers: 4, projects: 8 },
  });
  await mockShell(page);
  await page.route("**/api/projects*", (r) => r.fulfill({ json: { projects: PROJECTS } }));
  await page.route("**/api/hq/initiative", async (r) => {
    if (r.request().method() === "GET") return r.fulfill({ json: view() });
    const body = r.request().postDataJSON() as Record<string, unknown>;
    writes.push({ method: "PUT", url: "initiative", body });
    if (opts.conflict || body.revision !== revision)
      return r.fulfill({ status: 409, json: { detail: "changed elsewhere" } });
    if (typeof body.enabled === "boolean") enabled = body.enabled;
    if (typeof body.strict === "boolean") strict = body.strict;
    if ("digest_at" in body) digest = body.digest_at as string | null;
    if (body.classes) classes = { ...classes, ...(body.classes as Record<string, string>) };
    revision += 1;
    return r.fulfill({ json: view() });
  });
  // #2792: the follow-ups HQ left itself, listed under the instructions (none here).
  // #2792: what HQ set up itself is read from the automations list (none here).
  await page.route("**/api/automations", (r) =>
    r.fulfill({ json: { automations: [], loop: { enabled: true, owner: true }, limits: {} } }),
  );
  await page.route("**/api/hq/followups*", (r) =>
    r.fulfill({ json: { unreadable: false, open_max: 50, followups: [] } }),
  );
  await page.route("**/api/hq/initiative/pause", (r) => {
    writes.push({ method: "POST", url: "pause", body: null });
    enabled = false;
    revision += 1;
    return r.fulfill({ json: view() });
  });
  await page.route("**/api/hq/instructions", (r) => {
    const body = r.request().postDataJSON() as Record<string, unknown>;
    writes.push({ method: "POST", url: "instructions", body });
    const row = { ...body, id: "in_aaaaaaaaaaaa", revision: 1, created_at: 1, updated_at: 1, next_due: null };
    instructions = [...instructions, row];
    return r.fulfill({ status: 201, json: { instruction: row } });
  });
  await page.route("**/api/hq/instructions/*", (r) => {
    const body = r.request().postDataJSON() as Record<string, unknown>;
    writes.push({ method: r.request().method(), url: r.request().url(), body });
    const id = new URL(r.request().url()).pathname.split("/").pop();
    const row = instructions.find((i) => i.id === id);
    if (!row) return r.fulfill({ status: 404, json: { detail: "no such instruction" } });
    if (body.revision !== row.revision) return r.fulfill({ status: 409, json: { detail: "changed elsewhere" } });
    const { revision: rev, ...fields } = body;
    const next = { ...row, ...fields, revision: (rev as number) + 1 };
    instructions = instructions.map((i) => (i.id === id ? next : i));
    return r.fulfill({ json: { instruction: next } });
  });
  /** Another tab saves the first instruction: a new revision and a new title. */
  const editElsewhere = (title: string) => {
    const [first, ...rest] = instructions;
    instructions = [{ ...first, title, revision: (first.revision as number) + 1 }, ...rest];
  };
  return Object.assign(writes, { editElsewhere });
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
  await page.goto("/settings/ai-hq#hq-initiative-h");
  await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
  const section = page.getByTestId("hq-initiative");
  await section.scrollIntoViewIfNeeded();
  return section;
}

for (const theme of ["dark", "light"] as const) {
  test(`on its own: off by default, the row, the list · ${theme}`, async ({ page }, info) => {
    const writes = await initiative(page);
    const section = await open(page, theme);
    await expect(section.getByTestId("hq-initiative-switch").getByRole("switch")).not.toBeChecked();
    await expect(section.getByTestId("hq-initiative-switch")).toContainText("off");
    await expect(section.getByTestId("hq-initiative-later")).toBeVisible();
    // R2: the stricter row is off by default, so its rows are not shown; the digest is off.
    await expect(section.getByTestId("hq-initiative-strict").getByRole("switch")).not.toBeChecked();
    await expect(section.getByTestId("hq-initiative-strict")).toContainText("like a turn you start");
    await expect(section.getByTestId("hq-initiative-row-locked")).toHaveCount(0);
    await expect(section.getByTestId("hq-initiative-digest-on")).not.toBeChecked();
    await expect(section.getByTestId("hq-initiative-digest")).toBeDisabled();
    const rent = section.getByTestId(`hq-instruction-${RENT.id}`);
    await expect(rent).toContainText("Monthly on day 3, 09:00");
    await expect(rent).toContainText("Rental house");
    await targetsAndOverflow(page, '[data-testid="hq-initiative"]');
    for (const el of [section.locator("h2"), rent.locator("span").first()]) {
      expect(await contrast(el), `${await el.textContent()}`).toBeGreaterThanOrEqual(4.5);
    }
    await tall(page);
    await section.screenshot({ path: info.outputPath(`hq-initiative-off-${theme}.png`) });

    await section.getByTestId("hq-initiative-switch").getByRole("switch").click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0].body).toEqual({ revision: 2, enabled: true });
    await expect(section.getByTestId("hq-initiative-switch")).toContainText("on");

    await section.getByTestId("hq-initiative-strict").getByRole("switch").click();
    await expect.poll(() => writes.length).toBe(2);
    expect(writes[1].body).toEqual({ revision: 3, strict: true });
    await expect(section.getByTestId("hq-initiative-row-locked")).toContainText("Always a card");
    await expect(section.getByTestId("hq-initiative-row-destructive")).toContainText("RISKY");
    await targetsAndOverflow(page, '[data-testid="hq-initiative"]');
    const locked = section.getByTestId("hq-initiative-row-locked").locator("span").first();
    expect(await contrast(locked)).toBeGreaterThanOrEqual(4.5);
    await section.screenshot({ path: info.outputPath(`hq-initiative-strict-${theme}.png`) });

    await section.getByTestId("hq-initiative-row-destructive").getByRole("radio", { name: "Act" }).click();
    await expect.poll(() => writes.length).toBe(3);
    expect(writes[2].body).toEqual({ revision: 4, classes: { destructive: "act" } });

    await section.getByTestId("hq-initiative-digest-on").check();
    await section.getByTestId("hq-initiative-digest").fill("07:45");
    await section.getByTestId("hq-initiative-digest-save").click();
    await expect.poll(() => writes.length).toBe(4);
    expect(writes[3].body).toEqual({ revision: 5, digest_at: "07:45" });

    await section.getByTestId("hq-initiative-pause").click();
    await expect.poll(() => writes.length).toBe(5);
    expect(writes[4].url).toBe("pause");
    await expect(section.getByTestId("hq-initiative-switch").getByRole("switch")).not.toBeChecked();
  });

  test(`on its own: write a standing instruction · ${theme}`, async ({ page }, info) => {
    const writes = await initiative(page, { instructions: [] });
    const section = await open(page, theme);
    await expect(section.getByTestId("hq-instructions-empty")).toBeVisible();
    await expect(section.getByTestId("hq-followups-empty")).toBeVisible();
    await expect(section.getByTestId("hq-setups-empty")).toBeVisible();
    await section.getByTestId("hq-instruction-new").click();
    const editor = section.getByTestId("hq-instruction-editor");
    await expect(section.getByTestId("hq-instruction-save")).toBeDisabled();
    await editor.getByTestId("hq-instruction-title").fill("Chase stalled reviews");
    await editor.getByTestId("hq-instruction-text").fill("When a review session asks for me, nudge it if the answer is in the issue.");
    await editor.getByTestId("hq-instruction-kind-session_needs_you").check();
    await editor.getByTestId("hq-instruction-every").selectOption("weekday");
    await editor.getByTestId("hq-instruction-at").fill("08:30");
    await editor.getByTestId("hq-instruction-project-p-app").check();
    await targetsAndOverflow(page, '[data-testid="hq-initiative"]');
    await tall(page);
    await editor.screenshot({ path: info.outputPath(`hq-instruction-editor-${theme}.png`) });
    await section.getByTestId("hq-instruction-save").click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0].body).toEqual({
      title: "Chase stalled reviews",
      text: "When a review session asks for me, nudge it if the answer is in the issue.",
      triggers: [
        { kind: "schedule", every: "weekday", at: "08:30" },
        { kind: "session_needs_you" },
      ],
      projects: ["p-app"],
      paused: false,
    });
    await expect(section.getByTestId("hq-instruction-editor")).toHaveCount(0);
    await expect(section.getByTestId("hq-instruction-in_aaaaaaaaaaaa")).toContainText(
      "Weekdays, 08:30 · When a session asks for you",
    );
  });
}

/** One mailbox HQ reads (#2869), or none, and the folders its server names (#3039). */
const mailboxes = async (page: Page, folders: { name: string; label: string }[]) => {
  await page.route("**/api/connectors/instances/*/folders", (r) => r.fulfill({ json: { folders } }));
  await page.route("**/api/connectors", (r) =>
    r.fulfill({
      json: {
        catalog: [],
        disclosure: "",
        instances: folders.length
          ? [{
              id: "c_0123456789ab",
              manifest_id: "imap",
              origin: "imaps://mail.example.com",
              status: "ready",
              token_set: true,
              account: "jordan@example.com",
              generation: 1,
              tested_generation: 1,
              last_test: null,
              created_at: 1,
              enabled: { read: true },
              tested: { login: "jordan@example.com", repos: 2, at: 1 },
              folders: [],
            }]
          : [],
      },
    }),
  );
};

test("on its own: new mail in any folder starts an instruction", async ({ page }) => {
  const writes = await initiative(page, { instructions: [] });
  await mailboxes(page, [
    { name: "For HQ", label: "For HQ" },
    { name: "Entw&APw-rfe", label: "Entwürfe" },
  ]);
  const section = await open(page, "dark");
  await section.getByTestId("hq-instruction-new").click();
  const editor = section.getByTestId("hq-instruction-editor");
  await editor.getByTestId("hq-instruction-title").fill("Book the bills");
  await editor.getByTestId("hq-instruction-text").fill("Hand every bill to the bookkeeping session.");
  await editor.getByTestId("hq-instruction-kind-schedule").uncheck();
  await editor.getByTestId("hq-instruction-kind-mail").check();
  await editor.getByTestId("hq-instruction-folder").selectOption({ label: "Entwürfe · jordan@example.com" });
  await expect(editor).toContainText("For anything else it asks you.");
  await editor.getByTestId("hq-instruction-project-p-rent").check();
  await targetsAndOverflow(page, '[data-testid="hq-initiative"]');
  if (process.env.SHOTS) {
    await tall(page);
    await editor.screenshot({ path: `${process.env.SHOTS}/trigger-${test.info().project.name}.png` });
  }
  await section.getByTestId("hq-instruction-save").click();
  await expect.poll(() => writes.length).toBe(1);
  expect((writes[0].body as { triggers: unknown }).triggers).toEqual([
    { kind: "mail", connector: "c_0123456789ab", folder: "Entw&APw-rfe" },
  ]);
  await expect(section.getByTestId("hq-instruction-in_aaaaaaaaaaaa")).toContainText("On new mail in Entwürfe");
});

test("on its own: without a mailbox no mail trigger is offered, a saved one stays editable", async ({ page }) => {
  const mail = { kind: "mail", connector: "c_0123456789ab", folder: "Gone" };
  await initiative(page, { instructions: [{ ...RENT, triggers: [mail] }] });
  await mailboxes(page, []);
  const section = await open(page, "dark");
  await section.getByTestId("hq-instruction-new").click();
  await expect(section.getByTestId("hq-instruction-kind-notification")).toBeVisible();
  await expect(section.getByTestId("hq-instruction-kind-mail")).toHaveCount(0);
  await section.getByRole("button", { name: "Cancel" }).click();
  await section.getByRole("button", { name: "Edit" }).click();
  await expect(section.getByTestId("hq-instruction-folder")).toHaveValue("c_0123456789ab Gone");
});

test("on its own: a mailbox connected on this page since it loaded is offered as a trigger", async ({ page }) => {
  await initiative(page, { instructions: [] });
  await mailboxes(page, []);
  const section = await open(page, "dark");
  await expect(section.getByTestId("hq-instruction-new")).toBeEnabled();
  await page.waitForLoadState("networkidle");
  await mailboxes(page, [{ name: "For HQ", label: "For HQ" }]);
  await section.getByTestId("hq-instruction-new").click();
  await expect(section.getByTestId("hq-instruction-kind-mail")).toBeVisible();
});

test("on its own: with 25 instructions another one can still be written (#2994)", async ({ page }) => {
  await initiative(page, {
    instructions: Array.from({ length: 25 }, (_, i) => ({
      ...RENT,
      id: `in_${String(i).padStart(12, "0")}`,
      title: `Check ${i + 1}`,
    })),
  });
  const section = await open(page, "dark");
  await expect(section).toContainText("Check 25");
  await section.getByTestId("hq-instruction-new").click();
  await expect(section.getByRole("button", { name: "Cancel" })).toBeVisible();
});

test("on its own: a stale revision says so and offers Reload", async ({ page }) => {
  await initiative(page, { conflict: true });
  const section = await open(page, "dark");
  await section.getByTestId("hq-initiative-switch").getByRole("switch").click();
  await expect(section.getByRole("alert")).toContainText("changed elsewhere");
  await expect(section.getByRole("alert").getByRole("button", { name: "Reload" })).toBeVisible();
});

test("on its own: after Reload an open editor saves against the current revision", async ({ page }) => {
  const writes = await initiative(page);
  const section = await open(page, "dark");
  const rent = section.getByTestId(`hq-instruction-${RENT.id}`);
  await rent.getByRole("button", { name: "Edit" }).click();
  const editor = section.getByTestId("hq-instruction-editor");
  await editor.getByTestId("hq-instruction-title").fill("Rent check");
  writes.editElsewhere("Rent check (from the other tab)");
  await section.getByTestId("hq-instruction-save").click();
  await expect(section.getByRole("alert")).toContainText("changed elsewhere");
  await section.getByRole("alert").getByRole("button", { name: "Reload" }).click();
  // The editor now holds the instruction as it is: the other tab's title, its new revision.
  await expect(editor.getByTestId("hq-instruction-title")).toHaveValue("Rent check (from the other tab)");
  await expect(section.getByRole("alert")).toHaveCount(0);
  await editor.getByTestId("hq-instruction-title").fill("Rent check");
  await section.getByTestId("hq-instruction-save").click();
  await expect(section.getByTestId("hq-instruction-editor")).toHaveCount(0);
  const puts = writes.filter((w) => w.method === "PUT" && w.url.includes("/instructions/"));
  expect(puts.map((w) => (w.body as { revision: number }).revision)).toEqual([3, 4]);
  await expect(rent).toContainText("Rent check");
  await expect(rent).toContainText("rev 5");
});

const STARTED = "ask_" + "c".repeat(32);
const PLAIN = "ask_" + "d".repeat(32);

for (const theme of ["dark", "light"] as const) {
  test(`started by HQ: the list, the head and the trigger line · ${theme}`, async ({ page }, info) => {
    await mockShell(page);
    await mockAskConversations(page, [
      {
        id: STARTED,
        title: "Review infra PRs",
        started_by_hq: { instruction: "in_0123456789ab" },
        created_at: 10,
        updated_at: 30,
        turns: [
          {
            ...turnOf("[BattleLab, not the Commander: you started this turn yourself …]", {
              answer: "PR #41 changes the firewall rules and waits for your review. Nothing else is new.",
            }),
            via: "initiative",
            initiative: { instruction: "in_0123456789ab", revision: 2, trigger: "schedule" },
          },
        ],
      },
      { id: PLAIN, created_at: 5, updated_at: 20, turns: [turnOf("a question I typed", { answer: "an answer" })] },
    ]);
    await page.goto(hqConversationPath(STARTED));
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    const thread = page.getByTestId("hq-thread");
    await expect(thread.getByTestId("ask-started-by-hq")).toContainText("Started by HQ");
    await expect(thread.getByTestId("ask-started-by-hq")).toContainText("on its schedule · revision 2");
    // The server's note is never shown as the Commander's words.
    await expect(thread.getByRole("article", { name: "You" })).toHaveCount(0);
    await expect(thread).not.toContainText("not the Commander");
    const tag = thread.getByTestId("ask-started-tag");
    await expect(tag).toBeVisible();
    await expect(tag).toHaveAttribute("href", "/settings/ai-hq#hq-initiative-h");
    expect(await contrast(tag)).toBeGreaterThanOrEqual(4.5);
    expect(await contrast(thread.getByTestId("ask-started-by-hq").locator("span").last())).toBeGreaterThanOrEqual(4.5);
    const tagBox = (await tag.boundingBox())!;
    expect(tagBox.height).toBeGreaterThanOrEqual(28);
    const doc = await page.evaluate(() => document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth);
    expect(doc).toBeLessThanOrEqual(0);
    await animationsSettled(page);
    await thread.screenshot({ path: info.outputPath(`hq-started-conversation-${theme}.png`) });
    const list = await openHqList(page);
    const started = list.getByTestId("hq-list-item").filter({ hasText: "Review infra PRs" });
    await expect(started.getByTestId("hq-list-started")).toHaveText("Started by HQ");
    const plain = list.getByTestId("hq-list-item").filter({ hasText: "a question I typed" });
    await expect(plain.getByTestId("hq-list-started")).toHaveCount(0);
    expect(await contrast(started.getByTestId("hq-list-started"))).toBeGreaterThanOrEqual(4.5);
    await list.screenshot({ path: info.outputPath(`hq-started-list-${theme}.png`) });
  });
}
