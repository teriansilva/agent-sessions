/** HQ learns from corrections (#2729), in a real browser, desktop and phone, dark and light.
 *
 *  What a DOM emulator cannot prove: that the one line HQ shows for what it kept (N1–N7 on #2494:
 *  never a card) keeps its quote, Open in Memory and Undo at the 44 px floor and AA contrast and
 *  wraps on a phone; that Undo asks nothing and forgets the note this line saved, at the revision
 *  it read; and that the Memory page's Standing rules
 *  list (in the order a session reads them, one left out, Edit / Forget / Add rule) fits a phone
 *  without clipping or sideways scroll. The API is mocked; what the page SENT is asserted.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { MEMORY_PATH } from "../src/lib/routes";
import { minTarget, noSidewaysScroll, PID, shell } from "./askOperationShell";
import { openAsk, pickConversation } from "./askSidebar";
import { CONFIG, commonMocks } from "./mission-directions";
import { animationsSettled } from "./nightjarShell";
import { mockRoster } from "./roster";
import { TOUCH_FLOOR } from "./touchTarget";

const TURN = "0b3a1c5e-2f0d-4e5a-9c1b-7d6e5f4a3b21";
const QUOTE = "Be practical, not legalistic. Just tell me what to pay.";

function learnCard(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action_id: PID,
    kind: "operation",
    op: "learn.rule",
    risk: "reversible",
    label: "Save as standing rule",
    verb: "Save rule",
    title: "Be practical",
    text: "Saves your words as a standing rule. HQ follows it and sends it with every message to an API session it starts or messages.",
    needs: [],
    state: "done",
    summary: "Standing rule saved.",
    reason: "",
    can_confirm: false,
    can_dismiss: false,
    decided_by: "hq",
    quote: QUOTE,
    memory: { scope: "_hq", slug: "be-practical", rule: true, turn: TURN },
    ...over,
  };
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
    const face = (el: Element) => {
      // A NIGHTJAR plate paints its face from `--nj-face`, not its background colour.
      const v = getComputedStyle(el).getPropertyValue("--nj-face").trim();
      return v ? rgba(v) : rgba(getComputedStyle(el).backgroundColor);
    };
    let at: Element | null = node;
    let bg = [0, 0, 0, 0];
    while (at) {
      bg = face(at);
      if (bg[3] === 255) break;
      at = at.parentElement;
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

/** Nothing inside `root` is cut off or scrolls sideways; it ends inside the viewport. */
async function fits(root: Locator) {
  const over = await root.evaluate((r) =>
    [r, ...Array.from(r.querySelectorAll("*"))]
      .filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== "visible")
      .map((el) => `${el.tagName}.${el.className}`),
  );
  expect(over).toEqual([]);
  const box = (await root.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(root.page().viewportSize()!.width + 1);
}

async function targets(root: Locator) {
  for (const el of await root.locator("button, a, input, textarea").all()) {
    if (!(await el.isVisible())) continue;
    const box = (await el.boundingBox())!;
    expect(box.height, `${await el.textContent()} height`).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
}

/** The HQ sidebar's conversation, showing the learn line (never a card). */
async function openLine(page: Page): Promise<Locator> {
  await page.goto("/dashboard");
  const panel = await openAsk(page);
  await pickConversation(panel);
  const line = panel.getByTestId("ask-learn-line");
  await expect(line).toBeVisible();
  await expect(panel.getByTestId("ask-operation")).toHaveCount(0);
  return line;
}

for (const scheme of ["dark", "light"] as const) {
  test(`what HQ kept is one line, and Undo forgets that note at once, in ${scheme}`, async ({
    page,
  }, info) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), scheme);
    await shell(page, learnCard());
    const deleted: unknown[] = [];
    await page.route("**/api/memory/_hq/notes/be-practical", (r) => {
      if (r.request().method() === "DELETE") {
        deleted.push(r.request().postDataJSON());
        return r.fulfill({ status: 204, body: "" });
      }
      return r.fulfill({
        json: {
          slug: "be-practical",
          revision: 2,
          source: { kind: "learned", source: `ask_${"a".repeat(32)}/${TURN}`, quote: QUOTE },
        },
      });
    });
    const card = await openLine(page);
    await expect(card).toContainText("Kept as a standing rule");
    const quote = card.getByTestId("ask-learn-quote");
    await expect(quote).toContainText(QUOTE);
    expect(await contrast(quote)).toBeGreaterThanOrEqual(4.5);
    await minTarget(card.getByTestId("ask-learn-open"));
    await minTarget(card.getByTestId("ask-learn-undo"));
    await expect(card.getByTestId("ask-learn-open")).toHaveAttribute(
      "href",
      `${MEMORY_PATH}?project=_hq&note=be-practical`,
    );
    await fits(card);
    await noSidewaysScroll(page);

    await animationsSettled(page);
    await page.screenshot({ path: info.outputPath(`learn-line-${info.project.name}-${scheme}.png`) });
    await card.getByTestId("ask-learn-undo").click();
    const done = card.getByTestId("ask-learn-undone");
    await expect(done).toContainText("Undone");
    expect(await contrast(done)).toBeGreaterThanOrEqual(4.5);
    expect(deleted).toEqual([{ revision: 2 }]);
    await fits(card);
  });
}

const NOW = Math.floor(Date.now() / 1000);
const rule = (slug: string, name: string, body: string, kind: string) => ({
  slug, name, description: "", type: "rule", body, size: body.length, created: NOW - 3600,
  updated: NOW - 3600, revision: 1, links: [], session: { key: "", engine: "", kind: "", resolved: false },
  source: { kind, source: `ask_${"b".repeat(32)}/${TURN}`, quote: body },
});

async function memoryPage(page: Page) {
  await commonMocks(page);
  await mockRoster(page);
  const notes = [
    rule("be-practical", "Be practical", "Be practical, not legalistic.", "learned"),
    rule("tenants", "Tenants", "Nothing goes to tenants without my OK.", "explicit"),
    rule("long-one", "Bookkeeping", "Book every receipt in the ledger of the year it was paid, with the account the bank statement names, and attach the original document. ".repeat(3).trim(), "operator"),
  ];
  const sent: Record<string, unknown>[] = [];
  const view = () => ({
    project: { id: "_hq", name: "HQ", color: "" }, specialist: null, notebooks: [], enabled: true,
    notes, pending: [], refused: [], quarantine: [], withheld: { notes: 0, reason: "" },
    limits: { note_bytes: 4096, notes: 1000, inbox_files: 20 }, instructions: "",
    capture: { enabled: false, revision: 0, generation: 0 },
    rules: {
      max: 20, chars: 600, withheld: 0, unreadable: false,
      sent: notes.filter((n) => n.slug !== "long-one").map((n) => n.slug), left_out: ["long-one"],
    },
  });
  await page.route("**/api/memory**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/memory") return route.fulfill({ json: { projects: [
      { id: "_hq", name: "HQ", color: "", enabled: true, notes: notes.length, pending: 0, quarantined: 0, last_write: NOW },
    ] } });
    if (path === "/api/memory/_hq") return route.fulfill({ json: view() });
    if (path === "/api/memory/_hq/ingest") return route.fulfill({ json: { view: view() } });
    if (path === "/api/memory/_hq/notes" && req.method() === "POST") {
      expect(req.headers()["x-csrf-token"]).toBe(CONFIG.csrf);
      const body = req.postDataJSON();
      sent.push(body);
      notes.push(rule("pay", body.title, body.body, "operator"));
      return route.fulfill({ status: 201, json: { state: "saved", scope: "_hq", slug: "pay", revision: 1 } });
    }
    if (path === "/api/memory-search/status") return route.fulfill({ json: { state: "keyword-only", notes: 1, purge_pending: false } });
    return route.fulfill({ status: 404, json: { detail: "not mocked" } });
  });
  return sent;
}

for (const scheme of ["dark", "light"] as const) {
  test(`the Memory page lists the standing rules and adds one, in ${scheme}`, async ({ page }, info) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), scheme);
    const sent = await memoryPage(page);
    await page.goto(`${MEMORY_PATH}?project=_hq`);
    const section = page.getByTestId("memory-rules");
    await expect(section).toBeVisible();
    await expect(section.getByTestId("memory-rules-count")).toHaveText("3 of 20");
    const rows = section.getByTestId("memory-rule");
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText("Be practical, not legalistic.");
    await expect(rows.nth(0)).toContainText("Learned from your correction");
    await expect(rows.nth(2)).toHaveAttribute("data-sent", "false");
    await expect(rows.nth(2)).toContainText("Not sent · over the size limit");
    await expect(section.getByTestId("memory-rules-not-sent")).toContainText("Rules not sent: 1");
    for (const t of [rows.nth(0).locator("span").nth(2), rows.nth(1).locator("span").nth(1), section.getByTestId("memory-rules-not-sent").locator("span")])
      expect(await contrast(t), `${await t.textContent()}`).toBeGreaterThanOrEqual(4.5);
    await animationsSettled(page);
    await targets(section);
    await fits(section);
    await noSidewaysScroll(page);
    await page.screenshot({ path: info.outputPath(`memory-rules-${info.project.name}-${scheme}.png`), fullPage: true });

    await section.getByTestId("memory-rules-add").click();
    await section.getByLabel("Name").fill("Agents never pay");
    await section.getByLabel("Rule, in your words").fill("Agents never pay anything. They prepare; I pay.");
    await targets(section);
    await fits(section);
    await section.getByRole("button", { name: "Save rule" }).click();
    await expect(rows).toHaveCount(4);
    expect(sent).toEqual([{ title: "Agents never pay", body: "Agents never pay anything. They prepare; I pay.", type: "rule" }]);
  });
}
