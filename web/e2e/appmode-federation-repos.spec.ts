/** A shared artifact repository read by a paired instance, between two REAL instances, through
 *  the pages (#2347 P2).
 *
 *  Nothing is mocked. alpha hosts `design-assets` with one item, published through the real
 *  publish judge (`federation_instance.py --repo`). The two operators pair through Settings →
 *  Peers. alpha's operator gives beta read access in the Give access dialog; beta's operator finds
 *  the repository under "From paired instances", opens the item (a verified copy over the real
 *  peer channel, into beta's own artifact store) and sees the copy in My artifacts as a copy.
 *  alpha's operator then ends the access: the repository leaves beta's list, the copy stays.
 *
 *  The mocked spec (artifact-repos-peers.spec.ts) covers every state; this one proves the pages
 *  and the two servers agree. */
import { expect, test } from "@playwright/test";
import { PY_STACK_AVAILABLE } from "./appmode";
import { ACROSS_MS, dumpLogs, twoOperators } from "./federationJourney";
import { startFederationPair, type FederationPair } from "./federationPair";
import { HOOK_TIMEOUT_MS } from "./harness";
import { ARTIFACTS_PATH, ARTIFACT_REPOS_PATH } from "../src/lib/routes";

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);
test.skip(!PY_STACK_AVAILABLE, "needs the Python stack (uv)");

const REPO = "design-assets";
const ITEM = "Design tokens";

let pair: FederationPair;

test.beforeAll(async () => {
  test.setTimeout(HOOK_TIMEOUT_MS);
  pair = await startFederationPair({ repo: REPO });
});
test.afterAll(async () => {
  await pair?.stop();
});

test("a repository is given, copied on the other instance, and its access ended", async ({ browser }) => {
  const ops = await twoOperators(browser, pair);
  const { alpha, beta } = ops;
  try {
    // alpha: its repository, nobody has access yet.
    await alpha.goto(`${pair.a.origin}${ARTIFACT_REPOS_PATH}`);
    await alpha.getByRole("link", { name: REPO }).click();
    await expect(alpha.getByTestId("artifact-repo-page")).toBeVisible();
    await expect(alpha.getByTestId("repo-access-none")).toBeVisible();

    // beta sees nothing of it: pairing alone gives nothing.
    await beta.goto(`${pair.b.origin}${ARTIFACT_REPOS_PATH}`);
    await expect(beta.getByTestId("artifact-repos-page")).toBeVisible();
    await expect(beta.getByTestId("repos-from-peers")).toHaveCount(0);

    // alpha gives beta read access through the dialog.
    await alpha.getByTestId("repo-give-access").click();
    const dialog = alpha.getByTestId("repo-access-dialog");
    await expect(dialog.getByRole("combobox")).toHaveValue(/.+/);
    await expect(dialog.getByRole("button", { name: "Read" })).toHaveAttribute("aria-pressed", "true");
    await dialog.getByRole("button", { name: "Give access" }).click();
    await expect(dialog).toHaveCount(0);
    const access = alpha.getByTestId("repo-access");
    await expect(access.getByRole("button", { name: /^End access for / })).toHaveCount(1);

    // beta: the repository arrives over the channel (the hint, else the minute's refresh).
    const fromPeers = beta.getByTestId("repos-from-peers");
    await expect(async () => {
      await beta.reload();
      await expect(fromPeers.getByRole("link", { name: REPO })).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: ACROSS_MS });
    await fromPeers.getByRole("link", { name: REPO }).click();
    await expect(beta.getByTestId("peer-repo-page")).toBeVisible();
    await expect(beta.getByTestId("peer-repo-offline")).toHaveCount(0);

    // Open copies it here first: verified, then a normal private artifact of beta's.
    // No reload: the page reads again on its own, so the host's items arrive by themselves.
    const row = beta.getByRole("listitem").filter({ hasText: ITEM });
    await expect(row).toBeVisible({ timeout: ACROSS_MS });
    await row.getByRole("button", { name: `Copy ${ITEM} here to open it` }).click();
    const opened = row.getByRole("link", { name: `Open ${ITEM} in a new tab` });
    await expect(opened).toBeVisible({ timeout: ACROSS_MS });
    const href = (await opened.getAttribute("href")) ?? "";
    const artifactId = /\/artifacts\/([0-9-]+)\//.exec(href)?.[1];
    expect(artifactId, href).toBeTruthy();
    const copy = await beta.evaluate(async (id) => {
      const r = await fetch(`/api/artifacts/${id}`);
      return (await r.json()) as { provenance: { repo_name: string; item_id: string } | null };
    }, artifactId!);
    expect(copy.provenance?.repo_name).toBe(REPO);

    // My artifacts shows it as a copy, never as a session's.
    await beta.goto(`${pair.b.origin}${ARTIFACTS_PATH}`);
    await expect(beta.getByTestId("artifact-copy-provenance").first()).toContainText(`Copy from ${REPO}`);

    // alpha ends the access; beta's list follows, the copy stays.
    await access.getByRole("button", { name: /^End access for / }).click();
    const confirm = alpha.getByTestId("repo-confirm");
    await confirm.getByRole("button", { name: "End access" }).click();
    await expect(alpha.getByTestId("repo-access-none")).toBeVisible();
    await beta.goto(`${pair.b.origin}${ARTIFACT_REPOS_PATH}`);
    await expect(async () => {
      await beta.reload();
      await expect(beta.getByTestId("artifact-repos-page")).toBeVisible({ timeout: 2_000 });
      await expect(fromPeers.getByRole("link", { name: REPO })).toHaveCount(0, { timeout: 2_000 });
    }).toPass({ timeout: ACROSS_MS });
    const still = await beta.evaluate(async (id) => (await fetch(`/api/artifacts/${id}`)).status, artifactId!);
    expect(still).toBe(200);
  } catch (e) {
    dumpLogs(pair);
    throw e;
  } finally {
    await ops.close();
  }
});
