import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, type Locator, type Page, type Route, test } from "@playwright/test";
import { agentPath } from "../src/routes/settingsTabs";
import { TOUCH_FLOOR } from "./touchTarget";

// Settings → Agents → OpenCode 2 → Providers (#2591) in a real browser: the section appears only
// for an agent whose detail names a providers kind, an API key and a device sign-in reach their
// routes, a key is never shown again, removal asks first, the default model saves, and nothing
// pushes a phone sideways or shrinks a target under 44px. The network is mocked; no vendor CLI.

const FIXTURE = JSON.parse(
  readFileSync(resolve(process.cwd(), "src/test/roster.fixture.json"), "utf8"),
) as { engines: { id: string; label: string; capabilities: unknown }[] };
const OC = FIXTURE.engines.find((e) => e.id === "opencode2")!;
const KEY = "sk-or-v1-secret-never-shown-again";

function detail(providers: boolean) {
  return {
    id: OC.id,
    label: OC.label,
    publisher: "battlelab",
    version: "2.4.5",
    contract: 1,
    source: "catalog",
    kind: "agent",
    runtime: "pty",
    binary: { name: "opencode", env_var: null, search_paths: [] },
    provenance: { state: "installed", via: "catalog", path: "/fixture/bin/opencode2", note: null },
    store: { root: "~/.local/share/agent-sessions/plugins/opencode2/store", resolved: "/tmp/store", layout: "opencode2", read_only: false },
    launch: { resume: "flag", new: "adopt", admission: null },
    transcript: { kind: "opencode2-api", strict: false },
    usage: { source: "none", kind: "none" },
    capabilities: OC.capabilities,
    models: [],
    model_select: { supported: false, on_resume: false, configured_elsewhere: true, offered: [] },
    maintenance: [],
    providers: providers ? { kind: "opencode2-serve" } : null,
  };
}

interface Cred {
  id: string;
  label: string | null;
  active: boolean;
  method: "key" | "oauth" | null;
}

function overview() {
  return {
    providers: [] as { id: string; name: string; credentials: Cred[] }[],
    integrations: [
      { id: "anthropic", name: "Anthropic" },
      { id: "github-copilot", name: "GitHub Copilot" },
      { id: "openrouter", name: "OpenRouter" },
    ],
    models: [
      { id: "opencode/big-pickle", name: "Big Pickle", provider: "opencode", free: true },
      { id: "openrouter/meta/muse-ember-1.1:free", name: "Muse Ember", provider: "openrouter", free: true },
      { id: "openrouter/anthropic/claude-sonnet-4", name: "Claude Sonnet 4", provider: "openrouter", free: false },
    ],
    default_model: null as string | null,
    default_model_editable: true,
    custom: [] as Record<string, unknown>[],
    custom_editable: true,
  };
}

const INTEGRATIONS: Record<string, unknown> = {
  openrouter: { id: "openrouter", name: "OpenRouter", methods: [{ type: "key", label: null, fields: [] }] },
  "github-copilot": {
    id: "github-copilot",
    name: "GitHub Copilot",
    methods: [
      {
        type: "oauth",
        id: "device",
        label: "Sign in with GitHub",
        fields: [
          {
            key: "deploymentType",
            title: "Where is your Copilot?",
            required: true,
            placeholder: null,
            options: [
              { value: "github.com", label: "GitHub.com", description: null },
              { value: "enterprise", label: "GitHub Enterprise", description: "your own domain" },
            ],
            when: [],
          },
          {
            key: "enterpriseUrl",
            title: "Enterprise URL",
            required: true,
            placeholder: "company.ghe.com",
            options: [],
            when: [{ key: "deploymentType", value: "enterprise" }],
          },
        ],
      },
    ],
  },
};

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  csrf: string | null;
}

async function mock(page: Page, providers = true) {
  const state = overview();
  const calls: Call[] = [];
  let polls = 0;
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        new_session_engines: [OC.id],
        terminal_backend: "ws",
        auth_mode: "none",
        agent_defaults: { default_engine: OC.id, bypass: true },
      },
    }),
  );
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/engines", (r) => r.fulfill({ json: { engines: FIXTURE.engines, problems: [] } }));
  await page.route(/\/api\/engines\/[^/]+$/, (r) => r.fulfill({ json: detail(providers) }));
  await page.route("**/api/agents/usage", (r) =>
    r.fulfill({ json: { budgets: { threshold_pct: 90, notify: true, engines: {} }, agents: [], accounts: {} } }),
  );
  await page.route(/\/api\/agent-accounts(\/.*)?$/, (r) => r.fulfill({ json: { agents: [] } }));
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
  await page.route(/\/api\/agent-providers\//, (r: Route) => {
    const req = r.request();
    const path = new URL(req.url()).pathname;
    const body = req.postData() ? (req.postDataJSON() as Record<string, unknown>) : null;
    calls.push({ method: req.method(), path, body, csrf: req.headers()["x-csrf-token"] ?? null });
    const base = `/api/agent-providers/${OC.id}`;
    if (path === base) return r.fulfill({ json: state });
    const integ = path.match(/\/integrations\/([^/]+)$/);
    if (integ) return r.fulfill({ json: INTEGRATIONS[integ[1]] });
    if (path.endsWith("/integrations/openrouter/key")) {
      state.providers.push({
        id: "openrouter",
        name: "OpenRouter",
        credentials: [{ id: "cred_or1", label: (body?.label as string) ?? null, active: true, method: "key" }],
      });
      return r.fulfill({ json: state });
    }
    if (path.endsWith("/integrations/github-copilot/signin"))
      return r.fulfill({
        json: {
          attempt: "att_1",
          url: "https://github.com/login/device",
          instructions: "Enter code: ABCD-1234",
          mode: "auto",
          expires_at: Math.floor(Date.now() / 1000) + 600,
        },
      });
    if (path.endsWith("/signin/status")) {
      polls += 1;
      if (polls < 2) return r.fulfill({ json: { status: "pending" } });
      state.providers.push({
        id: "github-copilot",
        name: "GitHub Copilot",
        credentials: [{ id: "cred_gh1", label: null, active: true, method: "oauth" }],
      });
      return r.fulfill({ json: { status: "complete" } });
    }
    if (path.endsWith("/signin/cancel")) return r.fulfill({ json: { closed: true } });
    if (req.method() === "DELETE") {
      const id = path.split("/").pop();
      for (const p of state.providers) p.credentials = p.credentials.filter((c) => c.id !== id);
      state.providers = state.providers.filter((p) => p.credentials.length > 0);
      return r.fulfill({ json: state });
    }
    if (req.method() === "PUT" && path.endsWith("/default-model")) {
      state.default_model = body?.model as string;
      return r.fulfill({ json: state });
    }
    return r.fulfill({ status: 404, json: { detail: "not mocked" } });
  });
  return { calls, state };
}

const section = (page: Page) => page.getByTestId("agent-providers");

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
    expect(box.height, `${(await t.textContent()) || (await t.getAttribute("placeholder"))} height`).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
}

const targets = (s: Locator) => s.locator("button, a, input:not([type=radio]), select");

test("an agent whose detail names no providers kind has no Providers section", async ({ page }) => {
  const m = await mock(page, false);
  await page.goto(agentPath(OC.id));
  await expect(page.getByRole("heading", { name: "Usage", exact: true })).toBeVisible();
  await expect(section(page)).toHaveCount(0);
  expect(m.calls).toHaveLength(0);
});

test("connect an API key: the key goes to its route once and is never shown again; remove asks first", async ({ page }) => {
  const m = await mock(page);
  await page.goto(agentPath(OC.id));
  const s = section(page);
  await expect(s.getByTestId("providers-empty")).toBeVisible();
  await s.getByRole("button", { name: "Connect a provider" }).click();
  await s.getByLabel("Search providers").fill("open");
  await expect(s.getByRole("button", { name: /Anthropic/ })).toHaveCount(0);
  await s.getByRole("button", { name: /OpenRouter/ }).click();
  await expect(s.getByText("Connect OpenRouter")).toBeVisible();
  const connect = s.getByRole("button", { name: "Connect", exact: true });
  await expect(connect).toBeDisabled();
  await s.getByLabel("API key").fill(KEY);
  await expect(s.getByLabel("API key")).toHaveAttribute("type", "password");
  await s.getByLabel("Label (optional)").fill("work");
  await connect.click();

  await expect(s.getByTestId("provider-openrouter")).toContainText("work");
  await expect(s.getByTestId("provider-openrouter")).toContainText("Active · API key");
  const sent = m.calls.filter((c) => c.path.endsWith("/integrations/openrouter/key"));
  expect(sent).toHaveLength(1);
  expect(sent[0].body).toEqual({ key: KEY, label: "work" });
  // Every providers call is a CSRF-guarded write, reads included (each starts a host process).
  for (const c of m.calls) {
    expect(c.method, c.path).not.toBe("GET");
    expect(c.csrf, c.path).toBe("x");
  }
  expect(await page.content()).not.toContain(KEY);
  expect(await page.evaluate(() => JSON.stringify(localStorage) + JSON.stringify(sessionStorage))).not.toContain(KEY);

  await s.getByRole("button", { name: "Remove OpenRouter key work" }).click();
  const confirm = s.getByTestId("provider-remove");
  await expect(confirm).toContainText("Remove the OpenRouter key “work”?");
  await confirm.getByRole("button", { name: "Keep it" }).click();
  expect(m.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
  await s.getByRole("button", { name: "Remove OpenRouter key work" }).click();
  await s.getByRole("button", { name: "Remove key" }).click();
  await expect(s.getByTestId("providers-empty")).toBeVisible();
  expect(m.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([
    `/api/agent-providers/${OC.id}/credentials/cred_or1`,
  ]);
});

test("a device sign-in shows the vendor's code, finishes on its own, and reloads the providers", async ({ page }) => {
  const m = await mock(page);
  await page.goto(agentPath(OC.id));
  const s = section(page);
  await s.getByRole("button", { name: "Connect a provider" }).click();
  await s.getByRole("button", { name: /GitHub Copilot/ }).click();
  const start = s.getByRole("button", { name: "Start sign-in" });
  await expect(start).toBeDisabled(); // a required choice is unanswered
  await s.getByLabel("GitHub Enterprise").check();
  await expect(s.getByLabel("Enterprise URL")).toBeVisible();
  await expect(start).toBeDisabled();
  await s.getByLabel("GitHub.com").check();
  await expect(s.getByLabel("Enterprise URL")).toHaveCount(0); // its `when` no longer holds
  await start.click();

  await expect(s.getByTestId("provider-signin-instructions")).toHaveText("Enter code: ABCD-1234");
  const open = s.getByRole("link", { name: "Open sign-in page" });
  await expect(open).toHaveAttribute("href", "https://github.com/login/device");
  await expect(open).toHaveAttribute("target", "_blank");
  await expect(open).toHaveAttribute("rel", /noopener/);
  await expect(s.getByTestId("provider-github-copilot")).toContainText("Active · signed in", { timeout: 15_000 });
  const begun = m.calls.filter((c) => c.path.endsWith("/integrations/github-copilot/signin"));
  // Only the answers whose field is shown go to the server.
  expect(begun.map((c) => c.body)).toEqual([{ method: "device", answers: { deploymentType: "github.com" } }]);
  expect(m.calls.filter((c) => c.path.endsWith("/signin/status")).length).toBeGreaterThanOrEqual(2);
  expect(m.calls.filter((c) => c.path.endsWith("/signin/cancel"))).toHaveLength(0);
});

test("leaving a pending sign-in cancels it on the server", async ({ page }) => {
  const m = await mock(page);
  await page.goto(agentPath(OC.id));
  const s = section(page);
  await s.getByRole("button", { name: "Connect a provider" }).click();
  await s.getByRole("button", { name: /GitHub Copilot/ }).click();
  await s.getByLabel("GitHub.com").check();
  await s.getByRole("button", { name: "Start sign-in" }).click();
  await expect(s.getByTestId("provider-signin-instructions")).toBeVisible();
  await s.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => m.calls.filter((c) => c.path.endsWith("/signin/cancel")).length).toBe(1);
  expect(m.calls.find((c) => c.path.endsWith("/signin/cancel"))!.body).toEqual({ attempt: "att_1" });
});

test("the default model saves through its route; a model id with slashes round-trips", async ({ page }) => {
  const m = await mock(page);
  await page.goto(agentPath(OC.id));
  const box = section(page).getByTestId("provider-default-model");
  const save = box.getByRole("button", { name: "Save default model" });
  await expect(save).toBeDisabled();
  await box.getByLabel("Search models").fill("muse");
  await expect(box.getByTestId("provider-model-select").locator("option:not([disabled])")).toHaveCount(1);
  await box.getByTestId("provider-model-select").selectOption("openrouter/meta/muse-ember-1.1:free");
  await save.click();
  await expect(save).toBeDisabled();
  expect(m.calls.filter((c) => c.method === "PUT").map((c) => c.body)).toEqual([
    { model: "openrouter/meta/muse-ember-1.1:free" },
  ]);
  await expect(box.getByTestId("provider-model-select")).toHaveValue("openrouter/meta/muse-ember-1.1:free");
});

test("no overflow and 44px targets at 320–1440, both themes, with the connect panel open", async ({ page }) => {
  // Four page loads × three panels, each target measured: ~10 s idle, past 30 s on a loaded runner.
  test.setTimeout(120_000);
  const m = await mock(page);
  m.state.providers.push({
    id: "anthropic",
    name: "Anthropic",
    credentials: [
      { id: "cred_a1", label: "personal-subscription-for-the-weekend-team", active: true, method: "oauth" },
      { id: "cred_a2", label: "work", active: false, method: "key" },
    ],
  });
  for (const [scheme, widths] of [["dark", [320, 390, 1440]], ["light", [390]]] as const) {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), scheme);
    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(agentPath(OC.id));
      const s = section(page);
      await expect(s.getByTestId("provider-anthropic")).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
      await assertNoHorizontalOverflow(s, `${scheme} ${width} list`);
      await assertTargets(targets(s));
      await s.getByRole("button", { name: "Connect a provider" }).click();
      await expect(s.getByTestId("provider-connect")).toBeVisible();
      await assertNoHorizontalOverflow(s, `${scheme} ${width} picker`);
      await assertTargets(targets(s.getByTestId("provider-connect")));
      await s.getByRole("button", { name: /OpenRouter/ }).click();
      await expect(s.getByLabel("API key")).toBeVisible();
      await assertNoHorizontalOverflow(s, `${scheme} ${width} key form`);
      await assertTargets(targets(s.getByTestId("provider-connect")));
    }
  }
});

/** The focused element draws a visible ring (outline or box-shadow), not the browser default off. */
async function focusVisible(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return false;
    const st = getComputedStyle(el);
    return (st.outlineStyle !== "none" && parseFloat(st.outlineWidth) > 0) || st.boxShadow !== "none";
  });
}

test("keyboard only: connect a key without the pointer, every stop showing focus", async ({ page }) => {
  const m = await mock(page);
  await page.goto(agentPath(OC.id));
  const s = section(page);
  await expect(s.getByTestId("providers-empty")).toBeVisible();
  await s.getByRole("button", { name: "Connect a provider" }).focus();
  expect(await focusVisible(page)).toBe(true);
  await page.keyboard.press("Enter");
  await expect(s.getByLabel("Search providers")).toBeFocused(); // the picker takes focus itself
  await page.keyboard.type("openrouter");
  await page.keyboard.press("Tab");
  await expect(s.getByRole("button", { name: /OpenRouter/ })).toBeFocused();
  expect(await focusVisible(page)).toBe(true);
  await page.keyboard.press("Enter");
  await s.getByLabel("Label (optional)").focus();
  await page.keyboard.press("Tab");
  await expect(s.getByLabel("API key")).toBeFocused();
  await page.keyboard.type(KEY);
  await page.keyboard.press("Enter"); // submits the form
  await expect(s.getByTestId("provider-openrouter")).toBeVisible();
  expect(m.calls.filter((c) => c.path.endsWith("/integrations/openrouter/key"))).toHaveLength(1);
});

test("a link to #providers (a failed turn's sign-in) lands on the section", async ({ page }) => {
  await mock(page);
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto(`${agentPath(OC.id)}#providers`);
  await expect(section(page).getByTestId("providers-empty")).toBeVisible();
  await expect(section(page).getByRole("heading", { name: "Providers" })).toBeInViewport();
});
