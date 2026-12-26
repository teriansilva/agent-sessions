import { expect, test, type Locator, type Page } from "@playwright/test";
import { TOUCH_FLOOR } from "./touchTarget";

// Secrets shared with a paired instance (#2500 P2) in a real browser, desktop AND mobile, light AND
// dark: the owner's Share… on a secret row, the share dialog (an instance and the operator's word
// before it confirms, the disclosure and the cooperative-guarantee warning), the sharing panel in
// every state with Revoke and Rotate now, and the receiver's Shared with you with a binding, the
// agent-access switch (off, and it asks before turning on) and the copy states. The API is an
// in-page model of routes/federation_secrets.py; no value is ever part of it.

const NOW = () => Date.now() / 1000;
const LIMITS = { variables_max: 100, value_max: 2000, name_max: 32, secret_min: 8, collections_max: 50 };
const LAB = "a".repeat(32);
const OFFICE = "b".repeat(32);
const QA = "c".repeat(32);
const MIRROR = `peer-aaaaaaaa-${"0a1b2c3d".padEnd(32, "0")}`;
type Row = Record<string, unknown>;

const peer = (peer_id: string, name: string, connected: boolean) => ({
  peer_id, name, state: "trusted", connected, refused: false, reachable_by: ["direct"], created_at: 1, last_seen_at: NOW() - 60, revision: 1,
});
const grant = (over: Row): Row => ({
  grant_id: "G".repeat(22), variable_id: "id-tok", peer_id: LAB, kind: "variable", level: "use", expires_at: NOW() + 7 * 86400,
  lease_seconds: 86400, revision: 3, acked_revision: 3, acked_at: NOW() - 60, latest_deletion_at: NOW() + 86550, refusal: null,
  state: "live", status: "delivered", created_at: NOW() - 86400, ended_at: null, end_reason: null, ...over,
});

async function boot(page: Page, theme: "light" | "dark") {
  const writes: { method: string; path: string; body: unknown }[] = [];
  const grants: Row[] = [
    grant({}),
    grant({ grant_id: "H".repeat(22), peer_id: OFFICE, status: "pending", acked_revision: 2 }),
    grant({ grant_id: "I".repeat(22), peer_id: QA, status: "pending", acked_revision: 2, refusal: "clock_skew" }),
    grant({ grant_id: "J".repeat(22), peer_id: QA, state: "ended", status: "revoking", ended_at: NOW() - 600, end_reason: "revoked" }),
    grant({ grant_id: "K".repeat(22), peer_id: OFFICE, state: "ended", status: "deleted", ended_at: NOW() - 86400, end_reason: "revoked" }),
  ];
  const copies: Row[] = [
    { mirror_id: MIRROR, peer_id: LAB, grant_id: "M".repeat(22), variable_uid: "0a1b2c3d".padEnd(32, "0"), revision: 3, lease_until: NOW() + 86400, state: "live", bindings: [] },
    { mirror_id: `peer-bbbbbbbb-${"9f8e7d6c".padEnd(32, "0")}`, peer_id: OFFICE, grant_id: "N".repeat(22), variable_uid: "9f8e7d6c".padEnd(32, "0"), revision: 1, lease_until: NOW() - 3600, state: "lapsed", bindings: [{ project_id: "atlas", name: "office_key", agent_access: false }] },
  ];
  const rows: Row[] = [
    { id: "id-tok", name: "deploy_token", kind: "secret", definition: { value_type: "text", label: "deploy_token" }, set: true, needs_reentry: false, agent_access: false, projects: [], created_at: 1, updated_at: 10 },
    { id: "id-host", name: "default_branch", kind: "text", definition: { value_type: "text", label: "default_branch" }, set: true, value: "main", created_at: 1, updated_at: 10 },
    { id: "id-file", name: "asc_key", kind: "secret_file", definition: { value_type: "text", label: "asc_key" }, set: true, needs_reentry: false, agent_access: false, projects: [], file: { name: "AuthKey.p8", size: 257 }, created_at: 1, updated_at: 10 },
  ];
  const collections = [{ id: "c-deploy", name: "Deploy", variable_ids: ["id-tok", "id-host", "id-file"], created_at: 1, updated_at: 1 }];
  await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
  await page.route("**/api/config", (r) => r.fulfill({ json: { csrf: "x", new_session_engines: [], terminal_backend: "ws", auth_mode: "none" } }));
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/engines", (r) => r.fulfill({ json: { engines: [] } }));
  await page.route("**/api/system", (r) => r.fulfill({ json: {} }));
  await page.route(/\/api\/folders(\?.*)?$/, (r) => r.fulfill({ json: { folders: [] } }));
  await page.route(/\/api\/projects($|\?)/, (r) => r.fulfill({ json: { projects: [
    { id: "atlas", name: "Atlas iOS", color: "#e8a33c", folders: [], default_folder: "", archived: false },
    { id: "beta", name: "Beta", color: "#4aa3df", folders: [], default_folder: "", archived: false },
  ] } }));
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({ json: { sessions: [], next_offset: null, total: 0, facets: { projects: [], engines: [] } } }),
  );
  await page.route("**/api/prefs", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/notifications**", (r) => r.fulfill({ json: { notifications: [] } }));
  await page.route(/\/api\/variables(\/.*)?(\?.*)?$/, async (r) => {
    const req = r.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === "GET" && path === "/api/variables") {
      return r.fulfill({ json: { variables: rows, collections, migration_required: false, limits: LIMITS } });
    }
    if (req.method() === "GET" && path.endsWith("/access-log")) return r.fulfill({ json: { entries: [] } });
    if (req.method() === "PATCH") {
      writes.push({ method: "PATCH", path, body: req.postDataJSON() });
      Object.assign(rows[0], { updated_at: 11 });
      return r.fulfill({ json: rows[0] });
    }
    return r.fulfill({ status: 405, json: { detail: "unexpected" } });
  });
  await page.route(/\/api\/federation(\/.*)?(\?.*)?$/, async (r) => {
    const req = r.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    if (method !== "GET") writes.push({ method, path, body: req.postData() ? req.postDataJSON() : null });
    if (method === "GET" && path === "/api/federation") {
      return r.fulfill({ json: { owner: true, self: { peer_id: "s".repeat(32), name: "studio", reachable_by: ["direct"] }, peers: [peer(LAB, "Stephan's lab", true), peer(OFFICE, "Office box", false), peer(QA, "QA box", true)], invites: [], pairings: [] } });
    }
    if (method === "GET" && path === "/api/federation/variable-grants") {
      return r.fulfill({ json: { grants, risk: "", level: "use", value_max_bytes: 8192, default_expires_in: 604800, max_expires_in: 2592000, default_lease_seconds: 86400, max_lease_seconds: 604800, deletion_slack_s: 150 } });
    }
    if (method === "POST" && path === "/api/federation/variable-grants") {
      const body = req.postDataJSON() as { variable_id: string };
      const g = grant({ grant_id: `L${grants.length}`.padEnd(22, "L"), variable_id: body.variable_id, peer_id: QA, status: "pending", acked_revision: 0 });
      grants.unshift(g);
      return r.fulfill({ status: 201, json: { grant: g } });
    }
    if (method === "POST" && path.endsWith("/revoke")) {
      const g = grants.find((x) => path.includes(x.grant_id as string))!;
      Object.assign(g, { state: "ended", status: "revoking", ended_at: NOW(), end_reason: "revoked" });
      return r.fulfill({ json: { grant: g } });
    }
    if (method === "GET" && path.endsWith("/events")) {
      return r.fulfill({ json: { events: [
        { at: NOW() - 86400, event: "granted", revision: 1, renewal_seq: null },
        { at: NOW() - 120, event: "delivered", revision: 3, renewal_seq: 4 },
        { at: NOW() - 60, event: "acked", revision: 3, renewal_seq: null },
      ] } });
    }
    if (method === "GET" && path === "/api/federation/shared-variables") {
      return r.fulfill({ json: { variables: copies, refusals: {} } });
    }
    if (method === "PUT" && path.includes("/bindings/")) {
      const body = req.postDataJSON() as { name: string; agent_access: boolean };
      const pid = path.split("/").pop()!;
      const c = copies.find((x) => path.includes(x.mirror_id as string))!;
      const others = (c.bindings as Row[]).filter((b) => b.project_id !== pid);
      c.bindings = [...others, { project_id: pid, name: body.name, agent_access: body.agent_access }];
      return r.fulfill({ json: { variable: c } });
    }
    return r.fulfill({ status: 405, json: { detail: "unexpected" } });
  });
  return { writes };
}

async function noHorizontalOverflow(page: Page) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(over).toBeLessThanOrEqual(1);
}

async function targets(controls: Locator) {
  for (const c of await controls.all()) {
    // The dialog chrome's own close glyph is the shared HudDialog's, not this feature's.
    if (!(await c.isVisible()) || (await c.getAttribute("aria-label")) === "Close") continue;
    const box = await c.boundingBox();
    expect(box!.height, await c.innerText()).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
}

for (const theme of ["dark", "light"] as const) {
  test(`owner: share dialog, every grant state, revoke and rotate (${theme})`, async ({ page }) => {
    const { writes } = await boot(page, theme);
    await page.goto("/library/variables");
    const row = page.getByRole("article", { name: "deploy_token" });
    await expect(row.getByTestId("shared-chip")).toHaveText("Shared · 3");
    await expect(page.getByRole("button", { name: "Share default_branch" })).toHaveCount(0);
    await noHorizontalOverflow(page);

    // The dialog: confirm stays off until an instance AND the operator's word.
    await row.getByRole("button", { name: "Share deploy_token" }).click();
    const dialog = page.getByTestId("share-secret-dialog");
    await expect(dialog.getByTestId("share-secret-warning")).toContainText("That host's administrator can copy a value");
    const confirm = dialog.getByRole("button", { name: "Share secret" });
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel("Instance").selectOption(QA);
    await expect(dialog.getByTestId("share-secret-warning")).toContainText("QA box receives the value itself.");
    await expect(confirm).toBeDisabled();
    await dialog.getByRole("checkbox").check();
    await targets(dialog.getByRole("button"));
    await targets(dialog.locator("select, label:has(input[type=checkbox])"));
    await noHorizontalOverflow(page);
    await confirm.click();
    await expect(dialog).toHaveCount(0);
    expect(writes.find((w) => w.path === "/api/federation/variable-grants")?.body).toEqual({
      variable_id: "id-tok", peer_id: QA, expires_in: 604800, lease_seconds: 86400, accept_risk: true,
    });

    // The panel, in the secret's editor: every state, the latest deletion time, the activity.
    await row.getByRole("button", { name: "Edit deploy_token" }).click();
    const panel = page.getByTestId("secret-sharing");
    const states = panel.getByTestId("grant-row");
    await expect(states).toHaveCount(6);
    await expect(panel.locator('[data-status="delivered"]')).toContainText("DELIVERED");
    await expect(panel.locator('[data-status="pending"]').filter({ hasText: "Office box" })).toContainText(/OFFLINE.*deleted by .* at the latest/s);
    await expect(panel.locator('[data-status="pending"]').filter({ hasText: "CLOCK SKEW" })).toContainText("differ by more than 2 minutes");
    await expect(panel.locator('[data-status="revoking"]')).toContainText("the lease end plus 2.5 minutes");
    await expect(panel.locator('[data-status="deleted"]')).toContainText("DELETED");
    await panel.locator('[data-status="delivered"]').getByRole("button", { name: "Activity" }).click();
    await expect(panel.getByTestId("grant-activity")).toContainText("revision 3 confirmed");
    await targets(panel.getByRole("button"));
    await noHorizontalOverflow(page);

    await panel.locator('[data-status="delivered"]').getByRole("button", { name: "Revoke" }).click();
    const ask = page.getByRole("dialog", { name: /Revoke “deploy_token” for Stephan's lab/ });
    await expect(ask.getByRole("button", { name: "Cancel" })).toBeFocused();
    await ask.getByRole("button", { name: "Revoke" }).click();
    await expect(ask).toHaveCount(0);
    expect(writes.some((w) => w.path === `/api/federation/variable-grants/${"G".repeat(22)}/revoke`)).toBe(true);

    await panel.getByRole("button", { name: "Rotate now…" }).click();
    const rotate = page.getByTestId("rotate-secret-dialog");
    await rotate.getByLabel("New value").fill("synthetic-rotated-value-0001");
    await rotate.getByRole("button", { name: "Save and deliver" }).click();
    await expect(page.getByText(/Rotated “deploy_token”/)).toBeVisible();
    expect(writes.find((w) => w.method === "PATCH")?.body).toEqual({ value: "synthetic-rotated-value-0001", expected_updated_at: 10 });
  });

  test(`receiver: shared with you, bind with agent access off, confirm to turn it on (${theme})`, async ({ page }) => {
    const { writes } = await boot(page, theme);
    await page.goto("/library/variables");
    await page.getByTestId("rail-shared-with-you").click();
    const list = page.getByTestId("shared-with-you");
    const live = list.locator('[data-testid="copy-row"][data-state="live"]');
    const lapsed = list.locator('[data-testid="copy-row"][data-state="lapsed"]');
    await expect(live).toContainText("From Stephan's lab");
    await expect(live).toContainText("secret 0a1b2c3d");
    await expect(lapsed).toContainText(/LAPSED.*OFFLINE/s);
    await expect(lapsed).toContainText("binding stays but serves nothing");
    await noHorizontalOverflow(page);

    await live.getByRole("button", { name: /Projects · 0/ }).click();
    await live.locator("select").selectOption("atlas");
    await live.getByLabel("Name in that project").fill("deploy_token");
    await expect(live.getByRole("switch", { name: "Agents may ask for it" })).toHaveAttribute("aria-checked", "false");
    await targets(live.getByRole("button"));
    await targets(live.locator("select, input"));
    await live.getByRole("button", { name: "Use in project" }).click();
    const binding = live.getByTestId("copy-binding");
    await expect(binding).toContainText("as deploy_token");
    await expect(binding).toContainText("Agents and template sends cannot.");
    expect(writes.at(-1)?.body).toEqual({ name: "deploy_token", agent_access: false });

    await binding.getByRole("switch").click();
    const ask = page.getByRole("dialog", { name: /Let agents in Atlas iOS ask for “deploy_token”/ });
    await expect(ask).toContainText("every use is logged");
    await ask.getByRole("button", { name: "Allow agents" }).click();
    await expect(binding.getByRole("switch")).toHaveAttribute("aria-checked", "true");
    expect(writes.at(-1)?.body).toEqual({ name: "deploy_token", agent_access: true });
    await noHorizontalOverflow(page);
  });
}

test("collection: an explicit selection of its secrets, one grant each, files included (P3)", async ({ page }) => {
  const { writes } = await boot(page, "dark");
  await page.goto("/library/variables");
  await page.getByRole("button", { name: /^Deploy/ }).click();
  await page.getByRole("button", { name: "Share secrets…" }).click();
  const dialog = page.getByTestId("share-secret-dialog");
  const choice = dialog.getByTestId("share-secret-choice");
  await expect(choice.getByRole("checkbox")).toHaveCount(2); // the secret and the file; never the text variable
  for (const box of await choice.getByRole("checkbox").all()) await expect(box).not.toBeChecked();
  await dialog.getByLabel("Instance").selectOption(QA);
  await dialog.getByRole("checkbox", { name: /I understand/ }).check();
  await expect(dialog.getByRole("button", { name: /^Share/ })).toBeDisabled();
  await choice.getByRole("checkbox", { name: "deploy_token" }).check();
  await choice.getByRole("checkbox", { name: "asc_key" }).check();
  await targets(dialog.locator("label:has(input[type=checkbox])"));
  await noHorizontalOverflow(page);
  await dialog.getByRole("button", { name: "Share 2 secrets" }).click();
  await expect(dialog).toHaveCount(0);
  const made = writes.filter((w) => w.method === "POST" && w.path === "/api/federation/variable-grants");
  expect(made.map((w) => (w.body as { variable_id: string }).variable_id)).toEqual(["id-tok", "id-file"]);
  await expect(page.getByText(/Shared “deploy_token”, “asc_key”/)).toBeVisible();
});
