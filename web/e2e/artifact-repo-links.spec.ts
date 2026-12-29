/** Deep links to a shared repository item (#2709) in a real browser, desktop and mobile, over a
 *  stateful mock of the federation routes: a link pasted into the address bar opens the item page,
 *  which starts the open itself through the CSRF-protected POST (once), follows the copy and offers
 *  Open; a signed-out paste goes to the sign-in page with the exact path as `next`; and the host's
 *  Copy link for peers writes the receiver's URL (its own fingerprint, the grantee's address). */
import { expect, test, type Page, type Route } from "@playwright/test";

import { artifactRepoPath, peerRepoItemPath } from "../src/lib/routes";
import { CONFIG, commonMocks } from "./mission-directions";
import { mockRoster } from "./roster";
import { TOUCH_FLOOR } from "./touchTarget";

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;
const HOST = "m5tr2kxwq7ahd3ny6bpev4czj2osu7fl";
const REPORTS = "6610-2093-4417-5528";
const LOAD_TEST = "5505-6606-7707-8808";
const LOAD_COPY = "2718-2818-2845-9045";
const REPO_ID = "4821-3307-9154-6602";

type Json = Record<string, unknown>;

const ITEM = {
  item_id: LOAD_TEST,
  title: "Load test, 2k users",
  why: "Nightly load test against staging",
  kind: "site",
  revision: 3,
  files: 4,
  bytes: 2_100_000,
  added_by: "host",
  updated_at: NOW - 7200,
};

async function receiver(page: Page, { signedIn = true } = {}) {
  await commonMocks(page);
  await mockRoster(page);
  await page.route("**/api/config", (r) => r.fulfill({ json: CONFIG }));
  const st = { opens: 0, reads: 0, calls: [] as { method: string; path: string; csrf?: string }[] };
  await page.route(/\/api\/federation\/remote-repos\/.*$/, (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    st.calls.push({ method: req.method(), path, csrf: req.headers()["x-csrf-token"] });
    if (!signedIn) return route.fulfill({ status: 401, json: { detail: "not signed in" } });
    const base = `/api/federation/remote-repos/${HOST}/${REPORTS}/items/${LOAD_TEST}`;
    if (path === `${base}/open` && req.method() === "POST") {
      if (req.headers()["x-csrf-token"] !== CONFIG.csrf)
        return route.fulfill({ status: 403, json: { detail: "csrf" } });
      st.opens += 1;
      return route.fulfill({
        json: { state: "copying", done_bytes: 0, total_bytes: ITEM.bytes, error: null, message: null, artifact_id: null },
      });
    }
    if (path === base && req.method() === "GET") {
      st.reads += 1;
      const view: Json = {
        peer_id: HOST,
        repo_id: REPORTS,
        item_id: LOAD_TEST,
        paired: true,
        peer_name: "Stephan's lab",
        connected: true,
        seen_at: NOW - 10,
        repo: { name: "test-reports", description: "", level: "read", expires_at: NOW + 76 * DAY },
        item: null,
        copy: null,
        kept: null,
      };
      // never mirrored at first; after the open: copying 62 %, then here
      if (st.opens > 0 && st.reads <= 3) {
        view.item = { ...ITEM, here: null };
        view.copy = { state: "copying", done_bytes: 1_302_000, total_bytes: ITEM.bytes, error: null, message: null, artifact_id: null };
      } else if (st.opens > 0) {
        view.item = { ...ITEM, here: { artifact_id: LOAD_COPY, url: `/artifacts/${LOAD_COPY}/` } };
      }
      return route.fulfill({ json: view });
    }
    return route.fulfill({ status: 404, json: { detail: "not mocked" } });
  });
  return st;
}

test("a pasted item link opens the item: one open, the copy followed, then Open", async ({ page }) => {
  const st = await receiver(page);
  await page.goto(peerRepoItemPath(HOST, REPORTS, LOAD_TEST));
  const pageEl = page.getByTestId("peer-item-page");
  await expect(pageEl).toBeVisible();
  await expect(page.getByTestId("peer-item-copying")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Load test, 2k users" })).toBeVisible();
  await expect(page.getByTestId("peer-item-level")).toContainText("Read until");
  const open = page.getByTestId("peer-item-open");
  await expect(open).toHaveAttribute("href", `/artifacts/${LOAD_COPY}/`, { timeout: 15_000 });
  await expect(pageEl).toHaveAttribute("data-state", "ready");
  // the open went through the CSRF-protected POST, once; every GET only read
  expect(st.opens).toBe(1);
  expect(st.calls.filter((c) => c.method === "POST").every((c) => c.csrf === CONFIG.csrf)).toBe(true);
  // a finger can hit it, and nothing scrolls sideways at the phone's width
  const box = await open.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  const sideways = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(sideways).toBeLessThanOrEqual(0);
});

test("a signed-out paste goes to sign in and keeps the exact path", async ({ page }) => {
  await receiver(page, { signedIn: false });
  await page.route(/\/login(\?.*)?$/, (r) =>
    r.fulfill({ contentType: "text/html", body: "<!doctype html><title>Sign in</title><h1>Sign in</h1>" }),
  );
  const target = peerRepoItemPath(HOST, REPORTS, LOAD_TEST);
  await page.goto(target);
  await expect(page).toHaveURL(new RegExp(`/login\\?next=${encodeURIComponent(target).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
});

test("the host's Copy link for peers writes the receiver's URL", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await commonMocks(page);
  await mockRoster(page);
  await page.route("**/api/config", (r) => r.fulfill({ json: CONFIG }));
  const hosted = {
    id: REPO_ID,
    name: "design-assets",
    description: "",
    quota_bytes: 2 * 2 ** 30,
    bytes: 0,
    items: 0,
    created_at: NOW - 3 * DAY,
    updated_at: NOW - DAY,
  };
  await page.route("**/api/repos**", (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === `/api/repos/${REPO_ID}`) return route.fulfill({ json: hosted });
    if (path === `/api/repos/${REPO_ID}/items`)
      return route.fulfill({ json: { items: [], total: 0, next_cursor: null } });
    return route.fulfill({ status: 404, json: { detail: "no" } });
  });
  await page.route(/\/api\/federation(\/.*)?(\?.*)?$/, (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === `/api/federation/repos/${REPO_ID}/access`)
      return route.fulfill({
        json: {
          grants: [
            {
              grant_id: "g1",
              repo_id: REPO_ID,
              peer_id: "b7nd4qzse2vkx6mhp3ytw5caj4ruo2gf",
              peer_name: "Stephan's lab",
              repo_name: "design-assets",
              level: "read",
              expires_at: NOW + 90 * DAY,
              revision: 1,
              state: "live",
              created_at: NOW,
              ended_at: null,
              end_reason: null,
              link_base: "https://lab.example.org/bl",
            },
          ],
          host_peer_id: HOST,
          levels: ["read"],
          default_level: "read",
          default_expires_in: { read: 90 * DAY },
          max_expires_in_by_level: { read: 365 * DAY },
        },
      });
    if (path === "/api/federation") return route.fulfill({ json: { peers: [] } });
    return route.fulfill({ status: 404, json: { detail: "not mocked" } });
  });
  await page.goto(artifactRepoPath(REPO_ID));
  const copy = page.getByTestId("repo-copy-link");
  await expect(copy).toHaveText(/Copy link for Stephan's lab/);
  const box = await copy.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  await copy.click();
  await expect(page.getByRole("status").filter({ hasText: "Link copied" })).toBeVisible();
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text).toBe(`https://lab.example.org/bl/library/artifacts/repositories/from/${HOST}/${REPO_ID}`);
});
