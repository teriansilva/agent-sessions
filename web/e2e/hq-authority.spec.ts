/** Settings → AI → HQ → Authority (#2390, epic #2070 A1), in a real browser on desktop and mobile:
 *  the presets and per-class Ask / Act controls save exactly what was chosen against the read
 *  revision; a stale revision says so and offers Reload; RISKY rows are stamped and a class HQ
 *  can't act on yet says its choice is kept; every control is a 44 px target on a phone and the
 *  page never scrolls sideways. And a card HQ ran itself reads "Done by HQ", with no buttons.
 *  A1b (#2391): Starts or sends acts; its "also after untrusted text" switch is labelled off and
 *  RISKY · ON, a 44 px target, reachable and toggled by the keyboard, CAS-saved (409 → Reload);
 *  the conversation shows Started by HQ (with a working Open), Sent by HQ, Ran by HQ, and a card
 *  that asks first saying why.
 *  A1c (#2396): Destructive acts (no "kept" note; External still has one); its own switch says it
 *  lets a hostile report get HQ to archive or delete; a card HQ ran reads Archived / Deleted by HQ.
 *  #2768: the mode comes first. "HQ does it" hides the presets and the grid and lists what stays in
 *  place; Advanced shows them as before; each is one CAS write of the mode. In console mode an act
 *  is one line in the conversation with Undo, and Undo is one POST whose inverse reads as a line.
 *  Screenshots in both themes go to the test's output dir (the issue and PR attach them). */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { mockShell } from "./callFixture";
import { open as openCard, PID, shell } from "./askOperationShell";
import { openAsk, pickConversation } from "./askSidebar";
import { TOUCH_FLOOR } from "./touchTarget";

const PHONE = (page: Page) => (page.viewportSize()?.width ?? 1280) <= 800;
/** The page scrolls inside its own panel: a tall window lets one shot hold the whole section. */
async function tall(page: Page) {
  const vp = page.viewportSize()!;
  if (vp.height < 2200) await page.setViewportSize({ width: vp.width, height: 2200 });
}
type Classes = Record<string, "ask" | "act">;
const ALL = ["reversible", "starts", "destructive", "external", "widens"];

function derive(classes: Classes): string {
  const acts = ALL.filter((c) => classes[c] === "act");
  if (acts.length === 0) return "ask_first";
  if (acts.length === ALL.length) return "full";
  if (acts.length === 1 && acts[0] === "reversible") return "standard";
  return "custom";
}

async function authority(
  page: Page,
  start: Classes,
  opts: {
    conflict?: boolean;
    acts?: unknown[];
    untrusted?: boolean;
    mode?: "console" | "advanced";
    consoleAvailable?: boolean;
  } = {},
) {
  const saves: Record<string, unknown>[] = [];
  let classes = { ...start };
  let untrusted: Record<string, boolean> = {
    starts: opts.untrusted ?? false,
    destructive: false,
  };
  let revision = 4;
  let mode = opts.mode;
  const view = () => ({
    classes,
    preset: derive(classes),
    ...(mode
      ? { mode, default_mode: "advanced", console_available: opts.consoleAvailable ?? true }
      : {}),
    revision,
    actable: ["reversible", "starts", "destructive"],
    risky: ["destructive", "external", "widens"],
    untrusted,
    untrusted_classes: ["starts", "destructive"],
  });
  await mockShell(page);
  await page.route("**/api/hq/authority", async (r) => {
    if (r.request().method() === "GET") return r.fulfill({ json: view() });
    const body = r.request().postDataJSON() as Record<string, unknown>;
    saves.push(body);
    if (opts.conflict || body.revision !== revision)
      return r.fulfill({ status: 409, json: { detail: "authority changed; reload" } });
    if (typeof body.mode === "string") {
      mode = body.mode as "console" | "advanced";
    } else if (body.untrusted) {
      untrusted = { ...untrusted, ...(body.untrusted as Record<string, boolean>) };
    } else if (typeof body.preset === "string") {
      const act = (c: string) =>
        body.preset === "full" || (body.preset === "standard" && c === "reversible");
      classes = Object.fromEntries(ALL.map((c) => [c, act(c) ? "act" : "ask"])) as Classes;
    } else classes = { ...classes, ...(body.classes as Classes) };
    revision += 1;
    return r.fulfill({ json: view() });
  });
  await page.route("**/api/hq/acts", (r) => r.fulfill({ json: { acts: opts.acts ?? [] } }));
  return saves;
}

const ASK: Classes = Object.fromEntries(ALL.map((c) => [c, "ask"])) as Classes;
const ACTS = [
  { ts: 1764102000, op: "session.rename", label: "Rename", title: "docs-site: rewrite the install guide", state: "done", outcome: "Renamed.", via: "typed", conversation: "c" },
  { ts: 1764101400, op: "session.tag", label: "Tag", title: "release train v0.24", state: "done", outcome: "Tag set.", via: "call", conversation: "c" },
  { ts: 1764100800, op: "project.color", label: "Project colour", title: "landing page", state: "stale", outcome: "", via: "typed", conversation: "c" },
];

for (const theme of ["dark", "light"] as const) {
  test(`authority: presets and class rows save, RISKY and locked shown · ${theme}`, async ({ page }, info) => {
    const saves = await authority(page, ASK);
    await page.goto("/settings/ai-hq");
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    const section = page.getByTestId("hq-authority");
    await expect(section.getByTestId("hq-authority-preset-ask_first")).toHaveAttribute("aria-checked", "true");
    for (const c of ["destructive", "external", "widens"]) {
      await expect(
        section.getByTestId(`hq-authority-row-${c}`).getByText("RISKY", { exact: true }).first(),
      ).toBeVisible();
    }
    await expect(section.getByTestId("hq-authority-row-reversible").getByText("RISKY")).toHaveCount(0);
    await expect(section.getByTestId("hq-authority-locked")).toContainText("This Authority setting");
    await expect(section.getByTestId("hq-acts-empty")).toBeVisible();
    if (PHONE(page)) {
      for (const b of await section.getByRole("radio").all()) {
        expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
      }
    }
    const over = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(over).toBeLessThanOrEqual(0);
    await tall(page);
    await section.screenshot({ path: info.outputPath(`hq-authority-ask-first-${theme}.png`) });

    await section.getByTestId("hq-authority-preset-standard").click();
    await expect.poll(() => saves.length).toBe(1);
    expect(saves[0]).toEqual({ revision: 4, preset: "standard" });
    await expect(section.getByTestId("hq-authority-preset-standard")).toHaveAttribute("aria-checked", "true");
    await expect(section.getByRole("status")).toContainText("Saved");

    // The operator's own mix (#2070 direction): starts or sends acts too, which A1b (#2391) runs.
    const starts = section.getByTestId("hq-authority-row-starts");
    await starts.getByRole("radio", { name: "Act" }).click();
    await expect.poll(() => saves.length).toBe(2);
    expect(saves[1]).toEqual({ revision: 5, classes: { starts: "act" } });
    await expect(section.getByTestId("hq-authority-custom")).toBeVisible();
    await expect(section.getByTestId("hq-authority-later-starts")).toHaveCount(0);
    // Destructive acts since A1c (#2396); External is still a later class whose choice is kept.
    await expect(section.getByTestId("hq-authority-later-destructive")).toHaveCount(0);
    await expect(section.getByTestId("hq-authority-later-external")).toBeVisible();
    await section.screenshot({ path: info.outputPath(`hq-authority-custom-${theme}.png`) });
  });
}

for (const theme of ["dark", "light"] as const) {
  test(`authority: a stale revision says so and Reload reads it again · ${theme}`, async ({ page }, info) => {
    const saves = await authority(page, ASK, { conflict: true });
    await page.goto("/settings/ai-hq");
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    const section = page.getByTestId("hq-authority");
    await section.getByTestId("hq-authority-row-reversible").getByRole("radio", { name: "Act" }).click();
    await expect.poll(() => saves.length).toBe(1);
    await expect(section.getByRole("alert")).toContainText("changed elsewhere");
    await expect(section.getByTestId("hq-authority-preset-full")).toBeDisabled();
    await tall(page);
    await section.screenshot({ path: info.outputPath(`hq-authority-stale-${theme}.png`) });
    await section.getByRole("button", { name: "Reload" }).click();
    await expect(section.getByTestId("hq-authority-preset-full")).toBeEnabled();
  });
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

for (const theme of ["dark", "light"] as const) {
  // #2494: what stays a card whatever a row says is listed, readable and never cut off.
  test(`authority: the always-a-card exceptions are listed and readable · ${theme}`, async ({ page }, info) => {
    await authority(page, { ...ASK, reversible: "act", starts: "act" });
    await page.goto("/settings/ai-hq");
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    const block = page.getByTestId("hq-authority-always-card");
    await expect(block).toContainText("Always a card");
    await expect(block).toContainText("the card says why");
    const items = block.getByRole("listitem");
    await expect(items).toHaveCount(6);
    for (const text of ["needs your input", "mission", "terminal session", "workflow", "step list", "Create the card"]) {
      await expect(block).toContainText(text);
    }
    for (const el of [block.locator("p").first(), items.first(), items.last()]) {
      expect(await contrast(el), `${await el.textContent()}`).toBeGreaterThanOrEqual(4.5);
    }
    const report = await block.evaluate((root) => {
      const vw = document.documentElement.clientWidth;
      const cut: string[] = [];
      for (const el of [root, ...root.querySelectorAll<HTMLElement>("p, li, span")]) {
        const r = el.getBoundingClientRect();
        if (r.width && (r.right > vw + 0.5 || r.left < -0.5)) cut.push(`${el.tagName} right=${Math.round(r.right)}`);
        if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== "visible")
          cut.push(`${el.tagName} cut ${el.scrollWidth}>${el.clientWidth}`);
      }
      const doc = document.scrollingElement!;
      return { cut, over: doc.scrollWidth - doc.clientWidth };
    });
    expect(report.cut, "cut off or past the edge").toEqual([]);
    expect(report.over, "the page scrolls sideways").toBeLessThanOrEqual(0);
    if (PHONE(page)) {
      for (const b of await page.getByTestId("hq-authority").getByRole("radio").all()) {
        expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
      }
    }
    await tall(page);
    await page.getByTestId("hq-authority").screenshot({ path: info.outputPath(`hq-authority-always-card-${theme}.png`) });
    await block.screenshot({ path: info.outputPath(`hq-authority-always-card-block-${theme}.png`) });
  });
}

for (const theme of ["dark", "light"] as const) {
  test(`authority: recent acts list · ${theme}`, async ({ page }, info) => {
    await authority(page, { ...ASK, reversible: "act" }, { acts: ACTS });
    await page.goto("/settings/ai-hq");
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    const list = page.getByTestId("hq-acts");
    await expect(list.getByRole("listitem")).toHaveCount(3);
    await expect(list).toContainText("Rename · docs-site: rewrite the install guide");
    await expect(list).toContainText("on a call");
    await tall(page);
    await page.getByTestId("hq-authority").screenshot({ path: info.outputPath(`hq-authority-standard-acts-${theme}.png`) });
  });

  test(`a card HQ ran itself reads Done by HQ, with no buttons · ${theme}`, async ({ page }, info) => {
    await shell(page, {
      action_id: PID,
      kind: "operation",
      op: "session.rename",
      risk: "reversible",
      label: "Rename",
      verb: "Rename",
      title: "docs-site: rewrite the install guide",
      text: "Renames it to “Install guide v2”.",
      needs: [],
      state: "done",
      summary: "Renamed.",
      reason: "",
      can_confirm: false,
      can_dismiss: false,
      decided_by: "hq",
    });
    const c = await openCard(page);
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    await expect(c.getByTestId("ask-operation-kicker")).toHaveText("Done by HQ");
    await expect(c.getByTestId("ask-operation-by-hq")).toContainText("Authority setting");
    await expect(c.getByRole("button")).toHaveCount(0);
    await c.screenshot({ path: info.outputPath(`hq-act-card-${theme}.png`) });
  });
}

// ---- A1b (#2391): starts or sends --------------------------------------------------------------

const STARTS: Classes = { ...ASK, reversible: "act", starts: "act" };

for (const theme of ["dark", "light"] as const) {
  test(`authority: the untrusted-text switch is labelled off and RISKY · ON, keyboard-reachable · ${theme}`, async ({ page }, info) => {
    const saves = await authority(page, STARTS);
    await page.goto("/settings/ai-hq");
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    const section = page.getByTestId("hq-authority");
    const row = section.getByTestId("hq-authority-untrusted-starts");
    const sw = row.getByRole("switch");
    await expect(sw).not.toBeChecked();
    await expect(row).toContainText("Off: HQ asks first then.");
    await expect(row.getByText("RISKY", { exact: true })).toBeVisible();
    // Only the class that has one draws it.
    await expect(section.getByTestId("hq-authority-untrusted-reversible")).toHaveCount(0);
    // The whole labelled row is the target; on a phone that is at least 44 px.
    const box = (await row.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    if (PHONE(page)) expect(box.width).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    const over = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(over).toBeLessThanOrEqual(0);
    await tall(page);
    await section.screenshot({ path: info.outputPath(`hq-authority-a1b-untrusted-off-${theme}.png`) });

    // The keyboard reaches it and Space switches it: one CAS write of exactly this switch.
    await sw.focus();
    await expect(sw).toBeFocused();
    const ring = await sw.evaluate((el) => getComputedStyle(el).outlineStyle);
    expect(ring).not.toBe("none");
    await page.keyboard.press("Space");
    await expect.poll(() => saves.length).toBe(1);
    expect(saves[0]).toEqual({ revision: 4, untrusted: { starts: true } });
    await expect(sw).toBeChecked();
    await expect(row.getByText("RISKY · ON", { exact: true })).toBeVisible();
    await expect(row).toContainText("A hostile report can now get HQ to start or send.");
    await section.screenshot({ path: info.outputPath(`hq-authority-a1b-untrusted-on-${theme}.png`) });

    // A tap switches it back off, against the next revision.
    await row.click();
    await expect.poll(() => saves.length).toBe(2);
    expect(saves[1]).toEqual({ revision: 5, untrusted: { starts: false } });
    await expect(sw).not.toBeChecked();
  });

  test(`authority: a stale switch save says so and Reload reads the current setting · ${theme}`, async ({ page }, info) => {
    const saves = await authority(page, STARTS, { conflict: true });
    await page.goto("/settings/ai-hq");
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    const section = page.getByTestId("hq-authority");
    const sw = section.getByTestId("hq-authority-untrusted-starts").getByRole("switch");
    await sw.click();
    await expect.poll(() => saves.length).toBe(1);
    await expect(section.getByRole("alert")).toContainText("changed elsewhere");
    await expect(sw).toBeDisabled();
    await expect(sw).not.toBeChecked();
    await tall(page);
    await section.screenshot({ path: info.outputPath(`hq-authority-a1b-stale-${theme}.png`) });
    await section.getByRole("button", { name: "Reload" }).click();
    await expect(sw).toBeEnabled();
    await expect(section.getByRole("alert")).toHaveCount(0);
  });
}

const SESSION_KEY = "claude-api:0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";

async function openThread(page: Page, testId: string) {
  await page.goto("/dashboard");
  const panel = await openAsk(page);
  await pickConversation(panel);
  const card = panel.getByTestId(testId);
  await expect(card).toBeVisible();
  return card;
}

for (const theme of ["dark", "light"] as const) {
  test(`a session HQ started reads Started by HQ, and its Open link opens it · ${theme}`, async ({ page }, info) => {
    await shell(page, {
      action_id: PID,
      kind: "session",
      title: "web-shop",
      agent: "Claude — API",
      text: "Add Polish as a UI language.",
      state: "started",
      engine: "claude-api",
      runtime: "api",
      bypass_default: false,
      bypass: false,
      session_key: SESSION_KEY,
      reason: "",
      notice: "",
      can_start: false,
      can_dismiss: false,
      decided_by: "hq",
    });
    const c = await openThread(page, "ask-session");
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    await expect(c.getByTestId("ask-session-kicker")).toHaveText("Started by HQ");
    await expect(c.getByTestId("ask-session-by-hq")).toContainText("Authority setting");
    await expect(c.getByTestId("ask-session-bypass-used")).toContainText("Off");
    await expect(c.getByRole("button", { name: /Start/ })).toHaveCount(0);
    const openLink = c.getByTestId("ask-session-open");
    const box = (await openLink.boundingBox())!;
    if (PHONE(page)) expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    await c.screenshot({ path: info.outputPath(`hq-a1b-started-${theme}.png`) });
    await openLink.click();
    await expect(page).toHaveURL(/\/s\/claude-api\/0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d/);
  });

  test(`a connector message HQ sent reads Sent by HQ · ${theme}`, async ({ page }, info) => {
    await shell(page, {
      action_id: PID,
      kind: "message",
      connector: "Matrix",
      recipient: "#deploys",
      recipient_kind: "room",
      recipient_members: 6,
      text: "Staging is green.",
      state: "sent",
      reason: "",
      code: "",
      can_send: false,
      can_dismiss: false,
      decided_by: "hq",
    });
    const c = await openThread(page, "ask-message");
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    await expect(c.getByTestId("ask-message-kicker")).toHaveText("Sent by HQ");
    await expect(c).toContainText("#deploys");
    await expect(c.getByTestId("ask-message-outcome")).toContainText("Matrix accepted it.");
    await expect(c.getByRole("button")).toHaveCount(0);
    await c.screenshot({ path: info.outputPath(`hq-a1b-sent-${theme}.png`) });
  });

  test(`an automation HQ ran now reads Ran by HQ · ${theme}`, async ({ page }, info) => {
    await shell(page, {
      action_id: PID,
      kind: "operation",
      op: "automation.run_now",
      risk: "external",
      label: "Run now",
      verb: "Run now",
      title: "Nightly sweep",
      text: "Runs it once now, within exactly the scope you approved; on a paused one it runs once without resuming. Its run shows in Automations.",
      needs: [],
      state: "done",
      summary: "A run started (dispatching). Its outcome shows in Automations.",
      reason: "",
      can_confirm: false,
      can_dismiss: false,
      decided_by: "hq",
    });
    const c = await openCard(page);
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    await expect(c.getByTestId("ask-operation-kicker")).toHaveText("Ran by HQ");
    await expect(c.getByRole("button")).toHaveCount(0);
    await c.screenshot({ path: info.outputPath(`hq-a1b-ran-${theme}.png`) });
  });

  test(`a start after HQ read a report asks first and says why; Start still works · ${theme}`, async ({ page }, info) => {
    const fake = await shell(page, {
      action_id: PID,
      kind: "session",
      title: "web-shop",
      agent: "Claude — API",
      text: "Fix the flaky deploy test, as the report suggests.",
      state: "pending",
      engine: "claude-api",
      runtime: "api",
      bypass_default: false,
      bypass: null,
      session_key: "",
      reason: "HQ read text from a session or connector in this conversation, so this asks first",
      notice: "",
      can_start: true,
      can_dismiss: true,
    });
    const bodies: Record<string, unknown>[] = [];
    await page.route(`**/api/ask/proposals/${PID}/decide`, (r) => {
      bodies.push(r.request().postDataJSON() as Record<string, unknown>);
      Object.assign(fake.conversations[0].turns[0].proposals![0], {
        state: "deciding",
        can_start: false,
        can_dismiss: false,
      });
      return r.fulfill({ status: 202, json: { proposal: { state: "deciding" } } });
    });
    const c = await openThread(page, "ask-session");
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    await expect(c.getByTestId("ask-session-kicker")).toHaveText("Asks first");
    await expect(c.getByTestId("ask-session-asks-first")).toContainText("so this asks first");
    const start = c.getByTestId("ask-session-start");
    if (PHONE(page)) expect((await start.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    await c.screenshot({ path: info.outputPath(`hq-a1b-asks-first-${theme}.png`) });
    await start.click();
    await expect.poll(() => bodies.length).toBe(1);
    expect(bodies[0]).toEqual({ decision: "start", bypass: false });
  });
}

// ---- A1c (#2396): destructive -------------------------------------------------------------------

const DESTRUCTIVE: Classes = { ...ASK, reversible: "act", starts: "act", destructive: "act" };

for (const theme of ["dark", "light"] as const) {
  test(`authority: Destructive acts, RISKY, with its own untrusted-text switch · ${theme}`, async ({ page }, info) => {
    const saves = await authority(page, STARTS);
    await page.goto("/settings/ai-hq");
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    const section = page.getByTestId("hq-authority");
    const row = section.getByTestId("hq-authority-row-destructive");
    await expect(row.getByText("RISKY", { exact: true }).first()).toBeVisible();
    await expect(section.getByTestId("hq-authority-later-destructive")).toHaveCount(0);

    const sw = section.getByTestId("hq-authority-untrusted-destructive");
    const toggle = sw.getByRole("switch");
    await expect(toggle).not.toBeChecked();
    await expect(toggle).toHaveAccessibleName("Destructive: also after untrusted text");
    const box = (await sw.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    const over = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(over).toBeLessThanOrEqual(0);
    await tall(page);
    await section.screenshot({ path: info.outputPath(`hq-authority-a1c-destructive-off-${theme}.png`) });

    // The keyboard reaches it and Space switches it: one CAS write of exactly this switch.
    await toggle.focus();
    const ring = await toggle.evaluate((el) => getComputedStyle(el).outlineStyle);
    expect(ring).not.toBe("none");
    await page.keyboard.press("Space");
    await expect.poll(() => saves.length).toBe(1);
    expect(saves[0]).toEqual({ revision: 4, untrusted: { destructive: true } });
    await expect(toggle).toBeChecked();
    await expect(sw).toContainText("A hostile report can now get HQ to archive or delete.");
    await expect(sw.getByText("RISKY · ON", { exact: true })).toBeVisible();
    // The starts switch is its own: untouched.
    await expect(
      section.getByTestId("hq-authority-untrusted-starts").getByRole("switch"),
    ).not.toBeChecked();

    // Its Ask / Act row saves exactly the class, against the next revision.
    await row.getByRole("radio", { name: "Act" }).click();
    await expect.poll(() => saves.length).toBe(2);
    expect(saves[1]).toEqual({ revision: 5, classes: { destructive: "act" } });
    await section.screenshot({ path: info.outputPath(`hq-authority-a1c-destructive-on-${theme}.png`) });
  });

  test(`authority: a stale Destructive switch save says so and Reload recovers · ${theme}`, async ({ page }) => {
    const saves = await authority(page, DESTRUCTIVE, { conflict: true });
    await page.goto("/settings/ai-hq");
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    const section = page.getByTestId("hq-authority");
    const toggle = section.getByTestId("hq-authority-untrusted-destructive").getByRole("switch");
    await toggle.click();
    await expect.poll(() => saves.length).toBe(1);
    await expect(section.getByRole("alert")).toContainText("changed elsewhere");
    await expect(toggle).not.toBeChecked();
    await section.getByRole("button", { name: "Reload" }).click();
    await expect(toggle).toBeEnabled();
  });

  for (const [op, label, kicker, summary] of [
    ["session.archive", "Archive", "Archived by HQ", "Archived."],
    ["project.delete", "Delete project", "Deleted by HQ", "Project deleted. Its sessions were kept."],
  ] as const) {
    test(`a ${op} HQ ran itself reads ${kicker}, with no buttons · ${theme}`, async ({ page }, info) => {
      await shell(page, {
        action_id: PID,
        kind: "operation",
        op,
        risk: op === "project.delete" ? "destructive" : "reversible",
        label,
        verb: label,
        title: "flaky deploy test",
        text: "Stops its agent and moves it to the archive. You can unarchive it later.",
        needs: [],
        state: "done",
        summary,
        reason: "",
        can_confirm: false,
        can_dismiss: false,
        decided_by: "hq",
      });
      const c = await openCard(page);
      await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
      await expect(c.getByTestId("ask-operation-kicker")).toHaveText(kicker);
      await expect(c.getByTestId("ask-operation-by-hq")).toContainText("Authority setting");
      await expect(c.getByRole("button")).toHaveCount(0);
      await c.screenshot({ path: info.outputPath(`hq-a1c-${op}-${theme}.png`) });
    });
  }
}

// ---- #2768: console mode -------------------------------------------------------------------------

async function noSideways(page: Page, root: Locator) {
  const report = await root.evaluate((el) => {
    const vw = document.documentElement.clientWidth;
    const cut: string[] = [];
    for (const n of [el, ...el.querySelectorAll<HTMLElement>("p, li, span, button")]) {
      const r = n.getBoundingClientRect();
      if (r.width && (r.right > vw + 0.5 || r.left < -0.5)) cut.push(`${n.tagName} right=${Math.round(r.right)}`);
      if (n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).overflowX !== "visible")
        cut.push(`${n.tagName} cut ${n.scrollWidth}>${n.clientWidth}`);
    }
    const doc = document.scrollingElement!;
    return { cut, over: doc.scrollWidth - doc.clientWidth };
  });
  expect(report.cut, "cut off or past the edge").toEqual([]);
  expect(report.over, "the page scrolls sideways").toBeLessThanOrEqual(0);
}

for (const theme of ["dark", "light"] as const) {
  test(`authority: the mode comes first; HQ does it hides the grid, Advanced shows it · ${theme}`, async ({ page }, info) => {
    const saves = await authority(page, { ...ASK, reversible: "act" }, { mode: "console" });
    await page.goto("/settings/ai-hq");
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    const section = page.getByTestId("hq-authority");
    const consoleMode = section.getByTestId("hq-authority-mode-console");
    await expect(consoleMode).toHaveAttribute("aria-checked", "true");
    const inPlace = section.getByTestId("hq-authority-in-place");
    await expect(inPlace).toContainText("HQ can never change its own settings");
    await expect(inPlace.getByRole("listitem")).toHaveCount(4);
    await expect(section.getByTestId("hq-authority-preset-standard")).toHaveCount(0);
    await expect(section.getByTestId("hq-authority-row-reversible")).toHaveCount(0);
    await expect(section.getByTestId("hq-authority-always-card")).toHaveCount(0);
    await expect(section.getByTestId("hq-authority-locked")).toBeVisible();
    for (const el of [inPlace.getByRole("listitem").first(), consoleMode.locator("span").last()]) {
      expect(await contrast(el), `${await el.textContent()}`).toBeGreaterThanOrEqual(4.5);
    }
    for (const b of await section.getByRole("radio").all()) {
      expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    }
    await noSideways(page, section);
    await tall(page);
    await section.screenshot({ path: info.outputPath(`hq-authority-console-${theme}.png`) });

    await section.getByTestId("hq-authority-mode-advanced").click();
    await expect.poll(() => saves.length).toBe(1);
    expect(saves[0]).toEqual({ revision: 4, mode: "advanced" });
    await expect(section.getByTestId("hq-authority-mode-advanced")).toHaveAttribute("aria-checked", "true");
    await expect(section.getByTestId("hq-authority-preset-standard")).toHaveAttribute("aria-checked", "true");
    await expect(section.getByTestId("hq-authority-always-card")).toBeVisible();
    await expect(section.getByTestId("hq-authority-in-place")).toHaveCount(0);
    await noSideways(page, section);
    await section.screenshot({ path: info.outputPath(`hq-authority-advanced-${theme}.png`) });

    await section.getByTestId("hq-authority-mode-console").click();
    await expect.poll(() => saves.length).toBe(2);
    expect(saves[1]).toEqual({ revision: 5, mode: "console" });
  });

  test(`authority: when a release turns HQ does it off, it is shown but cannot be picked · ${theme}`, async ({ page }) => {
    const saves = await authority(page, { ...ASK, reversible: "act" }, { mode: "advanced", consoleAvailable: false });
    await page.goto("/settings/ai-hq");
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    const section = page.getByTestId("hq-authority");
    await expect(section.getByTestId("hq-authority-mode-advanced")).toHaveAttribute("aria-checked", "true");
    await expect(section.getByTestId("hq-authority-mode-console")).toBeDisabled();
    const note = section.getByTestId("hq-authority-mode-unavailable");
    await expect(note).toContainText("turned off in this release");
    expect(await contrast(note)).toBeGreaterThanOrEqual(4.5);
    await expect(section.getByTestId("hq-authority-preset-standard")).toHaveAttribute("aria-checked", "true");
    await section.getByTestId("hq-authority-mode-console").click({ force: true });
    await page.waitForTimeout(300);
    expect(saves).toEqual([]);
    await noSideways(page, section);
  });

  test(`console mode: an act is one line with Undo, and Undo reads as a line · ${theme}`, async ({ page }, info) => {
    const fake = await shell(page, {
      action_id: PID,
      kind: "operation",
      op: "project.rename",
      risk: "reversible",
      label: "Rename project",
      verb: "Rename",
      title: "web",
      text: "Renames web to “storefront”.",
      needs: [],
      state: "done",
      summary: "Renamed.",
      reason: "",
      can_confirm: false,
      can_dismiss: false,
      decided_by: "hq",
      line: true,
      can_undo: true,
    });
    const undos: string[] = [];
    await page.route(`**/api/ask/proposals/${PID}/undo`, (r) => {
      undos.push(r.request().method());
      const t = fake.conversations[0].turns[0];
      Object.assign(t.proposals![0], { undone: true, can_undo: false });
      t.proposals!.push({
        action_id: "b".repeat(32),
        kind: "operation",
        op: "project.rename",
        risk: "reversible",
        label: "Rename project",
        verb: "Rename",
        title: "storefront",
        text: "Renames storefront to “web”.",
        needs: [],
        state: "done",
        summary: "Renamed.",
        reason: "",
        can_confirm: false,
        can_dismiss: false,
        line: true,
        undo_of: true,
      });
      return r.fulfill({ status: 202, json: { proposal: { state: "deciding" } } });
    });
    await page.goto("/dashboard");
    const panel = await openAsk(page);
    await pickConversation(panel);
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    const line = panel.getByTestId("ask-act-line").first();
    await expect(line).toBeVisible();
    await expect(panel.getByTestId("ask-operation")).toHaveCount(0);
    await expect(line).toContainText("Rename project · web");
    await expect(line.getByTestId("ask-act-line-outcome")).toHaveText("Done");
    const undo = line.getByTestId("ask-act-undo");
    const box = (await undo.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    expect(box.width).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    // The ghost button's colour transitions (--t-fast) after the theme switch above: read it settled.
    await expect.poll(() => contrast(undo)).toBeGreaterThanOrEqual(4.5);
    await expect.poll(() => contrast(line.getByTestId("ask-act-line-outcome"))).toBeGreaterThanOrEqual(4.5);
    await noSideways(page, panel.getByTestId("ask-act-line-wrap").first());
    await line.screenshot({ path: info.outputPath(`hq-act-line-${theme}.png`) });

    await undo.click();
    await expect.poll(() => undos).toEqual(["POST"]);
    const lines = panel.getByTestId("ask-act-line");
    await expect(lines).toHaveCount(2);
    await expect(lines.first()).toHaveAttribute("data-undone", "true");
    await expect(lines.first().getByTestId("ask-act-line-outcome")).toHaveText("Undone");
    await expect(lines.first().getByTestId("ask-act-undo")).toHaveCount(0);
    await expect(lines.nth(1)).toContainText("Undo: Rename project · storefront");
    await expect(panel.getByRole("button", { name: "Undo" })).toHaveCount(0);
    for (const l of await lines.all()) {
      expect(await contrast(l.getByTestId("ask-act-line-outcome"))).toBeGreaterThanOrEqual(4.5);
    }
    for (const w of await panel.getByTestId("ask-act-line-wrap").all()) await noSideways(page, w);
    await panel.screenshot({ path: info.outputPath(`hq-act-line-undone-${theme}.png`) });
  });
}
