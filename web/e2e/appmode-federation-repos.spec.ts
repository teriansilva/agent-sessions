/** A shared artifact repository read by a paired instance, then added to by it, between two REAL
 *  instances, through the pages (#2347 P2, P3).
 *
 *  Nothing is mocked. alpha hosts `design-assets` with one item, published through the real
 *  publish judge (`federation_instance.py --repo`); beta has one artifact of its own
 *  (`--artifact`). The two operators pair through Settings → Peers, once, for both tests (serial).
 *
 *  1. alpha's operator gives beta read access in the Give access dialog; beta's operator finds the
 *     repository under "From paired instances", opens the item (a verified copy over the real peer
 *     channel, into beta's own artifact store) and sees the copy in My artifacts as a copy. alpha's
 *     operator then ends the access: the repository leaves beta's list, the copy stays.
 *  2. alpha's operator gives beta Contribute; beta's operator adds its own artifact with "Add one
 *     of my artifacts…" (the copy from test 1 is not offered), watches the offer to "added", and
 *     alpha's repository page then lists the new item, added by beta, "· peer".
 *
 *  The mocked specs (artifact-repos-peers.spec.ts, artifact-repos-contribute.spec.ts) cover every
 *  state; this one proves the pages and the two servers agree. */
import { expect, test } from "@playwright/test";
import { PY_STACK_AVAILABLE } from "./appmode";
import { ACROSS_MS, dumpLogs, twoOperators, type Operators } from "./federationJourney";
import { startFederationPair, type FederationPair } from "./federationPair";
import { HOOK_TIMEOUT_MS } from "./harness";
import { ARTIFACTS_PATH, ARTIFACT_REPOS_PATH } from "../src/lib/routes";

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);
test.skip(!PY_STACK_AVAILABLE, "needs the Python stack (uv)");

const REPO = "design-assets";
const ITEM = "Design tokens";
const OWN = "Release notes 0.21";

let pair: FederationPair;
// Paired once, for both tests: the contexts live on the worker's browser until afterAll.
let ops: Operators | undefined;

test.beforeAll(async () => {
  test.setTimeout(HOOK_TIMEOUT_MS);
  pair = await startFederationPair({ repo: REPO, artifact: OWN });
});
test.afterAll(async () => {
  await ops?.close();
  await pair?.stop();
});

test("a repository is given, copied on the other instance, and its access ended", async ({ browser }) => {
  ops = await twoOperators(browser, pair);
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
    // Given (#2709): the dialog stays on the link for beta until Done.
    const given = dialog.getByTestId("repo-access-given");
    await expect(given).toBeVisible();
    await expect(given).toContainText("/library/artifacts/repositories/from/");
    await dialog.getByRole("button", { name: "Done" }).click();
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
  }
});

test("beta, given Contribute, adds one of its own artifacts; alpha lists it as added by beta", async () => {
  test.skip(!ops, "needs the pair the first test made");
  const { alpha, beta } = ops!;
  try {
    // alpha gives beta Contribute: 30 days preselected, the storage warning shown.
    await alpha.goto(`${pair.a.origin}${ARTIFACT_REPOS_PATH}`);
    await alpha.getByRole("link", { name: REPO }).click();
    await expect(alpha.getByTestId("repo-access-none")).toBeVisible();
    await alpha.getByTestId("repo-give-access").click();
    const dialog = alpha.getByTestId("repo-access-dialog");
    await expect(dialog.getByRole("combobox")).toHaveValue(/.+/);
    await dialog.getByRole("button", { name: "Contribute", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "30 days" })).toHaveAttribute("aria-pressed", "true");
    await expect(dialog.getByTestId("repo-access-warning")).toContainText(
      "Their additions use this repository's storage:",
    );
    await dialog.getByRole("button", { name: "Give access" }).click();
    await expect(dialog.getByTestId("repo-access-given")).toBeVisible();
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(dialog).toHaveCount(0);
    const access = alpha.getByTestId("repo-access");
    await expect(access.getByTestId("repo-access-level")).toHaveText("Contribute");

    // beta: the repository arrives with Contribute, and the page offers to add to it.
    await beta.goto(`${pair.b.origin}${ARTIFACT_REPOS_PATH}`);
    const fromPeers = beta.getByTestId("repos-from-peers");
    await expect(async () => {
      await beta.reload();
      await expect(fromPeers.getByRole("link", { name: REPO })).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: ACROSS_MS });
    await fromPeers.getByRole("link", { name: REPO }).click();
    const add = beta.getByTestId("peer-repo-offer");
    await expect(async () => {
      await beta.reload();
      await expect(add).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: ACROSS_MS });

    // Add one of my artifacts: beta's own is listed, the copy from the first test is not.
    await add.click();
    const offer = beta.getByTestId("repo-offer-dialog");
    const list = offer.getByTestId("repo-offer-list");
    await expect(list.getByText(OWN, { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(list.getByText(ITEM, { exact: true })).toHaveCount(0);
    await list.getByText(OWN, { exact: true }).click();
    await expect(offer.getByLabel("Add as")).toHaveValue("");
    await offer.getByRole("button", { name: "Add to repository" }).click();
    await expect(offer).toHaveCount(0);

    // The host pulls the files, checks them and stores the item: the offer reads "added".
    const mine = beta.getByTestId("peer-repo-offers").getByRole("listitem").filter({ hasText: OWN });
    await expect(mine.getByText("added", { exact: true }).filter({ visible: true })).toBeVisible({
      timeout: ACROSS_MS,
    });
    await expect(mine.getByTestId("offer-outcome")).toHaveText("Added as a new item, r1.");

    // alpha: the new item, added by beta (a peer), beside its own.
    const row = alpha.getByRole("listitem").filter({ hasText: OWN });
    await expect(async () => {
      await alpha.reload();
      await expect(row).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: ACROSS_MS });
    await expect(row).toContainText(/beta\s*· peer/);
  } catch (e) {
    dumpLogs(pair);
    throw e;
  }
});
