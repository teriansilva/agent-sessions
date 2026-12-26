/** Contribute to a shared artifact repository (#2347 P3) in a real browser, desktop and mobile, over
 *  a stateful mock of `/api/repos`, `/api/artifacts` and the federation repository routes.
 *
 *  Host side: Give access with Contribute (7 / 30 / 90 days, 30 preselected, the storage warning;
 *  Read's own choices back when switching; the POST body asserted), Change level (the PATCH body),
 *  and items a paired instance added reading "<its name> · peer". Receiver side: "Add one of my
 *  artifacts…" (a copy from another instance is not offered; the POST body asserted), the offer
 *  moving sending → receiving → checking → added with the item and revision it became, polling
 *  that stops once nothing is on its way, a refused offer with the server's words, and the 44 px
 *  floor with no sideways scroll at ≤800px. */
import { expect, test, type Page, type Route } from "@playwright/test";

import { artifactRepoPath, peerRepoPath } from "../src/lib/routes";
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
/** A peer that contributed and was since unpaired: no name here. */
const GONE = "z9qw3ert5yui7opa2sdf4ghj6klz8xcv";
const REPORTS = "6610-2093-4417-5528";
const SUMMARY = "1101-2202-3303-4404";
const LOAD_TEST = "5505-6606-7707-8808";
const HERO = "4404-5505-6606-7707";
const SPEC = "8808-9909-1001-2002";
const OWN = "2468-1357-9753-8642";
const COPIED = "3141-5926-5358-9793";
const OFFICE_GRANT = "g7Jx9aBcDeFgHiJkLmNoPq";
const NEW_GRANT = "h8Ky0bCdEfGhIjKlMnOpQr";
const REFUSED_KEY = "rK1eYrEfUsEdOfFeR0000000000000aa";
const SECRET =
  "The host refused it: a file looks like it holds a secret. Nothing was stored.";

type Json = Record<string, unknown>;
interface State {
  grants: Json[];
  offers: Json[];
  items: Json[];
  calls: { method: string; path: string; body: unknown }[];
  offerReads: number;
}

const peer = (peer_id: string, name: string): Json => ({
  peer_id,
  name,
  state: "trusted",
  connected: true,
  refused: false,
  reachable_by: ["direct"],
  created_at: NOW - 9 * DAY,
  last_seen_at: NOW - 10,
  revision: 1,
});
const PEERS = [peer(LAB, "Stephan's lab"), peer(OFFICE, "Office box")];

const HOSTED = {
  id: REPO_ID,
  name: "design-assets",
  description: "Files several BattleLabs use",
  quota_bytes: QUOTA,
  bytes: 412 * 2 ** 20,
  items: 2,
  created_at: NOW - 3 * DAY,
  updated_at: NOW - DAY,
};

const hostedItem = (id: string, title: string, peer_id: string, kind = "file"): Json => ({
  id,
  repository_id: REPO_ID,
  title,
  why: "",
  kind,
  revision: 1,
  added_by: { kind: "peer", peer_id },
  source_artifact: null,
  created_at: NOW - 3600,
  updated_at: NOW - 3600,
  files: 1,
  bytes: 2_100_000,
  entry: kind === "site" ? "index.html" : "hero.png",
});
const HOSTED_ITEMS = [
  hostedItem(HERO, "Pricing hero, dark", LAB),
  hostedItem(SPEC, "Spacing spec", GONE),
];

const grant = (grant_id: string, peer_id: string, peer_name: string, over: Json = {}): Json => ({
  grant_id,
  repo_id: REPO_ID,
  peer_id,
  peer_name,
  repo_name: "design-assets",
  level: "read",
  expires_at: NOW + 16 * DAY,
  revision: 1,
  state: "live",
  created_at: NOW,
  ended_at: null,
  end_reason: null,
  ...over,
});

const REMOTE = {
  peer_id: LAB,
  peer_name: "Stephan's lab",
  connected: true,
  repo_id: REPORTS,
  name: "test-reports",
  description: "Nightly and load test reports",
  level: "contribute",
  expires_at: NOW + 22 * DAY,
  revision: 3,
  bytes: 33_000_000,
  quota_bytes: QUOTA,
  updated_at: NOW - 600,
  seen_at: NOW - 30,
  items_seen_at: NOW - 30,
};

const remoteItem = (item_id: string, title: string, over: Json = {}): Json => ({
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

const offer = (client_key: string, title: string, over: Json = {}): Json => ({
  client_key,
  peer_id: LAB,
  repo_id: REPORTS,
  item_id: null,
  artifact_id: OWN,
  artifact_rev: 2,
  title,
  kind: "file",
  files: 3,
  bytes: 1_200_000,
  state: "sending",
  reason: null,
  message: null,
  result_item: null,
  result_rev: null,
  created_at: NOW - 60,
  updated_at: NOW - 60,
  ...over,
});

const artifact = (id: string, title: string, over: Json = {}): Json => ({
  id,
  title,
  why: "",
  kind: "file",
  revision: 2,
  created_at: NOW - 900,
  updated_at: NOW - 900,
  origin: { engine: "claude", session_key: "claude:abc", cwd: "", project_id: null, mission_id: null },
  visibility: "private",
  url: `/artifacts/${id}/`,
  public_url: null,
  public_since: null,
  public_has_password: false,
  public_expires_at: null,
  public_expired: false,
  public_header: true,
  files: 3,
  bytes: 1_200_000,
  entry: "notes.md",
  provenance: null,
  ...over,
});
const MINE = [
  artifact(OWN, "Release notes 0.21"),
  // A copy from another instance's repository: never offered on.
  artifact(COPIED, "Nightly e2e summary (copy)", {
    origin: { engine: "peer", session_key: `peer:${LAB}`, cwd: "", project_id: null, mission_id: null },
    provenance: { kind: "peer", peer_id: LAB, repo_id: REPORTS, repo_name: "test-reports", item_id: SUMMARY, rev: 12 },
  }),
];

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
    grants: [grant(OFFICE_GRANT, OFFICE, "Office box")],
    offers: [
      offer(REFUSED_KEY, "Supplier contract draft", {
        state: "refused",
        reason: "credential",
        message: SECRET,
        created_at: NOW - 7200,
      }),
    ],
    items: [
      remoteItem(SUMMARY, "Nightly e2e summary", { revision: 12 }),
      remoteItem(LOAD_TEST, "Load test, 2k users", { kind: "site", bytes: 31_000_000, added_by: "you" }),
    ],
    calls: [],
    offerReads: 0,
  };
  await page.route("**/api/artifacts**", (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/artifacts")
      return route.fulfill({ json: { items: MINE, total: MINE.length, next_cursor: null } });
    return route.fulfill({ status: 404, json: { detail: "no such artifact" } });
  });
  await page.route("**/api/repos**", (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/repos")
      return route.fulfill({ json: { repositories: [HOSTED], quota_default: QUOTA } });
    if (path === `/api/repos/${REPO_ID}`) return route.fulfill({ json: HOSTED });
    if (path === `/api/repos/${REPO_ID}/items`)
      return route.fulfill({ json: { items: HOSTED_ITEMS, total: 2, next_cursor: null } });
    return route.fulfill({ status: 404, json: { detail: "There is no such repository." } });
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
    if (path === `/api/federation/repos/${REPO_ID}/access`) {
      if (method === "POST") {
        const name = PEERS.find((p) => p.peer_id === body.peer_id)?.name as string;
        const g = grant(NEW_GRANT, body.peer_id, name, {
          level: body.level,
          expires_at: NOW + body.expires_in,
        });
        st.grants.push(g);
        return route.fulfill({ status: 201, json: { grant: g } });
      }
      return route.fulfill({
        json: {
          grants: st.grants,
          levels: ["read", "contribute"],
          default_level: "read",
          default_expires_in: { read: 90 * DAY, contribute: 30 * DAY },
          max_expires_in_by_level: { read: 365 * DAY, contribute: 90 * DAY },
        },
      });
    }
    const change = path.match(/^\/api\/federation\/repo-access\/([^/]+)$/);
    if (change && method === "PATCH") {
      const g = st.grants.find((x) => x.grant_id === change[1])!;
      Object.assign(g, { level: body.level, revision: (g.revision as number) + 1 });
      return route.fulfill({ json: { grant: g } });
    }
    const offers = path.match(/^\/api\/federation\/remote-repos\/([^/]+)\/([^/]+)\/offers$/);
    if (offers && method === "POST") {
      const made = offer("nEwOfFeRkEy00000000000000000000bb", "Release notes 0.21", {
        item_id: body.item_id ?? null,
        created_at: NOW,
      });
      st.offers.unshift(made);
      st.offerReads = 0;
      return route.fulfill({ status: 201, json: { offer: made } });
    }
    if (offers) {
      // The host's word on the new offer moves on with each read: sending, receiving, checking,
      // then stored as r13 of the item it revises (whose row then reads r13).
      const open = st.offers.find((o) => ["sending", "pulling", "judging"].includes(o.state as string));
      if (open) {
        st.offerReads += 1;
        const step = ["sending", "pulling", "judging", "stored"][Math.min(3, st.offerReads - 1)];
        open.state = step;
        if (step === "stored") {
          Object.assign(open, { result_item: open.item_id, result_rev: 13 });
          const it = st.items.find((i) => i.item_id === open.item_id)!;
          it.revision = 13;
        }
      }
      return route.fulfill({ json: { offers: st.offers } });
    }
    const detail = path.match(/^\/api\/federation\/remote-repos\/([^/]+)\/([^/]+)$/);
    if (detail && detail[1] === LAB && detail[2] === REPORTS)
      return route.fulfill({ json: { ...REMOTE, items: st.items } });
    return route.fulfill({ status: 404, json: { detail: "not mocked" } });
  });
  return st;
}

const offerReads = (st: State) =>
  st.calls.filter((c) => c.method === "GET" && c.path.endsWith(`/${REPORTS}/offers`)).length;

test("give Contribute: its own Until choices, the storage warning, and the POST body", async ({ page }) => {
  const st = await mock(page);
  await page.goto(artifactRepoPath(REPO_ID));
  const section = page.getByTestId("repo-access");
  await expect(section.getByRole("heading", { name: "Who has access" })).toBeVisible();

  await page.getByTestId("repo-give-access").click();
  const dialog = page.getByTestId("repo-access-dialog");
  await expect(dialog.getByLabel("Instance")).toHaveValue(LAB);
  const level = (name: string) => dialog.getByRole("button", { name, exact: true });
  await expect(level("Read")).toHaveAttribute("aria-pressed", "true");
  await expect(level("90 days")).toHaveAttribute("aria-pressed", "true");
  await expect(level("1 year")).toBeVisible();
  await expect(dialog.getByTestId("repo-access-warning")).toContainText(
    "They can copy every item in this repository, including the ones added later.",
  );

  // Contribute: 7 / 30 / 90 days with 30 preselected, the storage its additions may use.
  await level("Contribute").click();
  await expect(level("Contribute")).toHaveAttribute("aria-pressed", "true");
  await expect(level("7 days")).toBeVisible();
  await expect(level("30 days")).toHaveAttribute("aria-pressed", "true");
  await expect(level("90 days")).toHaveAttribute("aria-pressed", "false");
  await expect(level("1 year")).toHaveCount(0);
  await expect(dialog).toContainText(
    "This BattleLab checks every file they send (size, hidden and key files, secrets) before it stores anything.",
  );
  await expect(dialog.getByTestId("repo-access-ends")).toContainText("Contribute lasts at most 90 days.");
  await expect(dialog.getByTestId("repo-access-warning")).toHaveText(
    "Their additions use this repository's storage: 1.6 GB left of 2 GB. They can copy every item, and a copy stays on their machine after their access ends.",
  );

  // Back to Read: Read's own choices and default; then Contribute again, its default again.
  await level("7 days").click();
  await level("Read").click();
  await expect(level("90 days")).toHaveAttribute("aria-pressed", "true");
  await expect(level("7 days")).toHaveCount(0);
  await level("Contribute").click();
  await expect(level("30 days")).toHaveAttribute("aria-pressed", "true");

  await dialog.getByRole("button", { name: "Give access" }).click();
  await expect(dialog).toHaveCount(0);
  expect(
    st.calls.find((c) => c.method === "POST" && c.path === `/api/federation/repos/${REPO_ID}/access`)
      ?.body,
  ).toEqual({ peer_id: LAB, level: "contribute", expires_in: 30 * DAY });
  await expect(page.getByRole("status")).toContainText(
    "Stephan's lab may read and add to design-assets until",
  );
  await expect(section.locator(`[data-grant='${NEW_GRANT}'] [data-testid='repo-access-level']`)).toHaveText(
    "Contribute",
  );
});

test("host side: items a peer added name it, and Change level sends the PATCH", async ({ page }) => {
  const st = await mock(page);
  await page.goto(artifactRepoPath(REPO_ID));
  await expect(page.locator(`[data-item='${HERO}']`)).toContainText(/Stephan's lab\s*· peer/);
  await expect(page.locator(`[data-item='${SPEC}']`)).toContainText(/a paired instance\s*· peer/);

  const office = page.getByTestId("repo-access").locator(`[data-grant='${OFFICE_GRANT}']`);
  await expect(office.getByTestId("repo-access-level")).toHaveText("Read");
  await office.getByRole("button", { name: "Change Office box’s level to Contribute" }).click();
  const confirm = page.getByTestId("repo-confirm");
  await expect(confirm).toContainText("Change Office box’s access to design-assets to Contribute?");
  // 16 days left fits Contribute's 90: the end date stays, so only the level is sent.
  await expect(confirm).toContainText("The end date stays");
  await expect(confirm).toContainText("1.6 GB left of 2 GB");
  await confirm.getByRole("button", { name: "Change to Contribute" }).click();
  await expect(confirm).toHaveCount(0);
  expect(
    st.calls.find((c) => c.method === "PATCH" && c.path === `/api/federation/repo-access/${OFFICE_GRANT}`)
      ?.body,
  ).toEqual({ level: "contribute", revision: 1 });
  await expect(office.getByTestId("repo-access-level")).toHaveText("Contribute");
  await expect(page.getByRole("status")).toContainText("Office box may read and add to design-assets until");
});

test("receiver side: add one of my artifacts, watch it to added; a refused offer says why", async ({
  page,
}) => {
  const st = await mock(page);
  await page.goto(peerRepoPath(LAB, REPORTS));
  await expect(page.getByRole("heading", { name: "test-reports" })).toBeVisible();
  await expect(page.getByTestId("peer-repo-terms")).toContainText(
    "Hosted by Stephan's lab. You may read it and add items until",
  );

  // The refused offer from before: REFUSED and the host's reason, in the server's words.
  const offers = page.getByTestId("peer-repo-offers");
  await expect(offers.getByRole("heading", { name: "Your offers" })).toBeVisible();
  const refused = offers.locator(`[data-offer='${REFUSED_KEY}']`);
  await expect(refused).toContainText("Supplier contract draft");
  await expect(refused).toContainText("your offer");
  await expect(refused.getByText("refused", { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(refused.getByTestId("offer-outcome")).toHaveText(SECRET);
  // Nothing on its way: the page does not poll the offers.
  const readsAtRest = offerReads(st);

  // Add one of my artifacts: the copy from another instance is not listed.
  await page.getByTestId("peer-repo-offer").click();
  const dialog = page.getByTestId("repo-offer-dialog");
  await expect(dialog).toContainText("Add one of your artifacts to “test-reports” on Stephan's lab");
  const list = dialog.getByTestId("repo-offer-list");
  await expect(list.locator(`[data-pick='${OWN}']`)).toBeVisible();
  await expect(list.locator(`[data-pick='${COPIED}']`)).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Add to repository" })).toBeDisabled();
  await list.locator(`[data-pick='${OWN}']`).click();
  // Add as: a new item, or a new revision of an item of the same kind (the site is not offered).
  const addAs = dialog.getByLabel("Add as");
  await expect(addAs.locator("option")).toHaveText([
    "A new item",
    "A new revision of “Nightly e2e summary” (r12)",
  ]);
  await addAs.selectOption(SUMMARY);
  await dialog.getByRole("button", { name: "Add to repository" }).click();
  await expect(dialog).toHaveCount(0);
  expect(
    st.calls.find((c) => c.method === "POST" && c.path === `/api/federation/remote-repos/${LAB}/${REPORTS}/offers`)
      ?.body,
  ).toEqual({ artifact_id: OWN, item_id: SUMMARY });
  expect(readsAtRest).toBe(1);

  // sending → receiving → checking → added, read every 2 s while it is on its way.
  const made = offers.locator("[data-offer='nEwOfFeRkEy00000000000000000000bb']");
  const state = (s: string) => made.getByText(s, { exact: true }).filter({ visible: true });
  await expect(made).toContainText("Release notes 0.21");
  await expect(state("receiving")).toBeVisible();
  await expect(state("checking")).toBeVisible();
  await expect(state("added")).toBeVisible();
  await expect(made.getByTestId("offer-outcome")).toHaveText("Added as r13 of “Nightly e2e summary”.");
  // The item it revised is read again and shows its new revision.
  await expect(page.locator(`[data-item='${SUMMARY}']`)).toContainText("r13");
  await expect(page.getByRole("status")).toContainText("“Release notes 0.21” is on its way to Stephan's lab");

  // Nothing on its way any more: the offers are not read again.
  const settled = offerReads(st);
  await page.waitForTimeout(2_500);
  expect(offerReads(st)).toBe(settled);
});

test("every contribute control holds the 44 px floor at ≤800px, with no sideways scroll", async ({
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

  await page.goto(artifactRepoPath(REPO_ID));
  await expect(page.getByTestId("repo-access")).toBeVisible();
  await expect(page.locator(`[data-item='${HERO}']`)).toBeVisible();
  // Change level + End access, and Give access….
  expect(await measure("[data-testid='repo-access'] :is(button, a[href])")).toBeGreaterThanOrEqual(3);
  await noSideways("artifact-repo-page");
  await page.getByTestId("repo-give-access").click();
  const give = page.getByTestId("repo-access-dialog");
  await give.getByRole("button", { name: "Contribute", exact: true }).click();
  await expect(give.getByRole("button", { name: "7 days" })).toBeVisible();
  expect(await measure("[data-testid='repo-access-dialog'] :is(button, select)")).toBeGreaterThanOrEqual(7);
  await page.keyboard.press("Escape");
  await expect(give).toHaveCount(0);

  await page.goto(peerRepoPath(LAB, REPORTS));
  await expect(page.getByTestId("peer-repo-offers")).toBeVisible();
  expect(await measure("[data-testid='peer-repo-page'] :is(button, a[href])")).toBeGreaterThanOrEqual(3);
  await noSideways("peer-repo-page");
  await page.getByTestId("peer-repo-offer").click();
  const offer = page.getByTestId("repo-offer-dialog");
  await offer.locator(`[data-pick='${OWN}']`).click();
  await expect(offer.getByLabel("Add as")).toBeVisible();
  expect(
    await measure("[data-testid='repo-offer-dialog'] :is(button, select, label[data-pick])"),
  ).toBeGreaterThanOrEqual(4);
  expect(short).toEqual([]);
});
