/** Shared artifact repositories between paired instances (#2347 P2) in a real browser, desktop and
 *  mobile, over a stateful mock of `/api/repos`, `/api/artifacts` and the federation repository
 *  routes: Give access through its dialog (the POST body asserted), End access behind a confirm,
 *  the From paired instances list with HOST OFFLINE, a peer's repository where Open copies an item
 *  here (copying NN% → Open) and a failed copy shows the server's words and Try again, a copy in
 *  My artifacts reading as a copy with no public share, Settings → Peers' repositories line, and
 *  the 44 px floor with no sideways scroll at ≤800px. */
import { expect, test, type Page, type Route } from "@playwright/test";

import {
  ARTIFACTS_PATH,
  ARTIFACT_REPOS_PATH,
  artifactPath,
  artifactRepoPath,
  peerRepoPath,
} from "../src/lib/routes";
import { settingsPath } from "../src/routes/settingsTabs";
import { CONFIG, commonMocks } from "./mission-directions";
import { mockRoster } from "./roster";
import { TOUCH_FLOOR } from "./touchTarget";
import { animationsSettled } from "./nightjarShell";

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;
const QUOTA = 2 * 2 ** 30;
const REPO_ID = "4821-3307-9154-6602";
const LAB = "m5tr2kxwq7ahd3ny6bpev4czj2osu7fl";
const OFFICE = "b7nd4qzse2vkx6mhp3ytw5caj4ruo2gf";
const REPORTS = "6610-2093-4417-5528";
const BRAND = "7731-4402-8815-2209";
const SUMMARY = "1101-2202-3303-4404";
const LOAD_TEST = "5505-6606-7707-8808";
const AUDIT = "9909-1001-2002-3003";
const COPIED = "3141-5926-5358-9793";
const LOAD_COPY = "2718-2818-2845-9045";
const OFFICE_GRANT = "g7Jx9aBcDeFgHiJkLmNoPq";
const NEW_GRANT = "h8Ky0bCdEfGhIjKlMnOpQr";
const CHECKSUM =
  "A file did not match its checksum, so nothing was stored. Try again; if it keeps failing, ask the host's operator to check the item.";

type Json = Record<string, unknown>;
interface State {
  grants: Json[];
  items: Json[];
  calls: { method: string; path: string; body: unknown }[];
  polls: number;
  /** Detail reads still to fail with a 500, counted from the next Open. */
  failReads: number;
  failAfterOpen: number;
  /** Detail reads still to answer with no items (a stale mirror the server refreshes behind). */
  emptyReads: number;
}

const peer = (peer_id: string, name: string, over: Json = {}): Json => ({
  peer_id,
  name,
  state: "trusted",
  connected: true,
  refused: false,
  reachable_by: ["direct"],
  created_at: NOW - 9 * DAY,
  last_seen_at: NOW - 10,
  revision: 1,
  ...over,
});
const PEERS = [peer(LAB, "Stephan's lab"), peer(OFFICE, "Office box", { connected: false })];

const HOSTED = {
  id: REPO_ID,
  name: "design-assets",
  description: "Files several BattleLabs use",
  quota_bytes: QUOTA,
  bytes: 0,
  items: 0,
  created_at: NOW - 3 * DAY,
  updated_at: NOW - DAY,
};

const grant = (grant_id: string, peer_id: string, peer_name: string, expires_in: number): Json => ({
  grant_id,
  repo_id: REPO_ID,
  peer_id,
  peer_name,
  repo_name: "design-assets",
  level: "read",
  expires_at: NOW + expires_in,
  revision: 1,
  state: "live",
  created_at: NOW,
  ended_at: null,
  end_reason: null,
});

const remote = (over: Json): Json => ({
  peer_id: LAB,
  peer_name: "Stephan's lab",
  connected: true,
  repo_id: REPORTS,
  name: "test-reports",
  description: "Nightly and load test reports",
  level: "read",
  expires_at: NOW + 76 * DAY,
  revision: 2,
  items: 3,
  bytes: 33_000_000,
  quota_bytes: QUOTA,
  updated_at: NOW - 600,
  seen_at: NOW - 30,
  items_seen_at: NOW - 30,
  ...over,
});
const REMOTES = [
  remote({}),
  remote({
    peer_id: OFFICE,
    peer_name: "Office box",
    connected: false,
    repo_id: BRAND,
    name: "brand-kit",
    description: "",
    items: 3,
    seen_at: NOW - 2 * 3600,
  }),
];

const item = (item_id: string, title: string, over: Json = {}): Json => ({
  item_id,
  title,
  why: "",
  kind: "file",
  revision: 1,
  files: 1,
  bytes: 48_000,
  added_by: "host",
  updated_at: NOW - 3600,
  here: null,
  copy: null,
  ...over,
});
const copyView = (over: Json): Json => ({
  state: "copying",
  done_bytes: 0,
  total_bytes: 31_000_000,
  error: null,
  message: null,
  artifact_id: null,
  ...over,
});

/** A copy from Stephan's lab, as My artifacts lists it (#2347 P2). */
const IMPORTED = {
  id: COPIED,
  title: "Nightly e2e summary",
  why: "The nightly run",
  kind: "file",
  revision: 1,
  created_at: NOW - 900,
  updated_at: NOW - 900,
  origin: { engine: "peer", session_key: `peer:${LAB}`, cwd: "", project_id: null, mission_id: null },
  visibility: "private",
  url: `/artifacts/${COPIED}/`,
  public_url: null,
  public_since: null,
  public_has_password: false,
  public_expires_at: null,
  public_expired: false,
  public_header: true,
  files: 1,
  bytes: 48_000,
  entry: "summary.md",
  provenance: { kind: "peer", peer_id: LAB, repo_id: REPORTS, repo_name: "test-reports", item_id: SUMMARY, rev: 12 },
};

async function mock(page: Page): Promise<State> {
  await commonMocks(page);
  await mockRoster(page);
  await page.route("**/api/config", (r) => r.fulfill({ json: CONFIG }));
  await page.route(/\/api\/projects($|\?)/, (r) => r.fulfill({ json: { projects: [] } }));
  await page.route(/\/api\/missions($|\?)/, (r) =>
    r.fulfill({
      json: { missions: [], total: 0, limit: 200, offset: 0, facets: { projects: [], states: [] } },
    }),
  );
  const st: State = {
    failReads: 0,
    failAfterOpen: 0,
    emptyReads: 0,
    grants: [grant(OFFICE_GRANT, OFFICE, "Office box", 16 * DAY)],
    items: [
      item(SUMMARY, "Nightly e2e summary", {
        revision: 12,
        here: { artifact_id: COPIED, url: `/artifacts/${COPIED}/` },
      }),
      item(LOAD_TEST, "Load test, 2k users", { kind: "site", bytes: 31_000_000, added_by: "you" }),
      item(AUDIT, "Supplier audit", {
        added_by: "another instance",
        copy: copyView({ state: "failed", error: "checksum", message: CHECKSUM }),
      }),
    ],
    calls: [],
    polls: 0,
  };
  await page.route("**/api/artifacts**", (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/artifacts")
      return route.fulfill({ json: { items: [IMPORTED], total: 1, next_cursor: null } });
    if (path === "/api/artifacts/settings")
      return route.fulfill({
        json: {
          enabled: true,
          artifacts: 1,
          public: 0,
          bytes: 48_000,
          caps: { revision_bytes: 209_715_200, revision_files: 2000, revisions: 20, total_bytes: 5 * QUOTA },
        },
      });
    if (path === `/api/artifacts/${COPIED}`)
      return route.fulfill({
        json: {
          ...IMPORTED,
          revisions: [{ n: 1, created_at: NOW - 900, files: 1, bytes: 48_000 }],
          files: [{ path: "summary.md", size: 48_000, type: "text/markdown" }],
        },
      });
    return route.fulfill({ status: 404, json: { detail: "no such artifact" } });
  });
  await page.route("**/api/repos**", (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/repos")
      return route.fulfill({ json: { repositories: [HOSTED], quota_default: QUOTA } });
    if (path === `/api/repos/${REPO_ID}`) return route.fulfill({ json: HOSTED });
    if (path === `/api/repos/${REPO_ID}/items`)
      return route.fulfill({ json: { items: [], total: 0, next_cursor: null } });
    return route.fulfill({ status: 404, json: { detail: "There is no such repository." } });
  });
  const access = (repoId: string | null) => ({
    grants: st.grants.filter((g) => !repoId || g.repo_id === repoId),
    levels: ["read"],
    default_level: "read",
    default_expires_in: { read: 90 * DAY },
    max_expires_in_by_level: { read: 365 * DAY },
  });
  await page.route(/\/api\/federation(\/.*)?(\?.*)?$/, (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    const body = req.postData() ? JSON.parse(req.postData()!) : null;
    st.calls.push({ method, path, body });
    if (method !== "GET" && req.headers()["x-csrf-token"] !== CONFIG.csrf)
      return route.fulfill({ status: 403, json: { detail: "csrf" } });
    if (path === "/api/federation")
      return route.fulfill({
        json: {
          owner: true,
          self: { peer_id: "s".repeat(32), name: "this box", reachable_by: ["direct"] },
          peers: PEERS,
          invites: [],
          pairings: [],
        },
      });
    if (path === "/api/federation/repo-access") return route.fulfill({ json: access(null) });
    if (path === `/api/federation/repos/${REPO_ID}/access`) {
      if (method === "POST") {
        const name = PEERS.find((p) => p.peer_id === body.peer_id)?.name as string;
        const g = grant(NEW_GRANT, body.peer_id, name, body.expires_in);
        st.grants.push(g);
        return route.fulfill({ status: 201, json: { grant: g } });
      }
      return route.fulfill({ json: access(REPO_ID) });
    }
    const end = path.match(/^\/api\/federation\/repo-access\/([^/]+)\/revoke$/);
    if (end && method === "POST") {
      const g = st.grants.find((x) => x.grant_id === end[1]);
      st.grants = st.grants.filter((x) => x !== g);
      return route.fulfill({ json: { grant: { ...g, state: "revoked" } } });
    }
    if (path === "/api/federation/remote-repos")
      return route.fulfill({ json: { repositories: REMOTES } });
    const open = path.match(/^\/api\/federation\/remote-repos\/([^/]+)\/([^/]+)\/items\/([^/]+)\/open$/);
    if (open && method === "POST") {
      const it = st.items.find((i) => i.item_id === open[3])!;
      it.copy = copyView({});
      st.polls = 0;
      st.failReads = st.failAfterOpen;
      return route.fulfill({ json: it.copy });
    }
    const detail = path.match(/^\/api\/federation\/remote-repos\/([^/]+)\/([^/]+)$/);
    if (detail) {
      const r = REMOTES.find((x) => x.peer_id === detail[1] && x.repo_id === detail[2]);
      if (!r)
        return route.fulfill({
          status: 404,
          json: { detail: "this repository is not shared with this instance" },
        });
      if (st.failReads > 0) {
        st.failReads -= 1;
        return route.fulfill({ status: 500, json: { detail: "the read failed" } });
      }
      if (st.emptyReads > 0) {
        st.emptyReads -= 1;
        return route.fulfill({ json: { ...r, items: [] } });
      }
      // A copy in flight moves on each read: 62 %, then done (its `here` appears).
      for (const it of st.items) {
        const c = it.copy as Json | null;
        if (it.item_id !== LOAD_TEST || c?.state !== "copying") continue;
        st.polls += 1;
        if (st.polls === 1) it.copy = { ...c, done_bytes: 19_220_000 };
        else if (st.polls >= 2) {
          it.copy = { ...c, state: "done", done_bytes: 31_000_000, artifact_id: LOAD_COPY };
          it.here = { artifact_id: LOAD_COPY, url: `/artifacts/${LOAD_COPY}/` };
        }
      }
      return route.fulfill({ json: { ...r, items: r.repo_id === REPORTS ? st.items : [] } });
    }
    return route.fulfill({ status: 404, json: { detail: "not mocked" } });
  });
  // The copy's hosted bytes, in the new tab Open makes (so on the context).
  await page.context().route(/\/artifacts\/[0-9-]+(@\d+)?\/.*$/, (r) =>
    r.fulfill({
      contentType: "text/html",
      headers: { "Content-Security-Policy": "sandbox allow-scripts" },
      body: "<!doctype html><title>Copy</title><h1>A copy here</h1>",
    }),
  );
  return st;
}

test("give access through the dialog, then end it behind a confirm", async ({ page }) => {
  const st = await mock(page);
  await page.goto(ARTIFACT_REPOS_PATH);
  const hosted = page.locator(`[data-repo='${REPO_ID}']`);
  await expect(hosted).toContainText("0 items · 0 B of 2 GB · shared with 1 instance");

  await hosted.getByRole("link", { name: "design-assets" }).click();
  const section = page.getByTestId("repo-access");
  await expect(section.getByRole("heading", { name: "Who has access" })).toBeVisible();
  const office = section.locator(`[data-grant='${OFFICE_GRANT}']`);
  await expect(office).toContainText("Office box");
  await expect(office).toContainText("Read");
  await expect(office).toContainText("until");

  // Give access…: the instance already in the list cannot be picked again; Read is the only
  // level; 90 days is preselected, 30 days chosen.
  await page.getByTestId("repo-give-access").click();
  const dialog = page.getByTestId("repo-access-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Give a paired instance access to “design-assets”");
  const instance = dialog.getByLabel("Instance");
  await expect(instance).toHaveValue(LAB);
  await expect(instance.locator(`option[value='${OFFICE}']`)).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Read" })).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByRole("button", { name: "Contribute" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "90 days" })).toHaveAttribute("aria-pressed", "true");
  await expect(dialog).toContainText(
    "They can copy every item in this repository, including the ones added later.",
  );
  await dialog.getByRole("button", { name: "30 days" }).click();
  await expect(dialog.getByRole("button", { name: "30 days" })).toHaveAttribute("aria-pressed", "true");
  await dialog.getByRole("button", { name: "Give access" }).click();
  await expect(dialog).toHaveCount(0);
  expect(
    st.calls.find((c) => c.method === "POST" && c.path === `/api/federation/repos/${REPO_ID}/access`)
      ?.body,
  ).toEqual({ peer_id: LAB, level: "read", expires_in: 30 * DAY });
  await expect(page.getByRole("status")).toContainText("Stephan's lab may read design-assets until");
  await expect(section.locator(`[data-grant='${NEW_GRANT}']`)).toContainText("Stephan's lab");

  // End access, behind a confirm (focus starts on Cancel).
  await office.getByRole("button", { name: "End access for Office box" }).click();
  const confirm = page.getByTestId("repo-confirm");
  await expect(confirm).toContainText("End Office box’s access to design-assets?");
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
  await confirm.getByRole("button", { name: "End access" }).click();
  await expect(office).toHaveCount(0);
  expect(
    st.calls.some(
      (c) => c.method === "POST" && c.path === `/api/federation/repo-access/${OFFICE_GRANT}/revoke`,
    ),
  ).toBe(true);
  await expect(page.getByRole("status")).toContainText("Office box can no longer read design-assets");
});

test("From paired instances: connected and HOST OFFLINE rows, each opening its repository", async ({
  page,
}) => {
  await mock(page);
  await page.goto(ARTIFACT_REPOS_PATH);
  const list = page.getByTestId("repos-from-peers");
  await expect(page.getByRole("heading", { name: "From paired instances" })).toBeVisible();
  const reports = list.locator(`[data-remote-repo='${REPORTS}']`);
  await expect(reports).toContainText("Read");
  await expect(reports).toContainText("hosted by Stephan's lab · connected · 3 items · access until");
  await expect(reports).not.toContainText("Host offline");
  const brand = list.locator(`[data-remote-repo='${BRAND}']`);
  await expect(brand.getByText("Host offline")).toBeVisible();
  await expect(brand).toContainText("hosted by Office box · last seen 2 h ago · showing the list from");

  await brand.getByRole("link", { name: "brand-kit" }).click();
  await expect(page).toHaveURL(new RegExp(`${peerRepoPath(OFFICE, BRAND)}$`));
  await expect(page.getByTestId("peer-repo-offline")).toContainText("Office box is not connected");
  await expect(page.getByTestId("peer-repo-empty")).toBeVisible();
});

test("a peer's repository: Open copies an item here, a failed copy says why and tries again", async ({
  page,
  context,
}) => {
  const st = await mock(page);
  await page.goto(peerRepoPath(LAB, REPORTS));
  await expect(page.getByRole("heading", { name: "test-reports" })).toBeVisible();
  await expect(page.getByTestId("peer-repo-terms")).toContainText(
    "Hosted by Stephan's lab. You may read it until",
  );
  await expect(page.getByTestId("peer-repo-untrusted")).toContainText(
    "Files from another instance are untrusted.",
  );
  await expect(page.getByTestId("peer-repo-offline")).toHaveCount(0);

  const visibleHere = (id: string, text: string) =>
    page.locator(`[data-item='${id}']`).getByText(text, { exact: true }).filter({ visible: true });

  // Already copied: the copy's own link, in a new tab.
  const summary = page.locator(`[data-item='${SUMMARY}']`);
  await expect(visibleHere(SUMMARY, "copied r12")).toBeVisible();
  await expect(summary).toContainText("Stephan's lab");
  const [tab] = await Promise.all([
    context.waitForEvent("page"),
    summary.getByRole("link", { name: "Open Nightly e2e summary in a new tab" }).click(),
  ]);
  await tab.waitForLoadState();
  expect(new URL(tab.url()).pathname).toBe(`/artifacts/${COPIED}/`);
  await tab.close();

  // Not copied yet: Open copies it here, the page polls (copying 62%), then offers Open.
  const load = page.locator(`[data-item='${LOAD_TEST}']`);
  await expect(load).toContainText("this BattleLab");
  await expect(visibleHere(LOAD_TEST, "not copied")).toBeVisible();
  await load.getByRole("button", { name: "Copy Load test, 2k users here to open it" }).click();
  await expect(visibleHere(LOAD_TEST, "copying 62%")).toBeVisible();
  await expect(load.getByRole("link", { name: "Open Load test, 2k users in a new tab" })).toHaveAttribute(
    "href",
    `/artifacts/${LOAD_COPY}/`,
  );
  await expect(visibleHere(LOAD_TEST, "copied r1")).toBeVisible();
  expect(
    st.calls.some(
      (c) =>
        c.method === "POST" &&
        c.path === `/api/federation/remote-repos/${LAB}/${REPORTS}/items/${LOAD_TEST}/open`,
    ),
  ).toBe(true);

  // A failed copy: COPY FAILED, the server's words, and Try again (which starts a new copy).
  const audit = page.locator(`[data-item='${AUDIT}']`);
  await expect(audit).toContainText("another instance");
  await expect(visibleHere(AUDIT, "Copy failed")).toBeVisible();
  await expect(audit.getByTestId("copy-failed-message")).toHaveText(CHECKSUM);
  await audit.getByRole("button", { name: "Try copying Supplier audit again" }).click();
  await expect(audit.getByTestId("copy-failed-message")).toHaveCount(0);
  await expect(visibleHere(AUDIT, "copying 0%")).toBeVisible();
  expect(
    st.calls.filter((c) => c.method === "POST" && c.path.endsWith(`/items/${AUDIT}/open`)).length,
  ).toBe(1);
});

test("a copy whose first read after Open fails is still followed to its end", async ({ page }) => {
  const st = await mock(page);
  st.failAfterOpen = 1;
  await page.goto(peerRepoPath(LAB, REPORTS));
  const load = page.locator(`[data-item='${LOAD_TEST}']`);
  await expect(
    load.getByText("not copied", { exact: true }).filter({ visible: true }),
  ).toBeVisible();
  await load.getByRole("button", { name: "Copy Load test, 2k users here to open it" }).click();
  // The read right after Open fails; the page still knows a copy is running and reads again.
  await expect(load.getByRole("link", { name: "Open Load test, 2k users in a new tab" })).toHaveAttribute(
    "href",
    `/artifacts/${LOAD_COPY}/`,
    { timeout: 15_000 },
  );
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a repository first read empty fills in by itself, without a reload", async ({ page }) => {
  const st = await mock(page);
  st.emptyReads = 1;
  await page.goto(peerRepoPath(LAB, REPORTS));
  await expect(page.getByRole("heading", { name: "test-reports" })).toBeVisible();
  await expect(page.locator(`[data-item='${LOAD_TEST}']`)).toHaveCount(0);
  await expect(page.locator(`[data-item='${LOAD_TEST}']`)).toBeVisible({ timeout: 8_000 });
});

test("a copy in My artifacts reads as a copy, with no public share", async ({ page }) => {
  await mock(page);
  await page.goto(ARTIFACTS_PATH);
  const row = page.locator(`[data-artifact='${COPIED}']`);
  const prov = row.getByTestId("artifact-copy-provenance");
  await expect(prov).toContainText("Copy from test-reports");
  await expect(prov).toContainText("hosted by Stephan's lab · r12");
  await expect(row).not.toContainText(`peer:${LAB}`);
  await expect(row.getByText("peer", { exact: true })).toHaveCount(0);

  await page.goto(artifactPath(COPIED));
  await expect(page.getByRole("heading", { name: "Nightly e2e summary" })).toBeVisible();
  await expect(page.getByTestId("artifact-share")).toHaveCount(0);
  await expect(page.getByTestId("artifact-copy-no-share")).toContainText(
    "BattleLab doesn't share copies from another instance's repository publicly; the files belong to that instance's operator.",
  );
  await expect(page.getByTestId("artifact-copy-provenance").filter({ visible: true })).toContainText(
    "hosted by Stephan's lab · r12",
  );
});

test("Settings → Peers names the repositories shared each way", async ({ page }) => {
  await mock(page);
  await page.goto(settingsPath("peers"));
  await expect(page.locator(`[data-testid='peer-row'][data-peer='${LAB}'] [data-testid='peer-repos']`)).toHaveText(
    "Repositories: they share test-reports with you",
  );
  await expect(
    page.locator(`[data-testid='peer-row'][data-peer='${OFFICE}'] [data-testid='peer-repos']`),
  ).toHaveText("Repositories: you share design-assets (read) · they share brand-kit with you");
});

test("every peer-repository control holds the 44 px floor at ≤800px, with no sideways scroll", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mock(page);
  const short: string[] = [];
  const measure = async (scope: string) => {
    await animationsSettled(page);
    const boxes = await page.locator(scope).evaluateAll((els) =>
      els
        .filter((el) => (el as HTMLElement).offsetParent !== null)
        .map((el) => ({
          name: el.getAttribute("aria-label") || el.textContent?.trim().slice(0, 30) || el.tagName,
          h: el.getBoundingClientRect().height,
        })),
    );
    for (const b of boxes) if (b.h < TOUCH_FLOOR) short.push(`${scope}: ${b.name} ${b.h}px`);
    return boxes.length;
  };
  const noSideways = async (testId: string) =>
    expect(
      await page.getByTestId(testId).evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(0);

  await page.goto(ARTIFACT_REPOS_PATH);
  await expect(page.locator(`[data-remote-repo='${BRAND}']`)).toBeVisible();
  expect(
    await measure("[data-testid='artifact-repos-page'] :is(button, a[href], [role='tab'])"),
  ).toBeGreaterThanOrEqual(5);
  await noSideways("artifact-repos-page");

  await page.goto(artifactRepoPath(REPO_ID));
  await expect(page.getByTestId("repo-access")).toBeVisible();
  expect(await measure("[data-testid='repo-access'] :is(button, a[href])")).toBeGreaterThanOrEqual(2);
  await noSideways("artifact-repo-page");
  await page.getByTestId("repo-give-access").click();
  await expect(page.getByTestId("repo-access-dialog")).toBeVisible();
  await expect(page.getByTestId("repo-access-dialog").getByLabel("Instance")).toBeVisible();
  expect(
    await measure("[data-testid='repo-access-dialog'] :is(button, select)"),
  ).toBeGreaterThanOrEqual(6);
  await page.keyboard.press("Escape");

  await page.goto(peerRepoPath(LAB, REPORTS));
  await expect(page.locator("[data-item]")).toHaveCount(3);
  expect(
    await measure("[data-testid='peer-repo-page'] :is(button, a[href])"),
  ).toBeGreaterThanOrEqual(4);
  await noSideways("peer-repo-page");
  expect(short).toEqual([]);
});
