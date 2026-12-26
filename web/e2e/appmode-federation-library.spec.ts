/** Library items shared between two REAL instances, through the pages (#2128 P2).
 *
 *  Nothing is mocked. Two app instances are started by this test and paired through Settings →
 *  Peers; alpha's Library holds two playbooks whose roles use the same two skills
 *  (`federation_instance.py --library`). alpha's operator shares a playbook from its ⋯ menu; beta's
 *  operator finds it in Playbooks → Shared with me, reviews the first copy and accepts it. alpha
 *  saves a change: beta's copy does not move until beta accepts the reviewed update. Then the two
 *  safety cases: an accept of an update the owner has already replaced writes nothing, and an
 *  accept after the owner revoked the share writes nothing; the copy stays, detached and editable.
 *
 *  The phone test drives beta's side on a phone: the review sheet with Accept on screen, and Stop
 *  syncing, which leaves a usable copy. A second app process on beta's own install (it does not
 *  hold the federation owner lock) shows the lists but cannot accept: tested on that process, not
 *  on the owner.
 *
 *  The one thing done through a route instead of a control is alpha SAVING a playbook (the
 *  playbook editor is not what this spec is about): the page asks the app's real, authenticated
 *  `PUT /api/playbooks/<id>` itself, with the CSRF token the app gave it. The mocked spec
 *  (library-sharing.spec.ts) covers every state; this one proves the pages and the two servers
 *  agree. */
import { devices, expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { PY_STACK_AVAILABLE } from "./appmode";
import { ACROSS_MS, dumpLogs, twoOperators } from "./federationJourney";
import { startFederationPair, type FederationPair } from "./federationPair";
import { HOOK_TIMEOUT_MS } from "./harness";
import { openLinksFullScreen } from "./linkMode";
import { playbookPath } from "../src/lib/routes";
import { settingsPath } from "../src/routes/settingsTabs";

test.describe.configure({ mode: "serial" });
test.setTimeout(420_000);
test.skip(!PY_STACK_AVAILABLE, "needs the Python stack (uv)");

let pair: FederationPair;
let alphaId = "";
let betaId = "";

test.beforeAll(async () => {
  test.setTimeout(HOOK_TIMEOUT_MS);
  pair = await startFederationPair({ library: true, secondB: true });
});
test.afterAll(async () => {
  await pair?.stop();
});

const mirrorOf = (owner: string) => `peer-${alphaId.slice(0, 8).toLowerCase()}-${owner}`;

/** A route the page's own app answers, with its session and CSRF token. */
async function call(page: Page, method: string, path: string, body?: unknown) {
  return page.evaluate(
    async ({ method, path, body }) => {
      const config = (await (await fetch("/api/config")).json()) as { csrf: string };
      const r = await fetch(path, {
        method,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": config.csrf },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let json: unknown = null;
      try {
        json = await r.json();
      } catch {
        /* no body */
      }
      return { status: r.status, json: json as Record<string, unknown> };
    },
    { method, path, body },
  );
}

/** alpha saves its playbook under a new name (the owner's change a peer must review). */
async function rename(page: Page, id: string, name: string) {
  const got = await call(page, "GET", `/api/playbooks/${id}`);
  expect(got.status).toBe(200);
  const files = got.json.files as Record<string, string>;
  const toml = files["playbook.toml"].replace(/^name = ".*"$/m, `name = "${name}"`);
  const put = await call(page, "PUT", `/api/playbooks/${id}`, {
    revision: got.json.revision,
    files: { ...files, "playbook.toml": toml },
  });
  expect(put.status, JSON.stringify(put.json)).toBe(200);
}

/** The name of beta's copy right now, or `null` when it doesn't exist. */
async function copyName(page: Page, id: string): Promise<string | null> {
  const got = await call(page, "GET", `/api/playbooks/${id}`);
  return got.status === 200 ? String(got.json.name) : null;
}

/** beta's shared row for `owner`, read from its own route. */
async function sharedRow(page: Page, owner: string) {
  const got = await call(page, "GET", "/api/federation/library/shared");
  const rows = (got.json.shared ?? []) as Record<string, unknown>[];
  return rows.find((r) => r.owner_item_id === owner);
}

/** Playbooks → Shared with me on `origin`, until the card titled `title` is in `state`. */
async function sharedCard(page: Page, origin: string, title: string, state: string): Promise<Locator> {
  const card = page.getByTestId("shared-card").filter({ hasText: title });
  await expect(async () => {
    await page.goto(`${origin}/library/playbooks?view=shared`);
    await expect(card).toHaveAttribute("data-state", state, { timeout: 5_000 });
  }).toPass({ timeout: ACROSS_MS });
  return card;
}

/** alpha's operator shares `id` with beta through the playbook's ⋯ → Share with a peer…. */
async function shareFromAlpha(alpha: Page, id: string) {
  await alpha.goto(`${pair.a.origin}${playbookPath(id)}`);
  await alpha.getByTestId("library-more").click();
  await alpha.getByTestId("library-share-open").click();
  const dialog = alpha.getByRole("dialog", { name: "Share with a peer" });
  const tile = dialog.getByRole("radiogroup", { name: "Peer" }).getByRole("radio", { name: /beta/ });
  await expect(tile).toContainText("connected");
  await tile.click();
  // The playbook and the two skills its roles use, after the owner's credential scan.
  await expect(dialog.getByTestId("library-share-items").getByRole("listitem")).toHaveCount(3);
  await expect(dialog.getByTestId("library-share-secrets")).toContainText("Known secret values never travel.");
  await dialog.getByTestId("library-share-go").click();
  await expect(dialog.getByTestId("library-share-done")).toContainText("Shared with beta (Use)");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
}

async function contexts(browser: Browser, phone: boolean) {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext(phone ? { ...devices["Pixel 7"] } : {});
  await openLinksFullScreen(ctxA);
  await openLinksFullScreen(ctxB);
  return { ctxA, ctxB, alpha: await ctxA.newPage(), beta: await ctxB.newPage() };
}

test("a shared playbook: reviewed before it lands, an owner save waits for accept, stale and revoked accepts write nothing", async ({
  browser,
}) => {
  const ops = await twoOperators(browser, pair);
  alphaId = ops.alphaId;
  betaId = ops.betaId;
  const { alpha, beta } = ops;
  const copy = mirrorOf("brief-kit");
  try {
    await shareFromAlpha(alpha, "brief-kit");

    // beta: the first copy waits for review; nothing is in beta's library yet.
    let card = await sharedCard(beta, pair.b.origin, "Brief kit", "first");
    expect(await copyName(beta, copy)).toBeNull();
    await card.getByTestId("shared-review").click();
    let sheet = beta.getByRole("dialog", { name: "Review shared update" });
    await expect(sheet.getByTestId("library-review-lead")).toContainText("Nothing is added to your library until you accept.");
    await expect(sheet.getByTestId("library-review-file").first()).toBeVisible();
    await sheet.getByTestId("library-review-accept").click();
    await expect(sheet.getByTestId("library-review-done")).toContainText("Accepted.", { timeout: 30_000 });
    await sheet.getByRole("button", { name: "Done" }).click();
    expect(await copyName(beta, copy)).toBe("Brief kit");
    // The copy's own page says who keeps it in sync, and its primary action is a local copy.
    await beta.goto(`${pair.b.origin}${playbookPath(copy)}`);
    await expect(beta.getByTestId("mirror-note")).toContainText("Shared by alpha");
    await expect(beta.getByRole("button", { name: "Make a local copy" })).toBeVisible();

    // alpha saves: beta stages the update by itself, and its copy does not move before accept.
    await rename(alpha, "brief-kit", "Brief kit two");
    card = await sharedCard(beta, pair.b.origin, "Brief kit", "waiting");
    expect(await copyName(beta, copy)).toBe("Brief kit");
    await card.getByTestId("shared-review").click();
    sheet = beta.getByRole("dialog", { name: "Review shared update" });
    await expect(sheet.getByTestId("library-review-diff")).toContainText("Brief kit two");
    expect(await copyName(beta, copy)).toBe("Brief kit");
    await sheet.getByTestId("library-review-accept").click();
    await expect(sheet.getByTestId("library-review-done")).toContainText("Accepted.", { timeout: 30_000 });
    await sheet.getByRole("button", { name: "Done" }).click();
    expect(await copyName(beta, copy)).toBe("Brief kit two");

    // Stale: beta opens the review of one update; alpha saves again before beta accepts.
    await rename(alpha, "brief-kit", "Brief kit three");
    card = await sharedCard(beta, pair.b.origin, "Brief kit", "waiting");
    await card.getByTestId("shared-review").click();
    sheet = beta.getByRole("dialog", { name: "Review shared update" });
    await expect(sheet.getByTestId("library-review-diff")).toContainText("Brief kit three");
    const seen = String(((await sharedRow(beta, "brief-kit"))?.update as Record<string, unknown>).digest);
    await rename(alpha, "brief-kit", "Brief kit four");
    await expect
      .poll(async () => ((await sharedRow(beta, "brief-kit"))?.update as Record<string, unknown> | null)?.digest, {
        timeout: ACROSS_MS,
      })
      .not.toBe(seen);
    await sheet.getByTestId("library-review-accept").click();
    await expect(sheet.getByTestId("library-review-error")).toContainText("Nothing was written");
    await expect(sheet.getByTestId("library-review-done")).toHaveCount(0);
    expect(await copyName(beta, copy)).toBe("Brief kit two");
    await beta.keyboard.press("Escape");

    // Revoked: beta opens the waiting review; alpha revokes the share in Settings → Peers.
    card = await sharedCard(beta, pair.b.origin, "Brief kit", "waiting");
    await card.getByTestId("shared-review").click();
    sheet = beta.getByRole("dialog", { name: "Review shared update" });
    await expect(sheet.getByTestId("library-review-diff")).toContainText("Brief kit four");
    await alpha.goto(`${pair.a.origin}${settingsPath("peers")}`);
    const lib = alpha.locator(`[data-testid="peer-row"][data-peer="${betaId}"]`).getByTestId("peer-library-shares");
    await lib.getByRole("button", { name: /^Library/ }).click();
    await lib.getByRole("button", { name: "Revoke Brief kit four for beta" }).click();
    const confirm = alpha.getByRole("dialog", { name: "Revoke “Brief kit four” for beta?" });
    await expect(confirm).toContainText("Nothing is deleted on either side.");
    await confirm.getByRole("button", { name: "Revoke", exact: true }).click();
    await expect(lib.getByTestId("peer-library-counts")).toContainText("0 shared");
    await expect.poll(async () => (await sharedRow(beta, "brief-kit"))?.state, { timeout: ACROSS_MS }).toBe("detached");
    await sheet.getByTestId("library-review-accept").click();
    await expect(sheet.getByTestId("library-review-error")).toContainText("Nothing was written");
    expect(await copyName(beta, copy)).toBe("Brief kit two");
    await beta.keyboard.press("Escape");

    // The copy stays, detached and usable: an ordinary playbook beta can edit.
    await sharedCard(beta, pair.b.origin, "Brief kit", "detached");
    await beta.goto(`${pair.b.origin}${playbookPath(copy)}`);
    await expect(beta.getByRole("link", { name: "Edit playbook" })).toBeVisible();
    await expect(beta.getByTestId("mirror-note")).toHaveCount(0);
  } catch (e) {
    dumpLogs(pair);
    throw e;
  } finally {
    await ops.close();
  }
});

test("on a phone: the non-owner process can't accept, the owner process accepts, and Stop syncing keeps the copy", async ({
  browser,
}) => {
  test.skip(!alphaId, "needs the paired instances of the test before it");
  const { ctxA, ctxB, alpha, beta } = await contexts(browser, true);
  const copy = mirrorOf("field-kit");
  try {
    await shareFromAlpha(alpha, "field-kit");

    // The second process on beta's install: it lists the share but does not serve federation.
    const other = await ctxB.newPage();
    const waitingThere = await sharedCard(other, pair.b2!.origin, "Field kit", "first");
    await waitingThere.getByTestId("shared-review").click();
    const there = other.getByRole("dialog", { name: "Review shared update" });
    await expect(there.getByTestId("library-review-not-owner")).toBeVisible();
    await expect(there.getByTestId("library-review-accept")).toBeDisabled();
    await other.goto(`${pair.b2!.origin}${settingsPath("peers")}`);
    const lists = other.locator(`[data-testid="peer-row"][data-peer="${alphaId}"]`).getByTestId("peer-library-shares");
    await expect(lists.getByTestId("peer-library-not-owner")).toBeVisible();
    await expect(lists.getByTestId("peer-library-review")).toHaveCount(0);
    await other.close();

    // The owner process, on a phone: the sheet keeps Accept on screen.
    const card = await sharedCard(beta, pair.b.origin, "Field kit", "first");
    await card.getByTestId("shared-review").click();
    const sheet = beta.getByRole("dialog", { name: "Review shared update" });
    const accept = sheet.getByTestId("library-review-accept");
    await expect(accept).toBeInViewport();
    await accept.click();
    await expect(sheet.getByTestId("library-review-done")).toContainText("Accepted.", { timeout: 30_000 });
    await sheet.getByRole("button", { name: "Done" }).click();
    const synced = await sharedCard(beta, pair.b.origin, "Field kit", "in_sync");
    const local = String((await sharedRow(beta, "field-kit"))?.local_id);
    expect(local).toBe(copy);

    // Stop syncing (confirmed): the copy stays as an ordinary playbook.
    await synced.getByTestId("shared-more").click();
    await beta.getByTestId("shared-stop").click();
    const confirm = beta.getByRole("dialog", { name: "Stop syncing “Field kit”?" });
    await confirm.getByRole("button", { name: "Stop syncing" }).click();
    await sharedCard(beta, pair.b.origin, "Field kit", "detached");
    expect(await copyName(beta, local)).toBe("Field kit");
    await beta.goto(`${pair.b.origin}${playbookPath(local)}`);
    await expect(beta.getByRole("link", { name: "Edit playbook" })).toBeVisible();
  } catch (e) {
    dumpLogs(pair);
    throw e;
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});
