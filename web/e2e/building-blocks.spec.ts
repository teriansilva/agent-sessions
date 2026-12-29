// The building blocks of an automation (#2653), in a real browser, desktop and phone.
//
// A workflow from the gallery is nothing but ordinary objects: an automation and the prompt
// template it sends. These checks are layout and link facts jsdom cannot see: every block has a
// 44 px way into its own editor, nothing passes the right edge on a phone, the kind labels meet
// AA, and the template's editor says which automation a save will hold up BEFORE the save.
import { expect, test, type Locator, type Page } from "@playwright/test";

import { AUTOMATIONS_PATH, automationPath } from "../src/lib/routes";
import { automation, mockAutomations, targetsAndOverflow } from "./automations";
import { animationsSettled } from "./nightjarShell";
import { TOUCH_FLOOR } from "./touchTarget";

const TEMPLATE = {
  id: "wf-0123456789abcdef",
  name: "Keep a report up to date",
  description: "Made by the workflow gallery.",
  tags: ["workflow"],
  body: "The report is about: {{topic}}\n\nFocus on: {{focus}}\n",
  fields: [
    { name: "topic", label: "What is the report about?", default: "", required: true, source: "template", kind: "text" },
    { name: "focus", label: "Anything to focus on?", default: "(none given)", required: false, source: "template", kind: "text" },
  ],
  images: [],
  created_at: 1_797_000_000,
  updated_at: 1_797_000_000,
  used_count: 0,
  last_used_at: null,
};

const LIMITS = {
  templates_max: 200,
  name_max: 120,
  description_max: 300,
  tags_max: 8,
  body_max: 100_000,
  fields_max: 12,
  label_max: 60,
  default_max: 500,
  images_max: 8,
  image_suffixes: [".png"],
};

const LONG = "Open-weight language models released this quarter, with licences and hardware needs";

function made() {
  return automation({
    id: "a1",
    name: "Keep a report up to date",
    action: {
      kind: "start_session",
      engine: "claude-api",
      model: null,
      folder: "/home/operator/projects/keep-a-report-up-to-date-02cdbcc4",
      bypass: false,
      message: { template_id: TEMPLATE.id, values: { topic: LONG } },
      close_when_done: true,
    },
    made_from: {
      kind: "workflow_gallery",
      item: "keep-a-report-up-to-date",
      title: "Keep a report up to date",
      install: "0123456789abcdef",
      at: 1_797_279_042,
    },
    blocks: [
      { kind: "template", id: TEMPLATE.id, name: TEMPLATE.name, detail: `topic = ${LONG}` },
      { kind: "specialist", id: "researcher", name: "Researcher", detail: "version 1" },
      { kind: "skill", id: "research-with-citations", name: "research-with-citations", detail: "through Researcher" },
      {
        kind: "project",
        id: "p-report",
        name: "Keep a report up to date",
        detail: "/home/operator/projects/keep-a-report-up-to-date-02cdbcc4",
      },
      { kind: "webhook", id: "gone", name: "gone", detail: "", missing: true },
    ],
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

async function mockTemplates(page: Page) {
  await page.route(/\/api\/templates(\?.*)?$/, (r) => r.fulfill({ json: { templates: [TEMPLATE], limits: LIMITS } }));
  await page.route("**/api/template-variables**", (r) => r.fulfill({ json: { variables: [] } }));
}

test("an automation lists its building blocks, each with a way into its own editor (#2653)", async ({ page }) => {
  await mockAutomations(page, { automations: [made()] });
  await page.goto(automationPath("a1"));
  const panel = page.getByTestId("automation-blocks");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("automation-made-from")).toContainText("the workflow gallery item “Keep a report up to date”");
  const rows = panel.getByTestId("automation-block");
  await expect(rows).toHaveCount(5);
  await expect(rows.nth(0)).toContainText("Prompt template");
  await expect(rows.nth(0)).toContainText(LONG);
  await expect(panel.getByRole("link", { name: "Open prompt template Keep a report up to date" })).toHaveAttribute(
    "href",
    `/templates/${TEMPLATE.id}`,
  );
  await expect(panel.getByRole("link", { name: "Open specialist Researcher" })).toHaveAttribute(
    "href",
    "/library/specialists/researcher",
  );
  await expect(panel.getByRole("link", { name: "Open skill research-with-citations" })).toHaveAttribute(
    "href",
    "/library/skills/research-with-citations",
  );
  await expect(panel.getByRole("link", { name: /^Open project/ })).toHaveAttribute("href", "/projects/p-report");
  // A block that is gone is still named, and offers no link into nothing.
  await expect(rows.nth(4)).toContainText("no longer exists");
  await expect(rows.nth(4).getByRole("link")).toHaveCount(0);
  await animationsSettled(page);
  await targetsAndOverflow(page, '[data-testid="automation-blocks"]');
  for (const theme of ["dark", "light"]) {
    await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    for (const el of [rows.nth(0).locator("span").first(), page.getByTestId("automation-made-from"), rows.nth(4).locator("span").last()])
      expect(await contrast(el), `${theme}: ${await el.textContent()}`).toBeGreaterThanOrEqual(4.5);
  }
});

test("an automation with no blocks to name shows no empty panel (#2653)", async ({ page }) => {
  await mockAutomations(page, { automations: [automation({ id: "a1", blocks: [], made_from: null })] });
  await page.goto(automationPath("a1"));
  await expect(page.getByTestId("automation-runs")).toBeVisible();
  await expect(page.getByTestId("runs-empty")).toBeVisible();
  await expect(page.getByTestId("automation-blocks")).toHaveCount(0);
});

test("the prompt template's editor names the automation a save will hold up, and links to it (#2653)", async ({ page }) => {
  await mockAutomations(page, { automations: [made(), automation({ id: "a2", name: "Another one" })] });
  await mockTemplates(page);
  await page.goto(`/templates/${TEMPLATE.id}`);
  const note = page.getByTestId("template-used-by");
  await expect(note).toBeVisible();
  await expect(note).toContainText("Automations that send this template: 1");
  await expect(note).toContainText("waits for your approval before its next run");
  const link = note.getByRole("link", { name: "Keep a report up to date" });
  await expect(link).toHaveAttribute("href", automationPath("a1"));
  // The template stays editable: the text is a field, and the note is not a lock.
  await expect(page.getByLabel(/^name/i)).toBeEditable();
  await animationsSettled(page);
  const box = (await link.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(43.99);
  const overflow = await page.evaluate(() => document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  const nb = (await note.boundingBox())!;
  expect(nb.x + nb.width).toBeLessThanOrEqual(page.viewportSize()!.width + 0.5);
  expect(await contrast(note.locator("strong"))).toBeGreaterThanOrEqual(4.5);
});

test("Delete says what stays and offers the gallery-made template only when nothing else uses it (#2653)", async ({ page }) => {
  const own = { ...made().made_from, template_id: TEMPLATE.id };
  const withLimit = { ...made(), made_from: own, policy: { ...made().policy, max_run_minutes: 45 } };
  const fake = await mockAutomations(page, { automations: [withLimit] });
  await page.goto(automationPath("a1"));
  await expect(page.getByTestId("automation-run-limit")).toHaveText("A run is stopped after 45 minutes.");

  await page.goto(AUTOMATIONS_PATH);
  await page.getByTestId("automation-more").first().click();
  await page.getByTestId("automation-menu").getByRole("menuitem", { name: "Delete…" }).click();
  const dialog = page.getByRole("dialog", { name: /Delete/ });
  await expect(dialog.getByTestId("automation-delete-stays")).toContainText(
    "What stays: its prompt template, specialist, skill, project and webhook",
  );
  const box = dialog.getByTestId("automation-delete-template");
  await expect(box).not.toBeChecked(); // never by default
  const row = await box.locator("xpath=ancestor::label").boundingBox();
  expect(row!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  await box.check();
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect.poll(() => fake.requests.filter((r) => r.method === "DELETE").length).toBe(1);
  expect(fake.requests.find((r) => r.method === "DELETE")!.query).toContain("template=1");
  await expect(page.getByText("Its prompt template was deleted too.")).toBeVisible();
});

test("a template another automation uses is not offered, and the delete never asks for it (#2653)", async ({ page }) => {
  const own = { ...made().made_from, template_id: TEMPLATE.id };
  const other = automation({
    id: "a2",
    name: "By hand",
    action: { ...made().action, message: { template_id: TEMPLATE.id, values: { topic: "x" } } },
  });
  const fake = await mockAutomations(page, { automations: [{ ...made(), made_from: own }, other] });
  await page.goto(AUTOMATIONS_PATH);
  await page
    .locator('[data-testid="automation-row"]', { hasText: "Keep a report up to date" })
    .getByTestId("automation-more")
    .click();
  await page.getByTestId("automation-menu").getByRole("menuitem", { name: "Delete…" }).click();
  const dialog = page.getByRole("dialog", { name: /Delete/ });
  await expect(dialog.getByTestId("automation-delete-stays")).toBeVisible();
  await expect(dialog.getByTestId("automation-delete-template")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect.poll(() => fake.requests.filter((r) => r.method === "DELETE").length).toBe(1);
  expect(fake.requests.find((r) => r.method === "DELETE")!.query).not.toContain("template");
});

test("instructions still held as plain text move into a prompt template after one read confirmation (#2653)", async ({
  page,
}) => {
  const INSTALL = "0123456789abcdef";
  const plain = () => ({
    ...made(),
    action: { ...(made().action as Record<string, unknown>), message: { text: "Research the topic and update report.md." } },
    blocks: [],
  });
  const fake = await mockAutomations(page, { automations: [plain()] });
  const calls: { path: string; body: unknown }[] = [];
  const LINES = [
    "Create the prompt template “Keep a report up to date” from the instructions this automation sends now.",
    "Send that template with your answers. The message a run gets stays the same.",
    "Nothing else changes: its schedule, folder, permissions and run limit stay as they are.",
  ];
  let digest = "d1";
  await page.route(new RegExp(`/api/workflows/${INSTALL}/template(/preview)?$`), async (r) => {
    const path = new URL(r.request().url()).pathname;
    const body = r.request().postDataJSON() as { bound_digest?: string } | null;
    calls.push({ path, body });
    if (path.endsWith("/preview")) return r.fulfill({ json: { done: false, lines: LINES, bound_digest: digest } });
    if (body?.bound_digest !== digest)
      return r.fulfill({
        status: 409,
        json: { detail: "this changed since you read it", preview: { done: false, lines: LINES, bound_digest: digest } },
      });
    fake.state.automations[0] = made();
    return r.fulfill({ json: { done: true, template_id: TEMPLATE.id, automation_id: "a1" } });
  });
  await page.goto(automationPath("a1"));
  const box = page.getByTestId("automation-move-template");
  await expect(box).toContainText("plain text on this automation");
  // Reading it changes nothing.
  await page.getByTestId("automation-move-template-open").click();
  const dialog = page.getByTestId("automation-move-template-dialog");
  await expect(page.getByTestId("automation-move-template-lines").locator("li")).toHaveText(LINES);
  expect(calls.filter((c) => !c.path.endsWith("/preview"))).toHaveLength(0);
  await animationsSettled(page);
  await targetsAndOverflow(page, '[data-testid="automation-move-template-lines"]');
  // What was read went stale: the refusal brings the lines to read again, and nothing moved.
  digest = "d2";
  await page.getByTestId("automation-move-template-confirm").click();
  await expect(dialog).toContainText("This changed since you read it");
  await page.getByTestId("automation-move-template-confirm").click();
  await expect(dialog).toHaveCount(0);
  // It sends the template now: the block is listed, and there is nothing left to move.
  await expect(page.getByTestId("automation-block").first()).toContainText("Prompt template");
  await expect(box).toHaveCount(0);
  expect(calls.filter((c) => !c.path.endsWith("/preview")).map((c) => c.body)).toEqual([
    { consent: true, bound_digest: "d1" },
    { consent: true, bound_digest: "d2" },
  ]);
});
