import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { agentPath } from "../src/routes/settingsTabs";
import { TOUCH_FLOOR } from "./touchTarget";

// Settings → Agents → agent → Accounts (#1820 P1b) in a real browser: the section appears only for
// an agent the server lists, the new-session pick and the account actions reach their routes, the
// sign-in terminal attaches to the account's own socket, and nothing pushes a phone sideways or
// shrinks a target under 44px. The network is mocked; no backend and no vendor CLI.

const FIXTURE = JSON.parse(
  readFileSync(resolve(process.cwd(), "src/test/roster.fixture.json"), "utf8"),
) as { engines: { id: string; label: string; capabilities: unknown }[] };
const CLAUDE = FIXTURE.engines.find((e) => e.id === "claude")!;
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

/** A label with no break opportunity: it must wrap inside its row, never widen the page. */
const LONG = "Max-subscription-for-the-weekend-team";

interface Pool {
  engine: string;
  new_sessions: string | null;
  max_accounts: number;
  accounts: { id: string; label: string; created_at: number; problems: string[]; token?: boolean; adopted?: boolean }[];
  token_signin?: boolean;
  legacy?: string | null;
  adopting?: { label: string } | null;
  adopt?: { available: boolean; reason: string | null };
}

function pool(): Pool {
  return {
    engine: CLAUDE.id,
    new_sessions: null, // #2499: there is no "default" pick; a store that said it reads as none
    legacy: null,
    adopting: null,
    adopt: { available: true, reason: null },
    max_accounts: 5,
    accounts: [
      { id: "a-11111111", label: "Max 2", created_at: 1, problems: [] },
      { id: "a-22222222", label: LONG, created_at: 2, problems: ["sessions: a separate copy exists in this account's home"] },
    ],
  };
}

interface Calls {
  method: string;
  path: string;
  body: unknown;
}

const NOW = Math.floor(Date.now() / 1000);

/** A usage row as `/api/agents/usage` answers it per account (#2331): who is signed in, and meters. */
function usageRow(id: string, email: string, plan: string) {
  return {
    engine: CLAUDE.id,
    account: { id, label: id, email },
    source: "plan",
    windows: [
      { label: "session", used_pct: 7, resets_at: NOW + 3 * 3600 },
      { label: "week (all models)", used_pct: 64, resets_at: NOW + 2 * 86400 },
    ],
    plan,
    at: NOW - 240,
    checked_at: NOW - 240,
    stale: false,
    error: null,
    limit_tokens: 0,
    manual_used: 0,
    used_pct: 64,
    forecast: null,
  };
}

/** The login the CLI already has, as the usage sweep reports it while no account holds it. */
const OWN = "op@work.example";

async function mock(
  page: Page,
  listed: boolean,
  over: Partial<Pool> = {},
  emails: Record<string, string> = {},
  status: { signed_in: boolean } = { signed_in: false },
) {
  const state = { ...pool(), ...over };
  const calls: Calls[] = [];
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
  // The app shell's own reads, as `settings-agents.spec.ts` mocks them.
  await page.route("**/api/agents/usage", (r) =>
    r.fulfill({
      json: {
        budgets: { threshold_pct: 90, notify: true, engines: {} },
        agents: [],
        accounts: { [CLAUDE.id]: Object.entries(emails).map(([id, email]) => usageRow(id, email, "max_20x")) },
      },
    }),
  );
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
  await page.route(/\/api\/agent-accounts(\/.*)?$/, (r) => {
    const req = r.request();
    const path = new URL(req.url()).pathname;
    const body = req.postData() ? req.postDataJSON() : null;
    if (req.method() !== "GET") calls.push({ method: req.method(), path, body });
    if (path === "/api/agent-accounts") return r.fulfill({ json: { agents: listed ? [state] : [] } });
    if (path.endsWith("/new-sessions")) {
      state.new_sessions = (body as { account: string }).account;
      return r.fulfill({ json: state });
    }
    if (path.endsWith("/status")) return r.fulfill({ json: status });
    if (path.endsWith("/signin/cancel")) return r.fulfill({ json: { closed: true } });
    if (path.endsWith("/signin/callback")) return r.fulfill({ json: { delivered: true, status: 200 } });
    if (path.endsWith("/adopt")) {
      // As the server does (#2499): the login becomes an account, bound and picked if none was.
      const label = (body as { label: string }).label;
      const adopted = { id: "a-44444444", label, created_at: 4, problems: [], adopted: true };
      state.accounts.push(adopted);
      state.legacy = adopted.id;
      state.adopting = null;
      state.adopt = { available: false, reason: "the default login was adopted" };
      state.new_sessions = state.new_sessions ?? adopted.id;
      return r.fulfill({ json: { ...state, adopted, signed_in: true } });
    }
    if (req.method() === "POST" && path === `/api/agent-accounts/${CLAUDE.id}`) {
      const added = { id: "a-33333333", label: (body as { label: string }).label, created_at: 3, problems: [] };
      state.accounts.push(added);
      return r.fulfill({ json: added });
    }
    if (req.method() === "DELETE") {
      const id = path.split("/").pop();
      state.accounts = state.accounts.filter((a) => a.id !== id);
      return r.fulfill({ json: state });
    }
    return r.fulfill({ json: state });
  });
  return calls;
}

const section = (page: Page) => page.locator("section", { has: page.getByRole("heading", { name: "Accounts", exact: true }) });

async function assertNoHorizontalOverflow(root: Locator, label: string) {
  const worst = await root.evaluate((el) => {
    const vw = document.documentElement.clientWidth;
    let bad: { tag: string; text: string; right: number } | null = null;
    for (const n of [el, ...el.querySelectorAll("*")]) {
      const r = n.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.right > vw + 1 && (!bad || r.right > bad.right)) bad = { tag: n.tagName, text: (n.textContent ?? "").slice(0, 40), right: r.right };
    }
    return { vw, bad, doc: document.documentElement.scrollWidth - window.innerWidth };
  });
  expect(worst.bad, `${label}: ${JSON.stringify(worst.bad)} past ${worst.vw}px`).toBeNull();
  expect(worst.doc, `${label}: document scrolls sideways`).toBeLessThanOrEqual(1);
}

async function assertTargets(targets: Locator) {
  const n = await targets.count();
  expect(n).toBeGreaterThan(0);
  for (let i = 0; i < n; i++) {
    const t = targets.nth(i);
    if (!(await t.isVisible())) continue;
    await t.scrollIntoViewIfNeeded();
    const box = (await t.boundingBox())!;
    expect(box.height, `${await t.textContent()} height`).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
}

test("an agent the server does not list has no Accounts section", async ({ page }) => {
  await mock(page, false);
  await page.goto(agentPath(CLAUDE.id));
  await expect(page.getByRole("heading", { name: "Usage", exact: true })).toBeVisible();
  await expect(section(page)).toHaveCount(0);
});

test("the pool: accounts only, nothing picked says so, a broken account cannot be picked, no overflow and 44px targets at 320–1440, both themes", async ({ page }) => {
  await mock(page, true);
  // Every width in dark; light at the phone width (layout does not depend on the theme).
  for (const [scheme, widths] of [["dark", [320, 390, 1440]], ["light", [390]]] as const) {
    // The theme is the app's own choice (`tr-theme`), not the device's; init scripts run in
    // order, so the latest one decides.
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), scheme);
    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(agentPath(CLAUDE.id));
      const s = section(page);
      // #2499: no "Default login" choice; with nothing picked, new sessions are refused, and the
      // login the CLI already has is a card that can be added as an account.
      await expect(s.getByRole("radio", { name: /Default login/ })).toHaveCount(0);
      await expect(s.getByTestId("account-default")).toHaveCount(0);
      await expect(s.getByTestId("no-pick")).toContainText("refused until you choose an account");
      await expect(s.getByTestId("own-login")).toBeVisible();
      await expect(s.getByRole("radio", { name: "Max 2" })).toBeEnabled();
      await expect(s.getByRole("radio", { name: "Max 2" })).not.toBeChecked();
      await expect(s.getByRole("radio", { name: LONG })).toBeDisabled();
      await expect(s.getByTestId("account-a-22222222").getByText("Cannot be used")).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
      await assertNoHorizontalOverflow(s, `${scheme} ${width}px`);
      await assertTargets(s.getByRole("button"));
    }
  }
});

test("choosing the new-session account saves it; check asks the CLI; remove asks first", async ({ page }) => {
  const calls = await mock(page, true);
  await page.goto(agentPath(CLAUDE.id));
  const s = section(page);
  await s.getByRole("radio", { name: "Max 2" }).check();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/new-sessions"))?.body).toEqual({ account: "a-11111111" });
  await expect(s.getByRole("radio", { name: "Max 2" })).toBeChecked();

  const row = s.getByTestId("account-a-11111111");
  await row.getByRole("button", { name: "Check" }).click();
  await expect(row.getByText("Needs sign-in")).toBeVisible();

  await row.getByRole("button", { name: "Remove" }).click();
  // The warning is the server's contract (Hermes on #2074): a re-added name is a new account.
  await expect(row.getByText(/will no longer open, and this cannot be undone here/)).toBeVisible();
  await expect(row.getByText(/does not bring them back/)).toBeVisible();
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  await row.getByRole("button", { name: "Forget account" }).click();
  await expect(s.getByTestId("account-a-11111111")).toHaveCount(0);
  expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([`/api/agent-accounts/${CLAUDE.id}/a-11111111`]);
});

test("adding an account opens the vendor's sign-in on that account's socket; closing it cancels", async ({ page }) => {
  const calls = await mock(page, true);
  const sockets: string[] = [];
  await page.routeWebSocket(/\/ws\/agent-accounts\//, (ws) => {
    sockets.push(new URL(ws.url()).pathname);
    ws.send(Buffer.from("Visit https://claude.ai/oauth/authorize?code=demo to sign in\r\nPaste code here if prompted > "));
  });
  await page.goto(agentPath(CLAUDE.id));
  const s = section(page);
  await s.getByLabel("New account name").fill("Max 3");
  await s.getByRole("button", { name: "Add account" }).click();
  expect(calls.find((c) => c.method === "POST" && c.path === `/api/agent-accounts/${CLAUDE.id}`)?.body).toEqual({ label: "Max 3" });
  const row = s.getByTestId("account-a-33333333");
  const output = row.getByRole("log", { name: "Sign-in output" });
  await expect.poll(() => sockets).toEqual([`/ws/agent-accounts/${CLAUDE.id}/a-33333333/signin`]);
  await expect(row.getByRole("link", { name: /Sign in at claude\.ai/ })).toBeVisible();
  await expect(row.getByRole("button", { name: "Copy link" })).toBeVisible();
  // The vendor's raw output is one tap away, not in the way.
  await expect(output).toHaveCount(0);
  await row.getByRole("button", { name: "Details" }).click();
  await expect(output).toContainText("Paste code here if prompted");
  // #2106: a loopback address pasted here is delivered to THIS account's sign-in.
  const callback = "http://127.0.0.1:35067/callback?code=c&state=s";
  await row.getByLabel("Code from the sign-in page").fill(callback);
  await row.getByRole("button", { name: "Send to sign-in" }).click();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/signin/callback"))).toEqual(
    { method: "POST", path: `/api/agent-accounts/${CLAUDE.id}/a-33333333/signin/callback`, body: { url: callback } });
  await row.getByRole("button", { name: "Close sign-in" }).click();
  await expect(output).toHaveCount(0);
  await expect.poll(() => calls.some((c) => c.path === `/api/agent-accounts/${CLAUDE.id}/a-33333333/signin/cancel`)).toBe(true);
  await assertNoHorizontalOverflow(s, "after sign-in");
});

// The login the CLI already has becomes an account through BattleLab's own sign-in, which mints a
// credential of its own (#2515): nothing moves, nothing has to stop, and nothing is adopted. Red on
// origin/main: the card offered only "Adopt current login", whose confirm asked to stop every CLI.
test("adding the CLI's own login as an account opens the sign-in for it; nothing is adopted or asked to stop", async ({ page }) => {
  const calls = await mock(page, true, {}, { default: OWN });
  const sockets: string[] = [];
  await page.routeWebSocket(/\/ws\/agent-accounts\//, (ws) => {
    sockets.push(new URL(ws.url()).pathname);
    ws.send(Buffer.from("Visit https://claude.ai/oauth/authorize?code=demo to sign in\r\nPaste code here if prompted > "));
  });
  await page.goto(agentPath(CLAUDE.id));
  const s = section(page);
  const card = s.getByTestId("own-login");
  await expect(card).toContainText(`${CLAUDE.label}'s own login`);
  await expect(card).toContainText(`${OWN} · max_20x`);
  await expect(card).toContainText("new sessions can't start on it");
  await expect(card.locator("[data-window]")).toHaveCount(2);
  await expect(s).not.toContainText(/not an account yet|Stop every|adopt again/);
  await expect(s.getByRole("button", { name: /Adopt/ })).toHaveCount(0);
  // The account is named after the login, and the name can be changed before it is added.
  const name = card.getByLabel("Account name");
  await expect(name).toHaveValue(OWN);
  await assertNoHorizontalOverflow(s, "own login");
  await assertTargets(card.getByRole("button"));
  await name.fill("Work");
  await card.getByRole("button", { name: "Add as account" }).click();
  await expect.poll(() => calls.find((c) => c.method === "POST" && c.path === `/api/agent-accounts/${CLAUDE.id}`)?.body).toEqual({ label: "Work" });
  const row = s.getByTestId("account-a-33333333");
  await expect.poll(() => sockets).toEqual([`/ws/agent-accounts/${CLAUDE.id}/a-33333333/signin`]);
  await expect(row.getByRole("link", { name: /Sign in at claude\.ai/ })).toBeVisible();
  await expect(row).toContainText(`Sign in as ${OWN}`);
  // Until that sign-in reports who it is, the card offers no second add.
  await expect(card.getByTestId("own-login-pending")).toContainText("Added as “Work”");
  await expect(card.getByRole("button", { name: "Add as account" })).toHaveCount(0);
  expect(calls.some((c) => c.path.endsWith("/adopt"))).toBe(false);
  await assertNoHorizontalOverflow(s, "own login added");
});

// Hermes on #2581: "pending" is the attempt settling, not a mark that outlives it. Closing the
// sign-in retires it; a sign-in that ends on ANOTHER identity offers the add again.
test("a pending add retires when its sign-in is closed, or ends on another identity", async ({ page }) => {
  const emails: Record<string, string> = { default: OWN };
  const status = { signed_in: false };
  await mock(page, true, {}, emails, status);
  let server: { close: (o?: { code?: number; reason?: string }) => Promise<void> } | null = null;
  await page.routeWebSocket(/\/ws\/agent-accounts\//, (ws) => {
    server = ws;
    ws.send(Buffer.from("Visit https://claude.ai/oauth/authorize?code=demo to sign in\r\nPaste code here if prompted > "));
  });
  await page.goto(agentPath(CLAUDE.id));
  const s = section(page);
  const card = s.getByTestId("own-login");
  const add = card.getByRole("button", { name: "Add as account" });
  await add.click();
  const row = s.getByTestId("account-a-33333333");
  await expect(row.getByRole("link", { name: /Sign in at claude\.ai/ })).toBeVisible();
  await expect(card.getByTestId("own-login-pending")).toContainText("finish its sign-in above");
  await expect(add).toHaveCount(0);
  // Cancelled: closing the sign-in, with no login, offers the add again.
  await row.getByRole("button", { name: "Close sign-in" }).click();
  await expect(card.getByTestId("own-login-pending")).toHaveCount(0);
  await expect(add).toBeVisible();
  // Again from the row: suppressed while it runs; it ends signed in as someone else.
  await row.getByRole("button", { name: "Sign in" }).click();
  await expect(row.getByRole("link", { name: /Sign in at claude\.ai/ })).toBeVisible();
  await expect(add).toHaveCount(0);
  status.signed_in = true;
  emails["a-33333333"] = "someone@else.example";
  await server!.close({ code: 1000 });
  await expect(row.getByTestId("account-email")).toContainText("someone@else.example");
  await expect(card.getByTestId("own-login-pending")).toHaveCount(0);
  await expect(card.getByTestId("own-login-twin")).toHaveCount(0);
  await expect(add).toBeVisible();
});

test("once an account reports the same identity, the own-login card offers no second one", async ({ page }) => {
  await mock(page, true, {}, { default: OWN, "a-11111111": OWN });
  await page.goto(agentPath(CLAUDE.id));
  const card = section(page).getByTestId("own-login");
  await expect(card.getByTestId("own-login-twin")).toContainText("Also an account here as “Max 2”");
  await expect(card.getByRole("button", { name: "Add as account" })).toHaveCount(0);
});

test("an empty pool says new sessions are refused, and Add as account is its one primary action", async ({ page }) => {
  const calls = await mock(page, true, { accounts: [] }, { default: OWN });
  await page.goto(agentPath(CLAUDE.id));
  const s = section(page);
  const empty = s.getByTestId("accounts-empty");
  await expect(empty).toContainText("refused until there is one");
  await expect(empty).toContainText("own login below as an account");
  await expect(s.getByRole("button", { name: "Add as account" })).toHaveCount(1); // one, not two
  await expect(empty.getByRole("button")).toHaveCount(0);
  await assertNoHorizontalOverflow(s, "empty pool");
  await s.getByTestId("own-login").getByRole("button", { name: "Add as account" }).click();
  await expect.poll(() => calls.find((c) => c.method === "POST")?.body).toEqual({ label: OWN });
});

test("an empty pool with no login to add points at Add account", async ({ page }) => {
  await mock(page, true, { accounts: [], adopt: { available: false, reason: "the default login is not signed in" } });
  await page.goto(agentPath(CLAUDE.id));
  const s = section(page);
  const empty = s.getByTestId("accounts-empty");
  await expect(empty).toContainText("Add an account and sign in.");
  await expect(s.getByTestId("own-login")).toHaveCount(0);
  await assertTargets(empty.getByRole("button"));
  await empty.getByRole("button", { name: "Add account" }).click();
  await expect(s.getByLabel("New account name")).toBeFocused();
});

test("an unfinished adoption offers Finish, which re-runs it under its own name", async ({ page }) => {
  const calls = await mock(page, true, { adopting: { label: "Main" }, new_sessions: "a-11111111" });
  await page.goto(agentPath(CLAUDE.id));
  const s = section(page);
  const card = s.getByTestId("adopt-unfinished");
  await expect(card).toContainText("Adopting “Main” did not finish");
  await expect(s.getByTestId("own-login")).toHaveCount(0);
  await card.getByRole("button", { name: "Finish adopting" }).click();
  await expect.poll(() => calls.find((c) => c.path.endsWith("/adopt"))?.body).toEqual({ label: "Main" });
  await expect(s.getByTestId("adopt-unfinished")).toHaveCount(0);
});

// The pasted code needs no second Enter. Claude's `setup-token` is an Ink prompt: a code and its
// `\r` arriving in one read are taken as one paste and the Enter is swallowed. The fake below reads
// like that (one frame = one read): a frame of several characters is a paste, only a frame that is
// a lone `\r` submits. Red on origin/main: "Send to sign-in" sent `code\r` in ONE frame, the
// sign-in never finished, and the operator had to open Details and press the Enter key.
test("Send to sign-in alone submits the pasted code: the code and the Enter are separate writes", async ({ page }) => {
  const calls = await mock(page, true);
  const frames: string[] = [];
  let submitted: string | null = null;
  await page.routeWebSocket(/\/ws\/agent-accounts\//, (ws) => {
    ws.send(Buffer.from("Visit https://claude.ai/oauth/authorize?code=demo to sign in\r\nPaste code here if prompted > "));
    let typed = "";
    ws.onMessage((msg) => {
      if (typeof msg === "string") return; // a resize
      const frame = new TextDecoder().decode(msg as ArrayBuffer);
      frames.push(frame);
      if (frame === "\r") {
        if (!typed) return;
        submitted = typed;
        ws.send(Buffer.from("\r\n✓ Signed in. BattleLab keeps this login for its sessions\r\n"));
        setTimeout(() => ws.close({ code: 1000 }), 100);
        return;
      }
      typed += frame.replace(/\r/g, ""); // a paste: an Enter inside it is not a keypress
    });
  });
  await page.goto(agentPath(CLAUDE.id));
  const s = section(page);
  await s.getByLabel("New account name").fill("Max 3");
  await s.getByRole("button", { name: "Add account" }).click();
  expect(calls.some((c) => c.method === "POST")).toBe(true);
  const row = s.getByTestId("account-a-33333333");
  await expect(row.getByRole("link", { name: /Sign in at claude\.ai/ })).toBeVisible();
  // The code field is up front (no Details needed), and one press of the button is the whole step.
  await row.getByLabel("Code from the sign-in page").fill("abc123#state456");
  await row.getByRole("button", { name: "Send to sign-in" }).click();
  await expect.poll(() => submitted).toBe("abc123#state456");
  expect(frames).toEqual(["abc123#state456", "\r"]);
  await expect(row.getByText("The sign-in ended.")).toBeVisible();
  await expect(row.getByRole("button", { name: "Enter", exact: true })).toHaveCount(0);
});
