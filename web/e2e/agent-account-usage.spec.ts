import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { agentPath } from "../src/routes/settingsTabs";
import { TOUCH_FLOOR } from "./touchTarget";

// Every quota of every account (#2331), in a real browser: an agent's Usage section shows every
// window of the account its NEW sessions start on, with that account's name and email; the
// Accounts section shows each account's email and windows, and the CLI's own login's on its card
// (#2499: it is no pick option, but still the login legacy sessions run on); and
// picking another account switches the Usage section with no probe. The network is mocked; the
// mock answers `/api/agents/usage` from the pick the page saved, as the server does.

const FIXTURE = JSON.parse(
  readFileSync(resolve(process.cwd(), "src/test/roster.fixture.json"), "utf8"),
) as { engines: { id: string; label: string; capabilities: unknown }[] };
const CLAUDE = FIXTURE.engines.find((e) => e.id === "claude")!;
const NOW = Math.floor(Date.now() / 1000);
const DETAIL = {
  id: CLAUDE.id,
  label: CLAUDE.label,
  publisher: "battlelab",
  version: "1",
  contract: 1,
  source: "in-tree",
  kind: "agent",
  runtime: "pty",
  binary: { name: CLAUDE.id, env_var: "AGENT_SESSIONS_CLAUDE_BIN", search_paths: [] },
  provenance: { state: "adopted", via: "search_paths", path: "/usr/local/bin/claude", note: null },
  store: { root: "~/.claude", resolved: "/home/operator/.claude", layout: "claude-projects", read_only: true },
  launch: { resume: "flag", new: "pin-flag", admission: null },
  transcript: { kind: "claude-jsonl", strict: false },
  usage: { source: "plan", kind: "claude-cli-probe" },
  capabilities: CLAUDE.capabilities,
  models: [],
  maintenance: [],
};

function row(id: string, label: string, email: string | null, pcts: [number, number, number], plan: string) {
  const [session, week, fable] = pcts;
  return {
    engine: CLAUDE.id,
    account: { id, label, email },
    source: "plan",
    windows: [
      { label: "session", used_pct: session, resets_at: NOW + 3 * 3600 },
      { label: "week (all models)", used_pct: week, resets_at: NOW + 2 * 86400 },
      { label: "week (Fable)", used_pct: fable, resets_at: NOW + 2 * 86400 },
    ],
    plan,
    at: NOW - 240,
    checked_at: NOW - 240,
    stale: false,
    error: null,
    limit_tokens: 0,
    manual_used: 0,
    used_pct: Math.max(session, week, fable),
    forecast: null,
  };
}

const ROWS = {
  default: row("default", "Default login", "op@work.example", [3, 100, 58], "max_5x"),
  "a-11111111": row("a-11111111", "Personal", "op@personal.example", [12, 91, 42], "max_20x"),
};

async function mock(page: Page) {
  const state = {
    engine: CLAUDE.id,
    new_sessions: null as string | null, // #2499: a store that said "default" reads as no pick
    max_accounts: 5,
    legacy: null,
    adopting: null,
    adopt: { available: true, reason: null },
    accounts: [{ id: "a-11111111", label: "Personal", created_at: 1, problems: [] as string[] }],
  };
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        new_session_engines: [CLAUDE.id],
        terminal_backend: "ws",
        auth_mode: "none",
        agent_defaults: { default_engine: CLAUDE.id, bypass: true },
      },
    }),
  );
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/engines", (r) => r.fulfill({ json: { engines: FIXTURE.engines, problems: [] } }));
  await page.route(/\/api\/engines\/[^/]+$/, (r) => r.fulfill({ json: DETAIL }));
  await page.route(/\/api\/folders(\?.*)?$/, (r) => r.fulfill({ json: { folders: [] } }));
  await page.route(/\/api\/projects($|\?)/, (r) => r.fulfill({ json: { projects: [] } }));
  await page.route(/\/api\/pulse$/, (r) => r.fulfill({ json: { cards: [], generated_at: 1, window_days: 3 } }));
  await page.route("**/api/pulse/notifications", (r) =>
    r.fulfill({ json: { notifications: [], unread: 0, uncertain: 0, settled: [] } }),
  );
  await page.route("**/api/missions**", (r) =>
    r.fulfill({ json: { missions: [], total: 0, next_offset: null, facets: { projects: [], states: [] } } }),
  );
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({ json: { sessions: [], next_offset: null, total: 0, facets: { projects: [], engines: [] } } }),
  );
  const probes: string[] = [];
  await page.route("**/api/agents/usage**", (r) => {
    if (r.request().method() !== "GET") probes.push(r.request().url());
    // As the server does (#2499): the pick, else the default login while it is not adopted.
    const active = (state.new_sessions ?? "default") as keyof typeof ROWS;
    const ids = ["default", ...state.accounts.map((a) => a.id)] as (keyof typeof ROWS)[];
    return r.fulfill({
      json: {
        budgets: { threshold_pct: 90, notify: true, engines: {} },
        agents: [ROWS[active]],
        accounts: { [CLAUDE.id]: ids.map((id) => ({ ...ROWS[id], active: id === active })) },
      },
    });
  });
  await page.route(/\/api\/agent-accounts(\/.*)?$/, (r) => {
    const req = r.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/agent-accounts") return r.fulfill({ json: { agents: [state] } });
    if (path.endsWith("/new-sessions")) {
      state.new_sessions = (req.postDataJSON() as { account: string }).account;
      return r.fulfill({ json: state });
    }
    if (req.method() === "DELETE") {
      // As the server does (#2499): forgetting the picked account clears the pick.
      const id = path.split("/").pop();
      state.accounts = state.accounts.filter((a) => a.id !== id);
      if (state.new_sessions === id) state.new_sessions = null;
      return r.fulfill({ json: state });
    }
    return r.fulfill({ json: state });
  });
  return probes;
}

const usageSection = (page: Page) =>
  page.locator("section", { has: page.getByRole("heading", { name: "Usage", exact: true }) });
const accountsSection = (page: Page) =>
  page.locator("section", { has: page.getByRole("heading", { name: "Accounts", exact: true }) });

test("Usage lists every window of the account new sessions start on, and follows the pick", async ({ page }) => {
  const probes = await mock(page);
  await page.goto(agentPath(CLAUDE.id));
  const usage = usageSection(page);
  const head = usage.getByTestId("usage-account");
  await expect(head).toContainText("Default login");
  await expect(head).toContainText("op@work.example");
  await expect(head).toContainText("max_5x plan");
  await expect(head).toContainText("New sessions start here");
  const windows = usage.locator("[data-window]");
  await expect(windows).toHaveCount(3);
  await expect(usage.locator('[data-window="week (all models)"]')).toContainText("100%");
  await expect(usage.locator('[data-window="week (all models)"]')).toHaveAttribute("data-first", "true");
  await expect(usage.locator('[data-window="week (Fable)"]')).toContainText("58%");

  // Accounts: the CLI's own login's email and windows on its card, never as a pick option;
  // every account's, compactly.
  const accounts = accountsSection(page);
  const current = accounts.getByTestId("own-login");
  await expect(current).toContainText("op@work.example · max_5x");
  await expect(current.locator("[data-window]")).toHaveCount(3);
  await expect(accounts.getByRole("radio", { name: /Default login/ })).toHaveCount(0);
  await expect(accounts.getByTestId("no-pick")).toBeVisible();
  const personal = accounts.getByTestId("account-a-11111111");
  await expect(personal.getByTestId("account-email")).toContainText("op@personal.example");
  await expect(personal.locator('[data-window="week (all models)"]')).toContainText("91%");

  // Pick Personal: the Usage section is now Personal's, without anyone asking a vendor.
  await accounts.getByRole("radio", { name: /Personal/ }).check();
  await expect(head).toContainText("Personal");
  await expect(head).toContainText("op@personal.example");
  await expect(usage.locator('[data-window="week (all models)"]')).toContainText("91%");
  await expect(usage.locator('[data-window="session"]')).toContainText("12%");
  expect(probes).toEqual([]);

  const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(sideways).toBeLessThanOrEqual(1);
});

test("removing the account new sessions start on clears the pick; Usage shows the unadopted login (Hermes on #2340)", async ({ page }) => {
  const probes = await mock(page);
  await page.goto(agentPath(CLAUDE.id));
  const usage = usageSection(page);
  const head = usage.getByTestId("usage-account");
  const accounts = accountsSection(page);
  await accounts.getByRole("radio", { name: /Personal/ }).check();
  await expect(head).toContainText("op@personal.example");
  await expect(usage.locator('[data-window="week (all models)"]')).toContainText("91%");

  const row = accounts.getByTestId("account-a-11111111");
  await row.getByRole("button", { name: "Remove" }).click();
  await row.getByRole("button", { name: "Forget account" }).click();
  await expect(accounts.getByTestId("account-a-11111111")).toHaveCount(0);
  // The server cleared the pick (#2499); usage is the login legacy sessions still run on, and the
  // header and the meters follow at once. With no account left the pool's empty state shows.
  await expect(head).toHaveText("op@work.example · max_5x plan");
  await expect(usage.locator('[data-window="week (all models)"]')).toContainText("100%");
  await expect(accounts.getByRole("radio")).toHaveCount(0);
  await expect(accounts.getByTestId("accounts-empty")).toContainText("refused until there is one");
  expect(probes).toEqual([]);
});

test("at 320px every window still fits: label, bar and figure, nothing pushed sideways", async ({ page }) => {
  await mock(page);
  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto(agentPath(CLAUDE.id));
  const usage = usageSection(page);
  await expect(usage.locator("[data-window]")).toHaveCount(3);
  const bad = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    return [...document.querySelectorAll("[data-window], [data-testid=usage-account]")]
      .map((n) => n.getBoundingClientRect().right)
      .filter((r) => r > vw + 1);
  });
  expect(bad).toEqual([]);
  const meter = usage.locator('[data-window="session"] [role=meter]');
  expect((await meter.boundingBox())!.width).toBeGreaterThan(100);
});

// Refresh in the Usage section (red on origin/main: there was no button, though "Not asked yet"
// already pointed at one). One press asks the server's sweep; the answer re-reads the Usage
// section AND the Accounts rows, which come from the same snapshot. A 409 (a sweep is already
// running) waits for that sweep and shows what it stored, never an error.
for (const busy of [false, true]) {
  test(`Refresh asks every account and both sections follow${busy ? " (a sweep was already running: 409)" : ""}`, async ({ page }) => {
    await mock(page);
    let after = false;
    let posts = 0;
    let reads = 0;
    const answer = (refreshing: boolean) => {
      const def = after ? row("default", "Default login", "op@work.example", [4, 100, 60], "max_5x") : ROWS.default;
      const personal = after ? row("a-11111111", "Personal", "op@personal.example", [20, 95, 44], "max_20x") : ROWS["a-11111111"];
      return {
        budgets: { threshold_pct: 90, notify: true, engines: {} },
        agents: [def],
        accounts: { [CLAUDE.id]: [{ ...def, active: true }, { ...personal, active: false }] },
        refreshing,
      };
    };
    await page.route("**/api/agents/usage**", async (r) => {
      if (r.request().method() === "POST") {
        posts++;
        if (busy) {
          // The running sweep stores its figures while the page waits.
          setTimeout(() => (after = true), 300);
          return r.fulfill({ status: 409, json: { detail: "a usage refresh is already running" } });
        }
        await new Promise((res) => setTimeout(res, 400)); // long enough to see "Refreshing…"
        after = true;
        return r.fulfill({ json: answer(false) });
      }
      reads++;
      return r.fulfill({ json: answer(busy && !after) });
    });
    await page.goto(agentPath(CLAUDE.id));
    const usage = usageSection(page);
    const personal = accountsSection(page).getByTestId("account-a-11111111");
    await expect(usage.locator('[data-window="session"]')).toContainText("3%");
    await expect(personal.locator('[data-window="week (all models)"]')).toContainText("91%");
    const button = usage.getByRole("button", { name: "Refresh", exact: true });
    const box = (await button.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    const readsBefore = reads;
    await button.click();
    await expect(usage.getByRole("button", { name: "Refreshing…" })).toBeDisabled();
    await expect(usage.locator('[data-window="session"]')).toContainText("4%");
    await expect(usage.locator('[data-window="week (Fable)"]')).toContainText("60%");
    await expect(personal.locator('[data-window="week (all models)"]')).toContainText("95%");
    await expect(usage.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
    await expect(usage.getByRole("alert")).toHaveCount(0);
    expect(posts).toBe(1);
    if (busy) expect(reads).toBeGreaterThan(readsBefore);
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(sideways).toBeLessThanOrEqual(1);
  });
}

// Hermes on #2579: a read that fails while Refresh waits for a running sweep (a phone changing
// networks) is shown like any refresh error, and Refresh is usable again: never stuck on
// "Refreshing…" until a reload. The retry then succeeds.
test("a failed read while waiting for a running sweep says so and leaves Refresh usable", async ({ page }) => {
  await mock(page);
  let failNextRead = false;
  let posts = 0;
  await page.route("**/api/agents/usage**", (r) => {
    if (r.request().method() === "POST") posts++;
    // The second Refresh's sweep stores new figures.
    const def = posts > 1 ? row("default", "Default login", "op@work.example", [9, 100, 60], "max_5x") : ROWS.default;
    const snap = { budgets: { threshold_pct: 90, notify: true, engines: {} }, agents: [def], accounts: { [CLAUDE.id]: [{ ...def, active: true }] } };
    if (r.request().method() === "POST") {
      if (posts === 1) {
        failNextRead = true;
        return r.fulfill({ status: 409, json: { detail: "a usage refresh is already running" } });
      }
      return r.fulfill({ json: snap });
    }
    if (failNextRead) {
      failNextRead = false;
      return r.fulfill({ status: 503, json: { detail: "the usage read failed" } });
    }
    return r.fulfill({ json: { ...snap, refreshing: false } });
  });
  await page.goto(agentPath(CLAUDE.id));
  const usage = usageSection(page);
  await expect(usage.locator('[data-window="session"]')).toContainText("3%");
  await usage.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(usage.getByRole("alert")).toContainText("503");
  await expect(usage.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
  await usage.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(usage.locator('[data-window="session"]')).toContainText("9%");
  await expect(usage.getByRole("alert")).toHaveCount(0);
  expect(posts).toBe(2);
});
