/** A secret shared with a paired instance between two REAL instances, through the pages (#2500 P2).
 *
 *  Nothing is mocked. Two app instances are started by this test and paired through Settings →
 *  Peers. alpha's operator stores a SYNTHETIC secret and shares it with beta from Library →
 *  Variables (the dialog, the warning, the explicit word). beta's operator finds it under Shared
 *  with you, binds it into a project with agent access off, and alpha's sharing panel shows the
 *  copy delivered. alpha revokes it; beta's copy is gone and alpha shows it deleted. The value
 *  appears on neither page at any point.
 *
 *  The mocked spec (secret-shares.spec.ts) covers every state; this one proves the pages and the
 *  two servers agree. */
import { expect, test, type Page } from "@playwright/test";
import { PY_STACK_AVAILABLE } from "./appmode";
import { ACROSS_MS, dumpLogs, twoOperators } from "./federationJourney";
import { startFederationPair, type FederationPair } from "./federationPair";
import { HOOK_TIMEOUT_MS } from "./harness";
import { VARIABLES_PATH } from "../src/lib/routes";

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);
test.skip(!PY_STACK_AVAILABLE, "needs the Python stack (uv)");

const VALUE = "synthetic-shared-token-7a7a-e2e";

let pair: FederationPair;

test.beforeAll(async () => {
  test.setTimeout(HOOK_TIMEOUT_MS);
  pair = await startFederationPair();
});
test.afterAll(async () => {
  await pair?.stop();
});

/** The app's own authenticated write, with the CSRF token it gave this page. */
async function write(page: Page, method: string, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  return page.evaluate(
    async ({ method, path, body }) => {
      const config = (await (await fetch("/api/config")).json()) as { csrf: string };
      const r = await fetch(path, {
        method,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": config.csrf },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    },
    { method, path, body },
  );
}

test("a secret shared with a real peer: delivered, bound with agent access off, revoked and gone", async ({ browser }) => {
  const ops = await twoOperators(browser, pair);
  const { alpha, beta } = ops;
  try {
    // alpha stores a secret (the Variables form is not what this spec is about).
    await alpha.goto(`${pair.a.origin}${VARIABLES_PATH}`);
    const made = await write(alpha, "POST", "/api/variables", { name: "deploy_token", kind: "secret", value: VALUE });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    // beta has a project to bind it into.
    await beta.goto(`${pair.b.origin}${VARIABLES_PATH}`);
    const proj = await write(beta, "POST", "/api/projects", { name: "Atlas", folders: [pair.b.workdir] });
    expect(proj.status, JSON.stringify(proj.body)).toBeLessThan(300);

    // alpha shares it through the page.
    await alpha.reload();
    await alpha.getByRole("button", { name: "Share deploy_token" }).click();
    const dialog = alpha.getByTestId("share-secret-dialog");
    await dialog.getByLabel("Instance").selectOption({ label: "beta" });
    await expect(dialog.getByTestId("share-secret-warning")).toContainText("beta receives the value itself.");
    await dialog.getByRole("checkbox").check();
    await dialog.getByRole("button", { name: "Share secret" }).click();
    await expect(dialog).toHaveCount(0);

    // beta finds it under Shared with you and binds it, agent access off.
    await expect(async () => {
      await beta.reload();
      await expect(beta.getByTestId("rail-shared-with-you")).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: ACROSS_MS });
    await beta.getByTestId("rail-shared-with-you").click();
    const copy = beta.getByTestId("copy-row");
    await expect(copy).toContainText("From alpha");
    await expect(copy).toContainText("LIVE");
    await copy.locator("select").selectOption({ label: "Atlas" });
    await copy.getByLabel("Name in that project").fill("deploy_token");
    await copy.getByRole("button", { name: "Use in project" }).click();
    const binding = copy.getByTestId("copy-binding");
    await expect(binding).toContainText("as deploy_token");
    await expect(binding.getByRole("switch")).toHaveAttribute("aria-checked", "false");

    // alpha's panel: the copy is delivered (acknowledged).
    await alpha.getByRole("button", { name: "Edit deploy_token" }).click();
    const panel = alpha.getByTestId("secret-sharing");
    await expect(async () => {
      await alpha.getByRole("button", { name: "Cancel" }).click();
      await alpha.getByRole("button", { name: "Edit deploy_token" }).click();
      await expect(panel.locator('[data-status="delivered"]')).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: ACROSS_MS });
    for (const page of [alpha, beta]) expect(await page.content()).not.toContain(VALUE);

    // alpha revokes; beta's copy goes, and alpha shows it deleted.
    await panel.locator('[data-status="delivered"]').getByRole("button", { name: "Revoke" }).click();
    await alpha.getByRole("dialog", { name: /Revoke “deploy_token” for beta/ }).getByRole("button", { name: "Revoke" }).click();
    await expect(async () => {
      await beta.reload();
      await expect(beta.getByTestId("rail-shared-with-you")).toHaveCount(0, { timeout: 2_000 });
    }).toPass({ timeout: ACROSS_MS });
    await expect(async () => {
      await alpha.getByRole("button", { name: "Cancel" }).click();
      await alpha.getByRole("button", { name: "Edit deploy_token" }).click();
      await expect(panel.locator('[data-status="deleted"]')).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: ACROSS_MS });
    for (const page of [alpha, beta]) expect(await page.content()).not.toContain(VALUE);
  } catch (e) {
    dumpLogs(pair);
    throw e;
  } finally {
    await ops.close();
  }
});
