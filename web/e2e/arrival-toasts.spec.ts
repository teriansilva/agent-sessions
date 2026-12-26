import { expect, test, type Page } from "@playwright/test";
import { mockRoster } from "./roster";
import { TOUCH_FLOOR } from "./touchTarget";
import { paneHead } from "./headActions";

// #2668 P4: a bell row that arrives while BattleLab is open shows as a short toast, then goes into
// the bell. A decision row carries the session card's own choices. A real browser, because the
// claims are about placement under the top bar, focus, timing and the slide into the bell.

const ID = "e7c0d52a-4d13-4e9b-a4f6-5c4110378070";
const KEY = `codex-api:${ID}`;
const TURN = "e7c0d52a-4d13-4e9b-a4f6-5c4110378071";
type Json = Record<string, unknown>;
const NOW = Math.floor(Date.now() / 1000);

const decisionRow = (id: string): Json => ({
  id, ts: NOW, read: false, title: "Shop API bots", project: "shop", reason: "Waiting for your approval",
  session_id: KEY, engine: "codex-api", action_id: "", needs_you: true, escalation: false, category: "needs_you", priority: "act",
});
const infoRow = (id: string): Json => ({
  id, ts: NOW, read: false, title: "Nightly report is ready", project: "shop", reason: "Finished",
  session_id: "", engine: "", action_id: "",
});

async function setup(page: Page, theme: string, rows: Json[], path = "/") {
  await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
  await page.route("**/api/**", (r) => r.fulfill({ status: 404, json: {} }));
  await page.route("**/api/config", (r) => r.fulfill({ json: { csrf: "x", auth_mode: "none", username: "op", theme, default_project: "/home/u/shop", new_session_engines: ["codex-api"], unavailable_clients: [], overview_expanded: [], projects_hidden: [], terminal_backend: "ws" } }));
  await page.route("**/api/sessions**", (r) => r.fulfill({ json: { sessions: [], total: 0, next_offset: null, facets: { projects: [], engines: [] } } }));
  await page.route(/\/api\/projects(\?.*)?$/, (r) => r.fulfill({ json: { projects: [] } }));
  await mockRoster(page);
  const bell = { rows, reads: 0 };
  await page.route(/\/api\/pulse\/notifications(\?.*)?$/, (r) => {
    bell.reads++;
    return r.fulfill({ json: { notifications: bell.rows, unread: bell.rows.filter((n) => !n.read).length, settled: [], uncertain: 0 } });
  });
  const snapshot = {
    session_key: KEY, revision: 2, event_cursor: 2, cwd: "/home/u/shop", state: "awaiting_approval", active_turn: TURN,
    read_only: null, omitted_turns: 0, native: { worker: "w1" }, turns: [],
    pending_requests: [{
      request_id: "r7", turn_id: TURN, kind: "command", complete: true, choices: ["approve", "always", "reject", "cancel"],
      payload_digest: "d7", payload: { command: "git push origin main", cwd: "/home/u/shop" },
      always: [{ id: "g1", scope: "session", label: "for this session" }], risk: { level: "risky", reasons: ["pushes to a remote"] },
    }] as Json[],
  };
  const decisions: Json[] = [];
  await page.route("**/api/structured/sessions/**", async (r) => {
    if (r.request().url().endsWith("/decisions")) {
      const body = r.request().postDataJSON() as Json;
      decisions.push(body);
      snapshot.pending_requests = [];
      return r.fulfill({ json: { decision: body.decision, handoff: "sent" } });
    }
    return r.fulfill({ json: snapshot });
  });
  await page.goto(path);
  await expect.poll(() => bell.reads).toBeGreaterThan(0);
  return { bell, decisions };
}

/** What the bell's next read brings: the store reads again when an action resolves. */
async function nextRead(page: Page, bell: { rows: Json[]; reads: number }, rows: Json[]) {
  bell.rows = rows;
  const before = bell.reads;
  await page.evaluate(() => window.dispatchEvent(new Event("agent-sessions:action-resolved")));
  await expect.poll(() => bell.reads).toBeGreaterThan(before);
}

const stack = (page: Page) => page.getByTestId("toast-stack");

for (const theme of ["dark", "light"]) {
  test(`#2668: a decision arrives as a toast and Approve once from it is the session's decision (${theme})`, async ({ page }, testInfo) => {
    const { bell, decisions } = await setup(page, theme, []);
    await expect(stack(page)).toHaveCount(0);
    const focused = await page.evaluate(() => document.activeElement?.tagName);
    await nextRead(page, bell, [decisionRow("d1")]);

    const toast = page.getByTestId("toast");
    await expect(toast).toBeVisible();
    await expect(toast).toContainText("Shop API bots");
    await expect(toast.getByTestId("toast-action")).toContainText("git push origin main");
    await expect(toast.getByTestId("toast-risk")).toContainText("pushes to a remote");
    // The card's one-shot choices only: no standing grant, no stop.
    await expect(toast.getByText(/always/i)).toHaveCount(0);
    // Under the top bar, inside the viewport, and it took no focus.
    const bar = (await page.locator(".hud-topbar").boundingBox())!;
    const box = (await toast.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(bar.y + bar.height - 1);
    await expect(toast).toBeInViewport();
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe(focused);
    for (const control of [page.getByTestId("toast-dismiss"), page.getByTestId("toast-choice-approve"), page.getByTestId("toast-open")]) {
      const b = (await control.boundingBox())!;
      expect(b.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    }
    await testInfo.attach(`toast-${theme}`, { body: await page.screenshot(), contentType: "image/png" });

    await page.getByTestId("toast-choice-approve").click();
    await expect(page.getByTestId("toast-outcome")).toHaveText("Done");
    expect(decisions).toEqual([expect.objectContaining({ request_id: "r7", turn_id: TURN, decision: "approve" })]);
    expect(decisions[0]).not.toHaveProperty("grant");
    // The sync retracts the row: the toast goes with it.
    await nextRead(page, bell, []);
    await expect(stack(page)).toHaveCount(0);
  });
}

test("#2668: a toast leaves the session's own header row free, so its actions still take the click", async ({ page }) => {
  // Red before: the stack sat right under the top bar, over the pane head's ⋯ / Share chips, and a
  // click there landed on the toast's ✕ for as long as the toast showed.
  const { bell } = await setup(page, "dark", [], `/s/codex-api/${ID}`);
  const head = paneHead(page).first();
  const buttons = head.locator('[data-head-action], [data-head-more], [data-testid="head-actions-menu"]');
  await expect(buttons.first()).toBeVisible();
  await nextRead(page, bell, [decisionRow("d1")]);
  const toast = page.getByTestId("toast");
  await expect(toast).toBeVisible();
  const row = (await head.boundingBox())!;
  const box = (await toast.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(row.y + row.height - 1);
  for (const button of await buttons.all()) {
    if ((await button.isVisible()) && (await button.isEnabled())) await button.click({ trial: true, timeout: 2000 });
  }
});

test("#2668: an update toast goes into the bell on its own, the bell still counts it, and a reload replays nothing", async ({ page }) => {
  const { bell } = await setup(page, "dark", []);
  await nextRead(page, bell, [infoRow("i1")]);
  await expect(page.getByTestId("toast")).toContainText("Nightly report is ready");
  await expect(stack(page)).toHaveCount(0, { timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Notifications, 1 unread" })).toBeVisible();

  await page.reload();
  await expect.poll(() => bell.reads).toBeGreaterThan(2);
  await page.waitForTimeout(500);
  await expect(stack(page)).toHaveCount(0);
});

test("#2668: ✕ works from the keyboard, and opening the bell retires every toast", async ({ page }) => {
  const { bell } = await setup(page, "light", []);
  await nextRead(page, bell, [infoRow("i1")]);
  await expect(page.getByTestId("toast")).toBeVisible();
  await page.getByTestId("toast-dismiss").focus();
  await page.keyboard.press("Enter");
  await expect(stack(page)).toHaveCount(0);
  await nextRead(page, bell, [infoRow("i1"), infoRow("i2")]);
  await expect(page.getByTestId("toast")).toContainText("Nightly report is ready");
  await page.getByRole("button", { name: /^Notifications/ }).click();
  await expect(stack(page)).toHaveCount(0);
});

test("#2668: on open, what is unseen is ONE summary toast", async ({ page }) => {
  await setup(page, "dark", [decisionRow("d1"), decisionRow("d2"), infoRow("i1")]);
  await expect(page.getByTestId("toast-summary")).toContainText("While you were away: 3 new");
  await expect(page.getByTestId("toast-summary")).toContainText("Act now 2");
  await expect(page.getByTestId("toast")).toHaveCount(1);
});

// ── #2764: centred on frosted glass, joined to the bell, longer ──────────────────────────────

const bellButton = (page: Page) => page.locator("[data-bell-button]");
const problemRow = (id: string): Json => ({ ...infoRow(id), title: "Automation failed: Nightly sync", category: "automation", priority: "problem", reason: "refused: the scope did not match" });

for (const theme of ["dark", "light"]) {
  test(`#2764: the stack is centred, joined to the lit bell, and reads AA over any page (${theme})`, async ({ page }, testInfo) => {
    const { bell } = await setup(page, theme, [], `/s/codex-api/${ID}`);
    await nextRead(page, bell, [problemRow("p1"), infoRow("i1"), decisionRow("d1"), infoRow("i2")]);
    await expect(page.getByTestId("toast").first()).toBeVisible();
    const more = page.getByTestId("toast-more");
    await expect(more).toContainText("more in the bell");
    await expect(bellButton(page)).toHaveAttribute("data-lit", "true");
    for (const width of testInfo.project.name === "mobile" ? [320, 360, 390] : [1280, 900]) {
      await page.setViewportSize({ width, height: 800 });
      await expect
        .poll(() =>
          page.evaluate(() => {
            const s = document.querySelector('[data-testid="toast-stack"]')!.getBoundingClientRect();
            const b = document.querySelector("[data-bell-button]")!.getBoundingClientRect();
            const d = document.querySelector('[data-testid="toast-lead"] path')?.getAttribute("d") ?? "";
            const n = (d.match(/-?[\d.]+/g) ?? []).map(Number);
            const x = b.left + b.width / 2;
            // From the bell's foot; into the stack's right edge (elbow) or its top edge (straight).
            const starts = Math.abs(n[0] - x) <= 1 && Math.abs(n[1] - b.bottom - 3) <= 1;
            const ends = n.length === 4 ? Math.abs(n[3] - s.right) <= 1 && n[2] > s.top : Math.abs(n[2] - s.top) <= 1 && x < s.right;
            return { centred: Math.abs(s.left + s.width / 2 - innerWidth / 2) <= 1, margin: s.left >= 12, starts, ends, scrolls: document.documentElement.scrollWidth > innerWidth };
          }),
        )
        .toEqual({ centred: true, margin: true, starts: true, ends: true, scrolls: false });
    }
    for (const b of [page.getByTestId("toast-open-bell"), more.getByTestId("toast-dismiss")]) {
      const box = (await b.boundingBox())!;
      expect(Math.min(box.height, box.width)).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    }
    // Its ✕ sits beside the words, at the card's right edge, at every width.
    const [words, x, card] = await Promise.all([more.locator("p").first(), more.getByTestId("toast-dismiss"), more].map(async (l) => (await l.boundingBox())!));
    expect(x.y).toBeLessThan(words.y + words.height);
    expect(card.x + card.width - (x.x + x.width)).toBeLessThanOrEqual(8);
    // Every text over the plate, on the worst page beneath it: the page's own text colour.
    const { worst, blur, size } = await page.evaluate(() => {
      const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })!;
      const paint = (...colours: string[]) => {
        ctx.clearRect(0, 0, 1, 1);
        for (const c of colours) {
          ctx.fillStyle = c;
          ctx.fillRect(0, 0, 1, 1);
        }
        return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
      };
      const lum = (c: number[]) =>
        c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
      const cards = [...document.querySelectorAll<HTMLElement>('[data-testid="toast"], [data-testid="toast-more"]')];
      const text = getComputedStyle(document.body).color;
      let low = { ratio: 99, what: "" };
      for (const card of cards) {
        const plate = getComputedStyle(card).backgroundColor;
        for (const under of [text, getComputedStyle(document.body).backgroundColor])
          for (const el of card.querySelectorAll<HTMLElement>("p, span, a, b, button")) {
            if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim())) continue;
            const own = getComputedStyle(el);
            const ground = paint(under, plate, ...(el.matches("button, a, pre") ? [own.backgroundColor] : []));
            const [a, b] = [lum(paint(own.color)), lum(ground)];
            const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
            if (ratio < low.ratio) low = { ratio, what: `${el.className} "${el.textContent!.trim().slice(0, 30)}"` };
          }
      }
      const head = document.querySelector('[data-testid="toast-more"] p')!;
      return { worst: low, blur: cards.map((c) => getComputedStyle(c).backdropFilter), size: parseFloat(getComputedStyle(head).fontSize) };
    });
    expect(worst.ratio, worst.what).toBeGreaterThanOrEqual(4.5);
    expect(blur.every((b) => b.includes("blur"))).toBe(true);
    expect(size).toBeGreaterThanOrEqual(14);
    await testInfo.attach(`toast-stack-${theme}`, { body: await page.screenshot(), contentType: "image/png" });
  });
}

test("#2764: a toast stays 15 s, a decision 60 s; hovering, focus and a hidden page hold the time", async ({ page }) => {
  await page.clock.install();
  const { bell } = await setup(page, "dark", []);
  await nextRead(page, bell, [infoRow("i1")]);
  const toast = page.getByTestId("toast");
  await expect(toast).toBeVisible();
  await page.clock.runFor(8_500); // the old limit
  await expect(toast).toBeVisible();
  // Focus holds it for as long as it lasts…
  await page.getByTestId("toast-dismiss").focus();
  await page.clock.runFor(30_000);
  await expect(toast).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  // …and so does a page nobody can see.
  const visible = (state: string) =>
    page.evaluate((s) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => s });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
  await visible("hidden");
  await page.clock.runFor(30_000);
  await expect(toast).toBeVisible();
  await expect(page.getByTestId("toast-time")).toHaveCSS("animation-play-state", "paused");
  await visible("visible");
  await page.clock.runFor(7_500);
  await expect(stack(page)).toHaveCount(0);

  await nextRead(page, bell, [infoRow("i1"), decisionRow("d1")]);
  await expect(toast).toBeVisible();
  await page.clock.runFor(55_000);
  await expect(toast).toBeVisible();
  await page.clock.runFor(6_000);
  await expect(stack(page)).toHaveCount(0);
});

test("#2764: what is between and beside the cards still takes the click; Open bell opens it", async ({ page }) => {
  const { bell } = await setup(page, "dark", []);
  await nextRead(page, bell, [infoRow("i1"), infoRow("i2"), infoRow("i3"), infoRow("i4")]);
  await expect(page.getByTestId("toast-more")).toBeVisible();
  const reaches = await page.evaluate(() => {
    const stack = document.querySelector('[data-testid="toast-stack"]')!;
    const a = document.querySelector('[data-testid="toast"]')!.getBoundingClientRect();
    const b = (stack.children[1] as HTMLElement).getBoundingClientRect();
    const hit = (x: number, y: number) => stack.contains(document.elementFromPoint(x, y)) || !!document.elementFromPoint(x, y)?.closest('[data-testid="toast-lead"]');
    return { between: hit(a.left + a.width / 2, (a.bottom + b.top) / 2), beside: hit(a.left - 4, a.top + 10), card: hit(a.left + a.width / 2, a.top + 10) };
  });
  expect(reaches).toEqual({ between: false, beside: false, card: true });
  await page.getByTestId("toast-open-bell").click();
  await expect(bellButton(page)).toHaveAttribute("aria-expanded", "true");
  await expect(stack(page)).toHaveCount(0);
  await expect(page.getByTestId("bell-filter-all")).toBeVisible();
});

test("#2764: with less transparency asked for, the cards are opaque", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "the preference is emulated over CDP");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "reduce" }] });
  const { bell } = await setup(page, "dark", []);
  await nextRead(page, bell, [infoRow("i1")]);
  await expect(page.getByTestId("toast")).toHaveCSS("backdrop-filter", "none");
  expect(await page.getByTestId("toast").evaluate((el) => getComputedStyle(el).backgroundColor)).not.toMatch(/\/|rgba/);
});
