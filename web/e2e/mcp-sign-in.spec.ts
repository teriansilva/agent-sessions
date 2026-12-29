/** Library → MCP servers: signing in to a remote server instead of pasting a token (#2472), on a
 *  real browser at desktop and phone size, against `mcpFixture.ts`'s stand-in for the routes and its
 *  fake provider (`mockProvider`). The pages, the router and every request they make are real; the
 *  provider round trip is a real navigation away from the app and back, as a real
 *  provider does it: to the app's own return page, which completes the sign-in with a POST (a GET
 *  never changes anything here). What the requests SAID is asserted from the fake's call log. The
 *  flow's own rules (discovery, admission, PKCE, renewal, the grant in Variables) are pinned in
 *  `tests/test_mcp_oauth.py` and `tests/test_mcp_sign_in.py`: no browser test contacts a provider.
 *
 *  Pinned: the wizard offers a Sign in row when the server asks for one, saves a `sign_in` setting
 *  with no value, and hands over to the server's Projects tab; Sign in… goes to the provider and
 *  comes back signed in, with the outcome said once and the word gone from the address; a project
 *  uses the server's one sign-in, is checked and enabled; a declined sign-in changes nothing and
 *  says so; a refused renewal is amber with Sign in again; Sign out says whether the provider
 *  confirmed; a duplicate gets its own sign-in and starts signed out while the original stays
 *  signed in. Keyboard reaches Sign in and opens it with Enter, focus is visible, every control is
 *  ≥ 44 px on the phone, and nothing scrolls sideways. */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { MCP_NEW_PATH, MCP_PATH, mcpServerPath } from "../src/lib/routes";
import { TOUCH_FLOOR } from "./touchTarget";
import { NOW, addCheck, emptyFake, mockMcp, mockProvider, passedRow, record, type Fake } from "./mcpFixture";

test.setTimeout(60_000);

const URL_ = "https://mcp.example.com/mcp";
const isPhone = (page: Page) => (page.viewportSize()?.width ?? 1280) <= 800;

test.beforeEach(async ({ page }) => {
  if (isPhone(page)) await page.setViewportSize({ width: 390, height: 844 });
});

async function tallEnough(loc: Locator) {
  const box = await loc.boundingBox();
  expect(box, "laid out").not.toBeNull();
  expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
}

const noSidewaysScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth).then((over) => expect(over).toBeLessThanOrEqual(0));

/** A remote server with a Sign in setting, as the wizard leaves it. */
function signInServer(f: Fake, name = "example") {
  const rec = record({
    name,
    label: "Example",
    source: { kind: "remote", url: URL_ },
    transport: "http",
    settings: [{ key: "Authorization", deliver: "header", kind: "sign_in", variable: `${name}_sign_in` }],
    updated_at: NOW,
  });
  f.servers.push(rec);
  return rec;
}

function signedIn(f: Fake, rec: ReturnType<typeof signInServer>, projects: string[] = []) {
  f.signIns[rec.id] = { signed_in: true, grant: 1, at: NOW - 3600 };
  f.variables.push({ id: `v_${rec.name}`, name: `${rec.name}_sign_in`, kind: "secret_file", projects, updated_at: NOW });
}

test("the wizard offers Sign in, saves a setting with no value, and hands over to the server's page", async ({ page }) => {
  const f = emptyFake();
  f.asksForSignIn.add(URL_);
  await mockMcp(page, f);
  await page.goto(MCP_NEW_PATH);
  await page.getByLabel("Server URL").fill(URL_);
  await page.getByRole("button", { name: "Next: Review" }).click();
  await expect(page.getByTestId("mcp-step-review")).toBeVisible();
  await page.getByRole("button", { name: "Next: Settings" }).click();

  // The server asked for a sign-in: the row is there, chosen, with nothing to type but its name.
  await expect(page.getByTestId("mcp-sign-in-offered")).toContainText("asks for a sign-in");
  await expect(page.getByLabel("Setting 1 name")).toHaveValue("Authorization");
  await expect(page.getByRole("radio", { name: "Sign in" })).toBeChecked();
  await expect(page.getByLabel("Variable name for the sign-in of Authorization")).toHaveValue("example_sign_in");
  await expect(page.getByTestId("mcp-sign-in-setting")).toContainText("No token is shown or copied");
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  expect(f.calls.find((c) => c.path === "/api/mcp/sign-in-probe")?.body).toEqual({ url: URL_ });
  if (isPhone(page)) {
    await tallEnough(page.getByRole("radio", { name: "Sign in" }));
    await noSidewaysScroll(page);
  }

  await page.getByRole("button", { name: "Save & go to sign-in" }).click();
  const sid = f.servers[0].id;
  await expect(page).toHaveURL(new RegExp(`${mcpServerPath(sid)}\\?tab=projects$`));
  await expect(page.getByTestId("mcp-flash")).toContainText("Sign in to this server here");
  const saved = f.calls.find((c) => c.method === "PATCH" && c.path === `/api/mcp/servers/${sid}`);
  expect((saved?.body as { settings: unknown }).settings).toEqual([
    { key: "Authorization", kind: "sign_in", variable: "example_sign_in" },
  ]);
  // Nothing was stored in Variables by the page, and no check ran: it has no sign-in yet.
  expect(f.calls.some((c) => c.path === "/api/variables" && c.method === "POST")).toBe(false);
  expect(f.calls.some((c) => c.path.endsWith("/check"))).toBe(false);
  await expect(page.getByTestId("mcp-sign-in")).toHaveAttribute("data-state", "out");
});

test("a server that asks for no sign-in gets no row, and Sign in stays a choice", async ({ page }) => {
  const f = emptyFake();
  await mockMcp(page, f);
  await page.goto(MCP_NEW_PATH);
  await page.getByLabel("Server URL").fill(URL_);
  await page.getByRole("button", { name: "Next: Review" }).click();
  await page.getByRole("button", { name: "Next: Settings" }).click();
  await expect(page.getByTestId("mcp-step-settings")).toBeVisible();
  await expect(page.getByTestId("mcp-sign-in-offered")).toHaveCount(0);
  await expect(page.getByTestId("mcp-setting-row")).toHaveCount(0);
  await page.getByTestId("mcp-add-setting").click();
  await page.getByRole("radio", { name: "Sign in" }).click();
  await expect(page.getByLabel("Setting 1 name")).toHaveValue("Authorization");
  await expect(page.getByLabel("Variable name for the sign-in of Authorization")).toHaveValue("example_sign_in");
});

test("sign in at the provider and come back signed in; then bind, check and enable a project", async ({ page }) => {
  const f = emptyFake();
  const rec = signInServer(f);
  await mockMcp(page, f);
  await mockProvider(page, f);
  await page.goto(`${mcpServerPath(rec.id)}?tab=projects`);

  const block = page.getByTestId("mcp-sign-in");
  await expect(block).toHaveAttribute("data-state", "out");
  await expect(page.getByTestId("mcp-sign-in-state")).toContainText("Not signed in");
  const row = page.locator('[data-testid="mcp-project-row"][data-project="p_atlas"]');
  await expect(row).toContainText("Not signed in");
  await expect(row.getByRole("button", { name: /own credentials/i })).toHaveCount(0); // one sign-in per server
  const start = page.getByTestId("mcp-sign-in-start");
  if (isPhone(page)) {
    await tallEnough(start);
    await noSidewaysScroll(page);
  }

  // Keyboard: Sign in is reachable, shows its focus ring, and Enter opens the provider.
  await start.focus();
  await expect(start).toBeFocused();
  expect(await start.evaluate((el) => getComputedStyle(el).outlineStyle !== "none" || getComputedStyle(el).boxShadow !== "none")).toBe(true);
  await page.keyboard.press("Enter");

  // Away to the provider and back: the outcome is said once and the word leaves the address.
  await expect(page).toHaveURL(new RegExp(`${mcpServerPath(rec.id)}\\?tab=projects$`));
  await expect(page.getByTestId("mcp-flash")).toContainText("Signed in and checked");
  await expect(block).toHaveAttribute("data-state", "in");
  await expect(page.getByTestId("mcp-sign-in-state")).toContainText("Signed in");
  await expect(block).toContainText("id.example.test");
  await expect(page.getByTestId("mcp-sign-in-start")).toHaveCount(0);
  expect(f.calls.filter((c) => c.path === `/api/mcp/servers/${rec.id}/sign-in`)).toHaveLength(1);
  expect(JSON.stringify(f.calls)).not.toMatch(/token|refresh/i); // the page never handles one
  // The provider's redirect was a GET that changed nothing; the page completed it with ONE POST,
  // and the code is gone from the address and the history.
  const completed = f.calls.filter((c) => c.path === "/api/mcp/oauth/callback");
  expect(completed).toEqual([{ method: "POST", path: "/api/mcp/oauth/callback", body: { state: rec.id, code: "good" } }]);
  expect(await page.evaluate(() => location.href)).not.toContain("code=");
  await page.goBack();
  await expect(page).not.toHaveURL(/code=/);
  await page.goForward();
  await expect(block).toHaveAttribute("data-state", "in");

  // The project uses the server's sign-in through its binding, then a check, then the switch.
  await row.getByRole("button", { name: "Use shared" }).click();
  await expect(page.getByTestId("mcp-flash")).toContainText("uses this server's sign-in now");
  await expect(row).toContainText("Shared sign-in");
  const bound = f.calls.find((c) => c.method === "PUT" && c.path === "/api/variables/v_example_sign_in/projects");
  expect(bound?.body).toMatchObject({ project_ids: ["p_atlas"] });
  await row.getByRole("button", { name: /check/i }).click();
  await expect(row).toHaveAttribute("data-check", "passed");
  await page.getByTestId("mcp-switch-p_atlas").click();
  await expect.poll(() => f.servers[0].projects).toEqual(["p_atlas"]);
});

test("a sign-in the operator declined changes nothing and says so", async ({ page }) => {
  const f = emptyFake();
  const rec = signInServer(f);
  await mockMcp(page, f);
  await mockProvider(page, f, "declined");
  await page.goto(`${mcpServerPath(rec.id)}?tab=projects`);
  await page.getByTestId("mcp-sign-in-start").click();
  await expect(page.getByTestId("mcp-action-error")).toContainText("not completed at the provider");
  await expect(page.getByTestId("mcp-sign-in")).toHaveAttribute("data-state", "out");
  await expect(page).toHaveURL(new RegExp(`${mcpServerPath(rec.id)}\\?tab=projects$`));
});

test("a refused renewal is amber in the list and on the page, with Sign in again", async ({ page }) => {
  const f = emptyFake();
  const rec = signInServer(f);
  signedIn(f, rec, ["p_atlas"]);
  addCheck(f, rec, passedRow(rec.id, "p_atlas", rec.rev, NOW - 86_400 * 3));
  rec.projects = ["p_atlas"];
  f.signIns[rec.id].needs = true;
  await mockMcp(page, f);
  await mockProvider(page, f);

  await page.goto(MCP_PATH);
  await expect(page.getByText("Needs sign-in")).toBeVisible();

  await page.goto(`${mcpServerPath(rec.id)}?tab=projects`);
  const block = page.getByTestId("mcp-sign-in");
  await expect(block).toHaveAttribute("data-state", "needs");
  await expect(page.getByTestId("mcp-sign-in-state")).toContainText("Needs sign-in");
  await expect(block).toContainText("refused the renewal");
  await expect(page.getByTestId("mcp-sign-out")).toBeVisible(); // still held here until signed out
  if (isPhone(page)) {
    await tallEnough(page.getByTestId("mcp-sign-in-start"));
    await tallEnough(page.getByTestId("mcp-sign-out"));
    await noSidewaysScroll(page);
  }
  // Recovery: one press, the provider, and back signed in and checked. The new grant staled the
  // old check; the sign-in ran a new one, so the project gets the server again with no Run check.
  await page.getByTestId("mcp-sign-in-start").click();
  await expect(block).toHaveAttribute("data-state", "in");
  await expect(page.getByTestId("mcp-flash")).toContainText("Signed in and checked");
  await expect(page.locator('[data-testid="mcp-project-row"][data-project="p_atlas"]')).toHaveAttribute("data-check", "passed");
});

test("Sign out says whether the provider confirmed, and the page is signed out either way", async ({ page }) => {
  const f = emptyFake();
  const rec = signInServer(f);
  signedIn(f, rec);
  f.revokes = false;
  await mockMcp(page, f);
  await page.goto(`${mcpServerPath(rec.id)}?tab=projects`);
  await expect(page.getByTestId("mcp-sign-in")).toHaveAttribute("data-state", "in");
  await page.getByTestId("mcp-sign-out").click();
  await expect(page.getByTestId("mcp-flash")).toContainText("The provider did not confirm");
  await expect(page.getByTestId("mcp-sign-in")).toHaveAttribute("data-state", "out");
  expect(f.calls.filter((c) => c.path === `/api/mcp/servers/${rec.id}/sign-out`)).toHaveLength(1);
});

test("a duplicate gets its own sign-in and starts signed out; the original stays signed in", async ({ page }) => {
  const f = emptyFake();
  const rec = signInServer(f);
  signedIn(f, rec, ["p_atlas"]);
  await mockMcp(page, f);
  await mockProvider(page, f);
  await page.goto(mcpServerPath(rec.id));
  await page.getByTestId("mcp-server-menu").click();
  await page.getByRole("menuitem", { name: "Duplicate…" }).click();
  const note = page.getByTestId("mcp-dup-sign-in");
  await expect(note).toContainText("its own sign-in");
  await expect(note).toContainText("example_2_sign_in");
  await expect(note).toContainText("is not copied");
  await page.getByRole("button", { name: "Duplicate", exact: true }).click();

  const copy = f.servers.find((s) => s.name === "example_2")!;
  await expect(page).toHaveURL(new RegExp(mcpServerPath(copy.id)));
  expect(copy.settings).toEqual([{ key: "Authorization", deliver: "header", kind: "sign_in", variable: "example_2_sign_in" }]);
  const sent = f.calls.find((c) => c.path === `/api/mcp/servers/${rec.id}/duplicate`)!.body as Record<string, unknown>;
  expect(sent.variables).toBeUndefined(); // the page never names the original's grant for the copy
  await expect(page.getByTestId("mcp-sign-in")).toHaveAttribute("data-state", "out");

  // The copy signs in on its own; the original's sign-in was never touched.
  await page.getByTestId("mcp-sign-in-start").click();
  await expect(page.getByTestId("mcp-sign-in")).toHaveAttribute("data-state", "in");
  expect(f.signIns[rec.id]).toMatchObject({ signed_in: true, grant: 1 });
  expect(f.signIns[copy.id]).toMatchObject({ signed_in: true, grant: 1 });
  expect(f.variables.map((v) => v.name).sort()).toEqual(["example_2_sign_in", "example_sign_in"]);

  // Signing the copy out leaves the original signed in.
  await page.getByTestId("mcp-sign-out").click();
  await expect(page.getByTestId("mcp-sign-in")).toHaveAttribute("data-state", "out");
  await page.goto(`${mcpServerPath(rec.id)}?tab=projects`);
  await expect(page.getByTestId("mcp-sign-in")).toHaveAttribute("data-state", "in");
});

test("the return page with nothing to complete says so and sends nothing", async ({ page }) => {
  const f = emptyFake();
  await mockMcp(page, f);
  await page.goto("/library/mcp/sign-in");
  await expect(page.getByTestId("mcp-sign-in-return-error")).toContainText("expired or was already used");
  expect(f.calls.some((c) => c.path === "/api/mcp/oauth/callback")).toBe(false);
});

test("a state that was already used is refused, and a reload sends nothing again", async ({ page }) => {
  const f = emptyFake();
  const rec = signInServer(f);
  await mockMcp(page, f);
  await mockProvider(page, f);
  await page.goto(`${mcpServerPath(rec.id)}?tab=projects`);
  await page.getByTestId("mcp-sign-in-start").click();
  await expect(page.getByTestId("mcp-sign-in")).toHaveAttribute("data-state", "in");
  // Someone replays the provider's redirect: the state is spent.
  await page.goto(`/library/mcp/sign-in?state=${rec.id}&code=good`);
  await expect(page.getByTestId("mcp-sign-in-return-error")).toContainText("expired or was already used");
  expect(f.signIns[rec.id].grant).toBe(1);
  const before = f.calls.filter((c) => c.path === "/api/mcp/oauth/callback").length;
  await page.reload();
  await expect(page.getByTestId("mcp-sign-in-return-error")).toBeVisible();
  expect(f.calls.filter((c) => c.path === "/api/mcp/oauth/callback")).toHaveLength(before);
});
