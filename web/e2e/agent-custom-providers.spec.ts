import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, type Page, type Route, test } from "@playwright/test";
import { agentPath } from "../src/routes/settingsTabs";
import { TOUCH_FLOOR } from "./touchTarget";

// Settings → Agents → OpenCode 2 → Providers → Custom provider (#2865) in a real browser. The
// network is mocked; `tests/test_agent_custom_providers.py` holds the server to the same shapes.

const OC = (
  JSON.parse(readFileSync(resolve(process.cwd(), "src/test/roster.fixture.json"), "utf8")) as {
    engines: { id: string; label: string; capabilities: unknown }[];
  }
).engines.find((e) => e.id === "opencode2")!;
const KEY = "sk-custom-never-shown-again";
const URL_A = "https://llm.example.com/v1";
const BASE = `/api/agent-providers/${OC.id}`;

const ACME = {
  id: "acme-gateway",
  name: "Acme Gateway",
  host: "llm.example.com",
  editable: true,
  base_url: URL_A,
  key: "saved",
  models: [{ id: "qwen3-coder", context: 131072, output: 8192 }],
};

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

async function mock(page: Page, custom: Record<string, unknown>[] = [], editable = true) {
  const state = {
    providers: [],
    integrations: [{ id: "anthropic", name: "Anthropic" }],
    models: [{ id: "opencode/big-pickle", name: "Big Pickle", provider: "opencode", free: true }],
    default_model: null as string | null,
    default_model_editable: editable,
    custom,
    custom_editable: editable,
  };
  const calls: Call[] = [];
  const hooks: { models?: (r: Route, body: Record<string, unknown>) => unknown } = {};
  const json = (glob: string | RegExp, body: unknown) => page.route(glob, (r) => r.fulfill({ json: body }));
  await json("**/api/**", {});
  await json("**/api/config", {
    csrf: "x",
    new_session_engines: [OC.id],
    terminal_backend: "ws",
    auth_mode: "none",
    agent_defaults: { default_engine: OC.id, bypass: true },
  });
  await json("**/api/version", { version: "test" });
  await json("**/api/engines", { engines: [OC], problems: [] });
  await json(/\/api\/engines\/[^/]+$/, {
    id: OC.id,
    label: OC.label,
    publisher: "battlelab",
    version: "2.5.1",
    contract: 1,
    source: "catalog",
    kind: "agent",
    runtime: "pty",
    binary: { name: "opencode", env_var: null, search_paths: [] },
    provenance: { state: "installed", via: "catalog", path: "/fixture/bin/opencode2", note: null },
    store: { root: "/tmp/store", resolved: "/tmp/store", layout: "opencode2", read_only: false },
    launch: { resume: "flag", new: "adopt", admission: null },
    transcript: { kind: "opencode2-api", strict: false },
    usage: { source: "none", kind: "none" },
    capabilities: OC.capabilities,
    models: [],
    model_select: { supported: false, on_resume: false, configured_elsewhere: true, offered: [] },
    maintenance: [],
    providers: { kind: "opencode2-serve" },
  });
  await json("**/api/agents/usage", { budgets: { threshold_pct: 90, notify: true, engines: {} }, agents: [], accounts: {} });
  await json(/\/api\/agent-accounts(\/.*)?$/, { agents: [] });
  await json(/\/api\/folders(\?.*)?$/, { folders: [] });
  await json(/\/api\/projects($|\?)/, { projects: [] });
  await json(/\/api\/pulse$/, { cards: [], generated_at: 1, window_days: 3 });
  await json("**/api/pulse/notifications", { notifications: [], unread: 0, uncertain: 0, settled: [] });
  await json("**/api/missions**", { missions: [], total: 0, next_offset: null, facets: { projects: [], states: [] } });
  await json("**/api/sessions**", { sessions: [], next_offset: null, total: 0, facets: { projects: [], engines: [] } });
  await page.route(/\/api\/agent-providers\//, (r) => {
    const req = r.request();
    const path = new URL(req.url()).pathname;
    const body = (req.postData() ? req.postDataJSON() : {}) as Record<string, unknown>;
    calls.push({ method: req.method(), path, body });
    if (path === BASE) return r.fulfill({ json: state });
    if (path === `${BASE}/custom-models`)
      return hooks.models ? hooks.models(r, body) : r.fulfill({ json: { models: ["qwen3-coder", "org/deepseek-v4"], truncated: false } });
    if (path.startsWith(`${BASE}/custom`)) {
      if (req.method() === "DELETE") state.custom = [];
      else {
        const old = state.custom[0]?.key ?? "none";
        const models = (body.models as Record<string, unknown>[]).map((m) => ({ context: null, output: null, ...m }));
        const key = body.key ? "saved" : body.key_action === "keep" ? old : "none";
        state.custom = [{ ...ACME, name: body.name, base_url: body.base_url, key, models }];
      }
      return r.fulfill({ json: state });
    }
    return r.fulfill({ status: 404, json: { detail: "not mocked" } });
  });
  return { calls, hooks, state };
}

const section = (page: Page) => page.getByTestId("agent-providers");
const form = (page: Page) => page.getByTestId("custom-provider-form");

async function openForm(page: Page) {
  await page.goto(agentPath(OC.id));
  await section(page).getByRole("button", { name: "Connect a provider" }).click();
  await section(page).getByLabel("Search providers").fill("nothing matches this");
  await section(page).getByRole("button", { name: /Custom provider/ }).click();
  await expect(form(page)).toBeVisible();
}

test("add: load the models, pick one, set its limits, save; the key is never shown again", async ({ page }) => {
  const m = await mock(page);
  await openForm(page);
  const f = form(page);
  const save = f.getByRole("button", { name: "Save provider" });
  const load = f.getByRole("button", { name: "Load models from server" });
  await expect(load).toBeDisabled();
  await f.getByLabel("Name", { exact: true }).fill("Acme Gateway");
  await expect(f).toContainText("acme-gateway/…");
  await f.getByLabel("Base URL").fill(URL_A);
  await f.getByLabel("API key (optional)").fill(KEY);
  await expect(f.getByLabel("API key (optional)")).toHaveAttribute("type", "password");
  await expect(save).toBeDisabled();
  await load.click();
  await expect(f).toContainText("The server lists 2 models");
  await f.getByRole("button", { name: /qwen3-coder/ }).click();
  await expect(save).toBeEnabled();
  await f.getByLabel("Context (tokens)").fill("8192");
  await expect(f.getByRole("alert")).toContainText("both limits");
  await f.getByLabel("Longest answer (tokens)").fill("9000");
  await expect(f.getByRole("alert")).toContainText("smaller than the context");
  await expect(save).toBeDisabled();
  await f.getByLabel("Context (tokens)").fill("131072");
  await expect(f.getByRole("alert")).toHaveCount(0);
  await save.click();

  const row = section(page).getByTestId("custom-provider-acme-gateway");
  await expect(form(page)).toHaveCount(0);
  await expect(row).toContainText("API key saved");
  await expect(row).toContainText("1 model");
  expect(m.calls.slice(-2)).toEqual([
    { method: "POST", path: `${BASE}/custom-models`, body: { base_url: URL_A, key: KEY } },
    {
      method: "POST",
      path: `${BASE}/custom`,
      body: { name: "Acme Gateway", base_url: URL_A, key: KEY, models: [{ id: "qwen3-coder", context: 131072, output: 9000 }] },
    },
  ]);
  expect(await page.content()).not.toContain(KEY);
  expect(await page.evaluate(() => JSON.stringify(localStorage) + JSON.stringify(sessionStorage))).not.toContain(KEY);
});

test("a refused key says so, and models can still be added by hand", async ({ page }) => {
  const m = await mock(page);
  m.hooks.models = (r) => r.fulfill({ status: 502, json: { detail: "llm.example.com refused the key (401)" } });
  await openForm(page);
  const f = form(page);
  await f.getByLabel("Name", { exact: true }).fill("Acme Gateway");
  await f.getByLabel("Base URL").fill(URL_A);
  await f.getByRole("button", { name: "Load models from server" }).click();
  await expect(f.getByRole("alert")).toContainText("refused the key (401)");
  await f.getByLabel("Model name on the server").fill("org/coder:v1");
  await page.keyboard.press("Enter"); // adds the model, does not save
  await expect(f.getByRole("list", { name: "Models to offer" })).toContainText("org/coder:v1");
  await f.getByRole("button", { name: "Save provider" }).click();
  await expect(section(page).getByTestId("custom-provider-acme-gateway")).toContainText("No API key");
  expect(m.calls.at(-1)!.body).toEqual({ name: "Acme Gateway", base_url: URL_A, models: [{ id: "org/coder:v1" }] });
});

test("an answer for an address typed before is ignored", async ({ page }) => {
  const m = await mock(page);
  const held: Route[] = [];
  m.hooks.models = (r, body) =>
    body.base_url === URL_A ? held.push(r) : r.fulfill({ json: { models: ["second"], truncated: false } });
  await openForm(page);
  const f = form(page);
  await f.getByLabel("Base URL").fill(URL_A);
  await f.getByRole("button", { name: "Load models from server" }).click();
  await expect.poll(() => held.length).toBe(1);
  await f.getByLabel("Base URL").fill("https://two.example.com/v1");
  await f.getByRole("button", { name: "Load models from server" }).click();
  await expect(f.getByRole("button", { name: /second/ })).toBeVisible();
  await held[0].fulfill({ json: { models: ["first"], truncated: false } }).catch(() => {}); // aborted
  await expect(f.getByRole("button", { name: /first/ })).toHaveCount(0);
  await expect(f.getByRole("button", { name: /second/ })).toBeVisible();
});

test("edit keeps the saved key, and another server needs it again", async ({ page }) => {
  const m = await mock(page, [ACME]);
  await page.goto(agentPath(OC.id));
  await section(page).getByRole("button", { name: "Edit Acme Gateway" }).click();
  const f = form(page);
  const save = f.getByRole("button", { name: "Save changes" });
  await expect(f.getByLabel("Keep the saved key")).toBeChecked();
  await expect(f.getByLabel("New API key")).toHaveCount(0);
  await f.getByLabel("Base URL").fill("https://other.example.com/v1");
  await expect(f.getByTestId("custom-provider-key-needed")).toContainText("another server");
  await expect(f.getByLabel("Keep the saved key")).toHaveCount(0);
  await expect(save).toBeDisabled();
  await expect(f.getByRole("button", { name: "Load models from server" })).toBeDisabled();
  await f.getByLabel("Base URL").fill("https://llm.example.com/v2"); // the same server again
  await expect(f.getByLabel("Keep the saved key")).toBeChecked();
  await f.getByRole("button", { name: "Load models from server" }).click();
  await expect(f).toContainText("The server lists 2 models");
  await save.click();
  await expect(section(page).getByTestId("custom-provider-acme-gateway")).toContainText("API key saved");
  await expect(form(page)).toHaveCount(0);
  expect(m.calls.slice(-2).map((c) => [c.method, c.body])).toEqual([
    ["POST", { base_url: "https://llm.example.com/v2", provider: "acme-gateway" }],
    [
      "PUT",
      {
        name: "Acme Gateway",
        base_url: "https://llm.example.com/v2",
        key_action: "keep",
        models: [{ id: "qwen3-coder", context: 131072, output: 8192 }],
      },
    ],
  ]);
});

test("remove asks first and names the default model; a hand-written provider has no actions", async ({ page }) => {
  const hand = { id: "legacy", name: "Legacy proxy", host: "proxy.example.com", editable: false };
  const m = await mock(page, [{ ...ACME, key: "missing" }, hand]);
  m.state.default_model = "acme-gateway/qwen3-coder";
  await page.goto(agentPath(OC.id));
  const s = section(page);
  await expect(s.getByTestId("custom-provider-acme-gateway")).toContainText("The key file is missing");
  await expect(s.getByTestId("custom-provider-legacy")).toContainText("Set up by hand");
  await expect(s.getByTestId("custom-provider-legacy").getByRole("button")).toHaveCount(0);
  await s.getByRole("button", { name: "Remove Acme Gateway" }).click();
  const ask = s.getByTestId("custom-provider-remove");
  await expect(ask).toContainText("It holds the default model");
  await ask.getByRole("button", { name: "Keep it" }).click();
  expect(m.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
  await s.getByRole("button", { name: "Remove Acme Gateway" }).click();
  await ask.getByRole("button", { name: "Remove provider" }).click();
  await expect(s.getByTestId("custom-provider-acme-gateway")).toHaveCount(0);
  expect(m.calls.at(-1)).toMatchObject({ method: "DELETE", path: `${BASE}/custom/acme-gateway` });
});

test("a configuration file BattleLab can't rewrite is explained instead of a form", async ({ page }) => {
  await mock(page, [], false);
  await openForm(page);
  await expect(form(page).getByRole("alert")).toContainText("leaves the file alone");
  await expect(form(page).locator("input")).toHaveCount(0);
});

test("keyboard only: from the picker to a saved provider, focus always visible", async ({ page }) => {
  const m = await mock(page);
  await page.goto(agentPath(OC.id));
  const s = section(page);
  const ring = () =>
    page.evaluate(() => {
      const st = getComputedStyle(document.activeElement!);
      return (st.outlineStyle !== "none" && parseFloat(st.outlineWidth) > 0) || st.boxShadow !== "none";
    });
  await s.getByRole("button", { name: "Connect a provider" }).focus();
  await page.keyboard.press("Enter");
  await expect(s.getByLabel("Search providers")).toBeFocused();
  await page.keyboard.type("zzz");
  await page.keyboard.press("Tab");
  await expect(s.getByRole("button", { name: /Custom provider/ })).toBeFocused();
  expect(await ring()).toBe(true);
  await page.keyboard.press("Enter");
  const f = form(page);
  await expect(f.getByLabel("Name", { exact: true })).toBeFocused();
  await page.keyboard.type("Acme Gateway");
  await page.keyboard.press("Tab");
  await expect(f.getByLabel("Base URL")).toBeFocused();
  await page.keyboard.type(URL_A);
  await f.getByLabel("Model name on the server").focus();
  await page.keyboard.type("coder");
  await page.keyboard.press("Enter");
  await f.getByRole("button", { name: "Save provider" }).focus();
  expect(await ring()).toBe(true);
  await page.keyboard.press("Enter");
  await expect(s.getByTestId("custom-provider-acme-gateway")).toBeVisible();
  expect(m.calls.filter((c) => c.path === `${BASE}/custom`)).toHaveLength(1);
});

for (const scheme of ["dark", "light"] as const) {
  test(`${scheme}: no overflow and 44px targets at 320, 390 and 1440`, async ({ page }) => {
    test.setTimeout(90_000);
    const long = { id: "org/a-very-long-model-name-that-has-no-place-to-break-instruct-awq:latest", context: null, output: null };
    await mock(page, [{ ...ACME, models: [...ACME.models, long] }]);
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), scheme);
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(agentPath(OC.id));
      await section(page).getByRole("button", { name: "Edit Acme Gateway" }).click();
      const f = form(page);
      await f.getByRole("button", { name: "Load models from server" }).click();
      await expect(f).toContainText("The server lists 2 models");
      await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
      const bad = await section(page).evaluate((el, floor) => {
        const vw = document.documentElement.clientWidth;
        const out: string[] = [];
        for (const n of el.querySelectorAll<HTMLElement>("*")) {
          const r = n.getBoundingClientRect();
          if (!r.width || !r.height) continue;
          const what = `${n.tagName} ${(n.textContent ?? "").slice(0, 30)}`;
          if (r.right > vw + 1) out.push(`past the edge: ${what}`);
          if (n.matches("button, select, input:not([type=radio])") && r.height < floor) out.push(`${r.height}px: ${what}`);
        }
        return out;
      }, TOUCH_FLOOR);
      expect(bad, `${scheme} ${width}`).toEqual([]);
    }
  });
}
