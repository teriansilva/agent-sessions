import { expect, test } from "@playwright/test";
import { ROSTER } from "./roster";
import { ID, mockStructuredGuidance } from "./structuredGuidanceFixture";
import { TOUCH_FLOOR } from "./touchTarget";

// An API session's turn failed because the agent's login expired (`remedy: "signin"`, from Claude's
// `error: authentication_failed`): next to the failed chip, a primary Sign in to the console agent
// whose login the session uses. #2515: it signs in THAT session's own login (an account or the
// default login) right there, on the account sign-in socket; it no longer opens the plugin setup
// wizard ("review a new copy"). Red on origin/main: the button was a link to that wizard.
const ENGINE = "claude-api";
const SOURCE = ROSTER.engines.find((e) => e.id === ENGINE)!.api as { source: string };
const LABEL = ROSTER.engines.find((e) => e.id === SOURCE.source)!.label as string;
const FAILED = "33333333-2222-4333-8444-555555555555";
const PLAIN = "44444444-2222-4333-8444-555555555555";
const EXPIRED = "Failed to authenticate: OAuth session expired and could not be refreshed";

async function setup(page: Parameters<typeof mockStructuredGuidance>[0], candidate: string | null = "gen-new") {
  const { state } = await mockStructuredGuidance(page, ENGINE, "interrupt");
  const base = { text_truncated: false, reply_truncated: false, tools_truncated: false, tools: [], reason: null };
  Object.assign(state, { state: "idle", active_turn: null });
  state.turns.splice(0, state.turns.length,
    { ...base, turn_id: PLAIN, operation_id: PLAIN, state: "failed", text: "Run the suite.",
      reply: "The tool crashed.", reason: "the agent ended this turn without its result" },
    { ...base, turn_id: FAILED, operation_id: FAILED, state: "failed", text: "hi", reply: EXPIRED,
      remedy: "signin" },
  );
  const plugins: string[] = [];
  await page.route("**/api/plugins", (r) => {
    plugins.push(r.request().url());
    return r.fulfill({ json: {
      plugins: [{ id: SOURCE.source, enabled: true, active: "gen-active", candidate: candidate ?? "gen-active",
        generations: candidate ? [{ id: "gen-active" }, { id: candidate }] : [{ id: "gen-active" }] }],
      catalog: [], operations: [], feed: { state: "ready", sequence: 1, error: null },
    } });
  });
  return plugins;
}

async function signinSocket(page: Parameters<typeof mockStructuredGuidance>[0]) {
  const sockets: string[] = [];
  await page.routeWebSocket(/\/ws\/agent-accounts\//, (ws) => {
    sockets.push(new URL(ws.url()).pathname);
    ws.send(Buffer.from("Browser didn't open? Use the url below to sign in\r\nhttps://claude.ai/oauth/authorize?code=true\r\n"));
  });
  return sockets;
}

for (const login of [
  { account: "a-11111111", label: "Max 2", says: "Signing in Max 2." },
  { account: "default", label: "default login", says: `Signing in ${LABEL}’s default login.` },
]) {
  test(`Sign in on a failed turn signs in its own login in place (${login.account})`, async ({ page }, testInfo) => {
    const plugins = await setup(page);
    const lookups: string[] = [];
    await page.route("**/api/agent-accounts/*/session-account*", (r) => {
      lookups.push(new URL(r.request().url()).pathname + new URL(r.request().url()).search);
      return r.fulfill({ json: { account: login.account, label: login.label } });
    });
    const sockets = await signinSocket(page);
    await page.goto(`/s/${ENGINE}/${ID}`);
    const turns = page.getByTestId("structured-turn");
    await expect(turns).toHaveCount(2);

    // A failure without the remedy is unchanged: the chip, no Sign in.
    await expect(turns.nth(0).getByTestId("structured-failed")).toBeVisible();
    await expect(turns.nth(0).getByTestId("structured-signin")).toHaveCount(0);

    const failed = turns.nth(1);
    const chip = failed.getByTestId("structured-failed");
    await expect(chip).toHaveText(/^failed/);
    const button = failed.getByRole("button", { name: `Sign in to ${LABEL}` });
    await expect(button).toBeEnabled();
    // No wizard: no link, no "spare copy" note, no plugin catalog read.
    await expect(failed.getByRole("link", { name: `Sign in to ${LABEL}` })).toHaveCount(0);
    await expect(failed.getByText(/spare copy|review a new copy/)).toHaveCount(0);
    expect(plugins).toEqual([]);
    expect(lookups).toEqual([`/api/agent-accounts/${SOURCE.source}/session-account?key=${encodeURIComponent(`${ENGINE}:${ID}`)}`]);

    // Right after the chip, inside the pane, not clipped, a real touch target.
    const [chipBox, box] = await Promise.all([chip.boundingBox(), button.boundingBox()]);
    expect(box!.y).toBeGreaterThanOrEqual(chipBox!.y + chipBox!.height - 1);
    expect(box!.x + box!.width).toBeLessThanOrEqual((page.viewportSize()?.width ?? 0) + 1);
    expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);

    // A real click opens the sign-in right here, on that login's own socket; the URL stays put.
    await button.click();
    const panel = failed.getByTestId("structured-signin-terminal");
    await expect(panel).toContainText(login.says);
    await expect.poll(() => sockets).toEqual([`/ws/agent-accounts/${SOURCE.source}/${login.account}/signin`]);
    await expect(page).toHaveURL(new RegExp(`/s/${ENGINE}/${ID}$`));
    // Simple: the link, its Copy, the code field. The vendor's raw output waits behind Details.
    await expect(panel.getByRole("link", { name: /Sign in at claude\.ai/ })).toBeVisible();
    await expect(panel.getByLabel("Code from the sign-in page")).toBeVisible();
    await expect(panel.getByRole("log", { name: "Sign-in output" })).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "Details" })).toBeVisible();
    const panelBox = await panel.boundingBox();
    expect(panelBox!.x + panelBox!.width).toBeLessThanOrEqual((page.viewportSize()?.width ?? 0) + 1);
    await page.screenshot({ path: testInfo.outputPath(`signin-in-place-${login.account}.png`), fullPage: true });

    await failed.getByRole("button", { name: "Close sign-in" }).click();
    await expect(failed.getByRole("button", { name: `Sign in to ${LABEL}` })).toBeVisible();
  });
}

// A running agent keeps the login it started with: once the sign-in took, THIS session's worker is
// stopped (confirming nothing runs) so the next message relaunches it on the new login.
test("after a sign-in that took, the session's worker is stopped so the next message uses the new login", async ({ page }) => {
  await setup(page);
  await page.route("**/api/agent-accounts/*/session-account*", (r) =>
    r.fulfill({ json: { account: "a-11111111", label: "Max 2" } }));
  const posts: { path: string; body: string | null }[] = [];
  await page.route("**/api/agent-accounts/*/a-11111111/status", (r) => {
    posts.push({ path: new URL(r.request().url()).pathname, body: r.request().postData() });
    return r.fulfill({ json: { signed_in: true } });
  });
  await page.route(`**/api/structured/sessions/*/stop`, (r) => {
    posts.push({ path: new URL(r.request().url()).pathname, body: r.request().postData() });
    return r.fulfill({ json: { containment: {} } });
  });
  await page.routeWebSocket(/\/ws\/agent-accounts\//, (ws) => {
    ws.send(Buffer.from("\r\n✓ Signed in. BattleLab keeps this login for its sessions\r\n"));
    setTimeout(() => ws.close({ code: 1000 }), 300);
  });
  await page.goto(`/s/${ENGINE}/${ID}`);
  const failed = page.getByTestId("structured-turn").nth(1);
  await failed.getByRole("button", { name: `Sign in to ${LABEL}` }).click();
  await expect(failed.getByTestId("structured-signin-after")).toContainText("Send your message again");
  expect(posts.map((p) => p.path)).toEqual([
    `/api/agent-accounts/${SOURCE.source}/a-11111111/status`,
    `/api/structured/sessions/${encodeURIComponent(`${ENGINE}:${ID}`)}/stop`,
  ]);
  expect(posts[1].body ?? "").toBe(""); // no confirmation: "nothing runs", rechecked by the worker
});

test("an agent that holds no accounts still offers its setup", async ({ page }) => {
  await setup(page);
  await page.route("**/api/agent-accounts/*/session-account*", (r) =>
    r.fulfill({ status: 404, json: { detail: "this agent does not hold several accounts" } }));
  await page.goto(`/s/${ENGINE}/${ID}`);
  const link = page.getByTestId("structured-turn").nth(1).getByRole("link", { name: `Sign in to ${LABEL}` });
  await expect(link).toHaveAttribute("href", "/settings/agents/setup/new?plugin=" + SOURCE.source);
});

// The waiting copy had already passed verification, so setup once opened it at Enable: its
// sign-in step led to verification, never to a sign-in. Since #2515 the failed turn no longer links
// here, but a `step=signin` link still opens the sign-in panel (#2619: "Sign in to …").
test("setup's sign-in step opens even when the waiting copy is already verified", async ({ page }) => {
  await setup(page);
  const checks = ["binary", "version"];
  const review = {
    id: "r-1", plugin_id: SOURCE.source, source: "bundled", sequence: null, digest: "d".repeat(64),
    recipe_digest: "e".repeat(64), adopted_path: null, adopted_sha256: null, expires_at: 2_000_000_000,
    entry: { manifest: { identity: { id: SOURCE.source, label: LABEL, publisher: "battlelab", version: "2" },
      install: { kind: "npm-prefix" }, signin: { kind: "auth-login" } }, recipe: { artifacts: [] } },
  };
  const verified = { id: "gen-new", review, required_checks: checks,
    verification: { digest: review.digest, checked_at: 1, results: checks.map((check) => ({ check, passed: true, detail: "ok" })) } };
  await page.route("**/api/plugins", (r) => r.fulfill({ json: {
    plugins: [{ id: SOURCE.source, enabled: true, active: "gen-active", candidate: "gen-new",
      generations: [{ ...verified, id: "gen-active" }, verified] }],
    catalog: [], operations: [], feed: { state: "ready", sequence: 1, error: null }, roster_revision: null,
  } }));
  const writes: string[] = [];
  page.on("request", (r) => { if (r.method() !== "GET" && r.url().includes("/api/plugins")) writes.push(r.url()); });
  await page.goto(`/settings/agents/setup/new?plugin=${SOURCE.source}&generation=gen-new&step=signin`);
  await expect(page.getByRole("heading", { name: `Sign in to ${LABEL}`, exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Start sign-in", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: `Finish setting up ${LABEL}` })).toHaveCount(0);
  // Opening it starts nothing: the sign-in begins on the operator's click.
  expect(writes).toEqual([]);
});
