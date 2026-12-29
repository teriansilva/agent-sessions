/** HQ and the workflow gallery (#2731), in a real browser on desktop and phone, both themes.
 *
 *  HQ's gallery card is the setup form's confirmation in the conversation: the answers by their
 *  questions, the building blocks ("What this sets up", each new or yours already), the
 *  installer's own lines, and one button that is offered only once all of it is on screen. A card
 *  proposed after HQ read untrusted text says so above the answers; a mission item's card names
 *  its project and that each run is approved; a done card links to the automation. What a DOM
 *  emulator cannot prove: that a long folder line and a long answer wrap inside the card at phone
 *  width, that a label never runs into its value, that every control holds the touch floor and
 *  that the text meets AA in both themes.
 *
 *  "Something else" in the gallery hands the operator's sentence to HQ as a new conversation's
 *  first message, once, and sets nothing up itself. What the page SENT is asserted. The server
 *  side is pinned in tests/test_ask_workflows.py. */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { WORKFLOWS_ADD_PATH, automationPath } from "../src/lib/routes";
import { decideRoute, minTarget, noSidewaysScroll, open, PID, shell } from "./askOperationShell";
import { ASK_STREAM, fulfillAsk } from "./askStream";
import { animationsSettled } from "./nightjarShell";
import { TOUCH_FLOOR } from "./touchTarget";
import { mockWorkflows } from "./workflows";

const WID = "ab12cd34ef56ab78";
const AID = "0123456789abcdef";
const FOLDER = "/home/operator/projects/a-rather-long-folder-name/keep-a-report-up-to-date-3f9a1c20";
const LINES = [
  `Create a project “Keep a report up to date” in ${FOLDER}.`,
  "Starts a session with Claude Code (API) every day at 07:00 (Europe/Vienna).",
  "Permission bypass: off. The agent asks before it uses a tool.",
  "At most 24 runs a day. Pauses after 3 failures in a row.",
  "A run is stopped after 30 minutes. Tokens per run are not limited.",
  "Run once now, then on its schedule.",
];
const TOPIC =
  "Flats and houses under 60,000 € in Cluj-Napoca and the villages around it, with the asking price per square metre and what changed since the last report";

const CARD = {
  action_id: PID,
  kind: "operation",
  op: "workflow.install",
  risk: "external",
  label: "Set up workflow",
  verb: "Set up and run now",
  title: "Keep a report up to date",
  text: "Sets up the building blocks below with your answers and turns the automation on. From then it starts an agent by itself, within exactly what is listed. It also runs once now.",
  needs: [],
  state: "pending",
  summary: "",
  reason: "",
  can_confirm: true,
  can_dismiss: true,
  content: true,
};

const BLOCKS = [
  { kind: "automation", name: "Keep a report up to date", detail: "Starts one session per run, on its schedule, as the specialist below and with the template below.", new: true },
  { kind: "template", name: "Keep a report up to date", detail: "The instructions. Variables: topic, focus.", new: true },
  { kind: "specialist", name: "Researcher", detail: "Version 2.", new: false },
  { kind: "skill", name: "research-with-citations", detail: "In your Library already; used unchanged.", new: false },
  { kind: "project", name: "Keep a report up to date", detail: FOLDER, new: true },
];

const INSTALL = {
  kind: "workflow",
  answers: [
    { label: "What should the report cover?", value: TOPIC },
    { label: "How often should I update it?", value: "daily 07:00" },
    { label: "Sources to prefer", value: ["imobiliare.example", "storia.example/cluj"] },
  ],
  project: null,
  blocks: BLOCKS,
  lines: LINES,
  after_untrusted: true,
};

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

/** Nothing inside `card` passes its right edge, and no label runs into its value. */
async function fitsItsCard(card: Locator) {
  const report = await card.evaluate((root) => {
    const edge = root.getBoundingClientRect().right + 0.5;
    const past: string[] = [];
    for (const el of root.querySelectorAll<HTMLElement>('dt, dd, li, p, span, strong, button, a, [role="listitem"]')) {
      const r = el.getBoundingClientRect();
      if (r.width && r.right > edge) past.push(`${el.tagName} "${(el.textContent || "").slice(0, 40)}"`);
    }
    const merged: string[] = [];
    for (const dt of root.querySelectorAll<HTMLElement>('[data-testid="ask-workflow-answer"] dt')) {
      const dd = dt.nextElementSibling as HTMLElement;
      const range = document.createRange();
      range.selectNodeContents(dt);
      const text = range.getBoundingClientRect();
      const value = dd.getBoundingClientRect();
      // Beside its value the label ends before it; stacked, it ends above it.
      if (text.right > value.left + 0.5 && text.bottom > value.top + 0.5)
        merged.push(dt.textContent || "");
    }
    return { past, merged };
  });
  expect(report.past, "text past the card's right edge").toEqual([]);
  expect(report.merged, "labels running into their values").toEqual([]);
}

for (const theme of ["dark", "light"] as const) {
  test(`a gallery card shows the answers, the building blocks, the installer's lines and the untrusted-text note, then sets up on one tap (${theme})`, async ({ page }, info) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
    const fake = await shell(page, { ...CARD });
    let served = false;
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    await page.route(`**/api/ask/proposals/${PID}/content`, async (r) => {
      await held;
      served = true;
      return r.fulfill({ json: INSTALL });
    });
    const bodies = await decideRoute(fake, page, {
      state: "done",
      summary: "Set up and switched on. Its first run started.",
      workflow: { id: WID, automation_id: AID },
    });
    const c = await open(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

    // Until what it will do is on screen, there is nothing to confirm.
    const confirm = c.getByTestId("ask-operation-confirm");
    await expect(confirm).toBeDisabled();
    expect(served).toBe(false);
    release();

    const body = c.getByTestId("ask-workflow");
    await expect(body).toBeVisible();
    const note = body.getByTestId("ask-workflow-untrusted");
    await expect(note).toContainText("Check the answers.");
    await expect(note).toContainText("may come from that text, not from you");
    const answers = body.getByTestId("ask-workflow-answer");
    await expect(answers).toHaveCount(3);
    await expect(answers.nth(0)).toContainText(TOPIC);
    await expect(answers.nth(2)).toContainText("storia.example/cluj");
    await expect(body.getByTestId("ask-workflow-project")).toHaveCount(0);
    // "What this sets up": the setup form's own list, each block new or yours already.
    const blocks = body.getByRole("list", { name: "What this sets up" }).getByRole("listitem");
    await expect(blocks).toHaveCount(BLOCKS.length);
    await expect(blocks.nth(0)).toContainText("new · Workflows → Automations");
    await expect(blocks.nth(2)).toContainText("Researcher");
    await expect(blocks.nth(2)).toContainText("yours already · used as it is");
    await expect(blocks.nth(4)).toContainText(FOLDER);
    const lines = body.getByTestId("ask-workflow-lines").getByRole("listitem");
    await expect(lines).toHaveText(LINES);
    await expect(c).toContainText("Runs agents unattended");

    // The note comes before the answers, and the answers and lines before the button.
    const y = async (l: Locator) => (await l.boundingBox())!.y;
    expect(await y(note)).toBeLessThan(await y(answers.first().locator("dt")));
    expect(await y(answers.last().locator("dt"))).toBeLessThan(await y(blocks.first()));
    expect(await y(blocks.last())).toBeLessThan(await y(lines.first()));
    expect(await y(lines.last())).toBeLessThan(await y(confirm));

    await animationsSettled(page);
    await fitsItsCard(c);
    await noSidewaysScroll(page);
    await expect(confirm).toBeEnabled();
    await expect(confirm).toHaveText("Set up and run now");
    const dismiss = c.getByTestId("ask-operation-dismiss");
    for (const control of [confirm, dismiss]) await minTarget(control);
    for (const text of [
      note.locator("div").first(),
      answers.first().locator("dt"),
      answers.first().locator("dd span").first(),
      blocks.first().locator("span").nth(1),
      lines.first(),
      c.getByTestId("ask-operation-text"),
    ])
      expect(await contrast(text), `AA contrast (${theme})`).toBeGreaterThanOrEqual(4.5);
    await c.screenshot({ path: `test-results/ask-workflow-install-${theme}-${info.project.name}.png` });

    await confirm.click();
    await expect.poll(() => bodies.length).toBe(1);
    expect(bodies[0]).toEqual({ decision: "confirm" });
    const outcome = c.getByTestId("ask-operation-outcome");
    await expect(outcome).toContainText("Set up and switched on. Its first run started.");
    const link = c.getByTestId("ask-workflow-open");
    await expect(link).toHaveText("Open the automation");
    await expect(link).toHaveAttribute("href", automationPath(AID));
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    await expect(c.getByTestId("ask-operation-confirm")).toHaveCount(0);
    await noSidewaysScroll(page);
  });
}

test("a mission item's card names its project and says each run is approved", async ({ page }, info) => {
  await shell(page, {
    ...CARD,
    verb: "Set up",
    title: "Reviewed research brief",
    text: "Sets up one automation over the playbook deployed in the project below, within exactly what is listed. It creates nothing else.",
    per_run_approval: true,
  });
  const approval = "Each run prepares a mission. No agent starts until you approve it on its card.";
  await page.route(`**/api/ask/proposals/${PID}/content`, (r) =>
    r.fulfill({
      json: {
        kind: "workflow",
        answers: [{ label: "How often?", value: "weekly mon 08:00" }],
        project: { name: "Market" },
        blocks: [
          { kind: "automation", name: "Reviewed research brief", detail: "Prepares one mission per run, on its schedule, from the playbook below.", new: true },
          { kind: "playbook", name: "Research brief", detail: "Deployed in “Market”. Procedure: Research.", new: false },
          { kind: "specialist", name: "researcher", detail: "Version 1, for the step “draft”.", new: false },
          { kind: "project", name: "Market", detail: "Yours already.", new: false },
        ],
        lines: ["Create nothing but the automation. Use the playbook “Research brief” deployed in the project “Market”, and your specialists as its team.", approval],
        after_untrusted: false,
      },
    }),
  );
  const c = await open(page);
  const body = c.getByTestId("ask-workflow");
  await expect(body.getByTestId("ask-workflow-untrusted")).toHaveCount(0);
  await expect(body.getByTestId("ask-workflow-project")).toContainText("Market");
  const blocks = body.getByRole("list", { name: "What this sets up" }).getByRole("listitem");
  await expect(blocks).toHaveCount(4);
  await expect(blocks.nth(1)).toContainText("yours already · used as it is");
  await expect(body.getByTestId("ask-workflow-lines").getByRole("listitem").last()).toHaveText(approval);
  await expect(c).toContainText("Approval per run");
  await expect(c).not.toContainText("Runs agents unattended");
  await animationsSettled(page);
  await fitsItsCard(c);
  await noSidewaysScroll(page);
  const confirm = c.getByTestId("ask-operation-confirm");
  await expect(confirm).toHaveText("Set up");
  await expect(confirm).toBeEnabled();
  await minTarget(confirm);
  await c.screenshot({ path: `test-results/ask-workflow-mission-${info.project.name}.png` });
});

async function picker(page: Page) {
  await shell(page, { ...CARD });
  const workflows = await mockWorkflows(page);
  const sent: { text: string; cid: string }[] = [];
  await page.route(ASK_STREAM, (r) => {
    const req = r.request().postDataJSON() as { text: string };
    const cid = /\/(ask_[0-9a-f]{32})\/message\/stream$/.exec(new URL(r.request().url()).pathname)![1];
    sent.push({ text: req.text, cid });
    return fulfillAsk(r, { answer: "Nothing in the gallery fits that yet. It has two items: a report and a price watch." });
  });
  return { workflows, sent };
}

test("Something else hands the sentence to HQ once and sets nothing up", async ({ page }, info) => {
  const { workflows, sent } = await picker(page);
  await page.goto(WORKFLOWS_ADD_PATH);
  const entry = page.getByTestId("workflows-something-else");
  await expect(entry).toBeVisible();
  await expect(entry.getByTestId("workflow-else")).toBeVisible();
  // It sits under the gallery's items, not among them.
  const cards = page.getByTestId("workflow-card");
  await expect(cards).toHaveCount(2);
  const last = (await cards.last().boundingBox())!;
  expect((await entry.boundingBox())!.y).toBeGreaterThanOrEqual(last.y + last.height - 0.5);

  const ask = entry.getByTestId("workflow-else-ask");
  const field = entry.getByLabel("What do you want done?");
  await expect(ask).toBeDisabled();
  await expect(entry.getByTestId("workflow-else-hint")).toHaveText("Write a sentence first.");
  await animationsSettled(page);
  for (const control of [ask, field]) await minTarget(control);
  expect((await ask.boundingBox())!.width).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  // What this entry adds. The section heading is the design system's label colour, as on every
  // page, and is not this entry's to measure.
  for (const text of [entry.locator("p").first(), entry.getByTestId("workflow-else-hint")])
    expect(await contrast(text)).toBeGreaterThanOrEqual(4.5);

  await field.fill("Tell me every Monday which of my domains expire in the next sixty days");
  await expect(entry.getByTestId("workflow-else-hint")).toContainText("Nothing is set up until you confirm");
  await expect(ask).toBeEnabled();
  // Nothing on the page reaches past the screen, with the sentence in the field.
  const edge = await page.evaluate(() => document.documentElement.clientWidth);
  for (const el of [entry, ask, field]) {
    const box = (await el.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(edge + 0.5);
  }
  await noSidewaysScroll(page);
  await entry.screenshot({ path: `test-results/workflow-else-${info.project.name}.png` });

  await ask.click();
  await expect(page).toHaveURL(/\/hq\/c\/ask_/);
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].text).toBe(
    "Set up a workflow for me: Tell me every Monday which of my domains expire in the next sixty days",
  );
  // HQ answered in that conversation; this page set nothing up and previewed nothing.
  await expect(page.getByText("Nothing in the gallery fits that yet.")).toBeVisible();
  expect(workflows.workflows).toHaveLength(0);
  expect(workflows.requests.filter((r) => r.method !== "GET")).toEqual([]);

  // A reload does not send it again.
  await page.reload();
  await expect(page.getByText("Nothing in the gallery fits that yet.")).toBeVisible();
  expect(sent).toHaveLength(1);
});

test("Something else without an AI endpoint says what HQ needs and offers no field", async ({ page }) => {
  await picker(page);
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        auth_mode: "none",
        username: null,
        terminal_backend: "ws",
        pulse: { configured: false },
        new_session_engines: ["claude"],
        onboarded: true,
      },
    }),
  );
  await page.goto(WORKFLOWS_ADD_PATH);
  const entry = page.getByTestId("workflows-something-else");
  await expect(entry.getByTestId("workflow-else")).toHaveCount(0);
  await expect(entry.getByTestId("workflow-else-unavailable")).toContainText("HQ needs an AI endpoint first.");
  await expect(entry.getByTestId("workflow-else-text")).toHaveCount(0);
  await expect(entry.getByTestId("workflow-else-ask")).toHaveCount(0);
  const link = entry.getByRole("link", { name: "Set it up in Settings" });
  expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  // Putting the blocks together by hand needs no HQ.
  await expect(entry.getByRole("link", { name: "New automation" })).toBeVisible();
});
