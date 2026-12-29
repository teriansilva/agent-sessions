/** The language sweep over the artifacts and the shared artifact repositories, which L1 moved into
 *  catalogs (#2614), on mobile 390 and desktop 1280: Library → Artifacts with a public site, a
 *  private file a workflow published, a file whose public link expired and a copy from a paired
 *  instance's repository; one artifact's page with a live public link (password, expiry, no
 *  header) and its revisions, origin and files; the copy's page with its "no public copy" note;
 *  the Repositories tab with one repository hosted here and two from paired instances (one host
 *  offline); one hosted repository with items added by you, a session and a paired instance, and
 *  who has access; and a paired instance's repository with Contribute access, its host offline,
 *  an item copied here, one copying, one whose copy failed, and your offers (the `artifacts`,
 *  `artifactPanel` and `artifactRepos` namespaces).
 *
 *  - In the `en-XA` pseudo-locale (every message bracketed, about 40 % longer) no copy reads plain
 *    English: what does is text no catalog holds. Data is ignored by pattern.
 *  - In `en-XA` and in German nothing is cut or spills out of its box.
 *
 *  The shapes are the ones `artifacts.spec.ts`, `artifact-repos.spec.ts`,
 *  `artifact-repos-peers.spec.ts` and `artifact-repo-links.spec.ts` mock (copied: a spec file
 *  can't be imported without registering its tests), read only. Every other API answers an empty
 *  object unless a screen reads it. Not swept: the dialogs (Share publicly, Public links are off,
 *  New repository, Add an artifact, Give access, Offer an artifact, the confirms), each a tap past
 *  the screen's first state, a peer repository's item page, and a session's Artifacts tab. */
import { expect, test, type Page, type Route } from "@playwright/test";

import {
  ARTIFACTS_PATH,
  ARTIFACT_REPOS_PATH,
  artifactPath,
  artifactRepoPath,
  peerRepoPath,
} from "../src/lib/routes";
import { findOverflow, findUntranslated, usePseudoLocale } from "./i18nSweep";
import { mockRoster } from "./roster";

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;
const QUOTA = 2 * 2 ** 30;

type Json = Record<string, unknown>;

// --- Who made what (names the pages read: projects, missions, sessions, paired instances) ----------

const CWD = "/home/u/orbital-api";
const PROJECT = { id: "p-orbital", name: "orbital-api" };
const MISSION_ID = "m-ingest";
const MISSION_TITLE = "Ship the ingest limits";
const SESSION_KEY = "claude:7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b4001";
const SESSION_KEY_2 = "claude:7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b4002";
const SESSION_TITLES: Record<string, string> = {
  [SESSION_KEY]: "Profile the ingest path",
  [SESSION_KEY_2]: "Draft the brand page",
};
const LAB = "m5tr2kxwq7ahd3ny6bpev4czj2osu7fl";
const OFFICE = "b7nd4qzse2vkx6mhp3ytw5caj4ruo2gf";
const LAB_NAME = "Stephan's lab";
const OFFICE_NAME = "Office box";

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
const FEDERATION = {
  owner: true,
  self: { peer_id: "s".repeat(32), name: "Marcus' instance", reachable_by: ["direct"] },
  peers: [peer(LAB, LAB_NAME), peer(OFFICE, OFFICE_NAME, { connected: false })],
  invites: [],
  pairings: [],
};

// --- My artifacts (the shapes of `artifacts.spec.ts` and `artifact-repos-peers.spec.ts`) ----------

const SITE_ID = "5449-5592-2107-4372";
const IMG_ID = "8023-1176-4490-6215";
const MD_ID = "9530-6128-1472-3389";
const COPY_ID = "3141-5926-5358-9793";
const REPORTS = "6610-2093-4417-5528";

const art = (id: string, kind: string, title: string, why: string, entry: string, files: number, bytes: number, over: Json = {}): Json => ({
  id,
  title,
  why,
  kind,
  revision: kind === "site" ? 4 : 1,
  created_at: NOW - 7200,
  updated_at: NOW - 720,
  origin: { engine: "claude", session_key: SESSION_KEY, cwd: CWD, project_id: PROJECT.id, mission_id: null },
  visibility: "private",
  url: `/artifacts/${id}/`,
  public_url: null,
  public_since: null,
  public_has_password: false,
  public_expires_at: null,
  public_expired: false,
  public_header: true,
  files,
  bytes,
  entry,
  provenance: null,
  workflow: null,
  ...over,
});

const ARTIFACTS = [
  // A public site: its link has a password, ends in a week and opens without the header.
  art(SITE_ID, "site", "Ingest rate-limit report", "Where the ingest path slows down at 2k rps", "index.html", 38, 2_400_000, {
    origin: { engine: "claude", session_key: SESSION_KEY, cwd: CWD, project_id: PROJECT.id, mission_id: MISSION_ID },
    visibility: "public",
    public_url: "/artifacts/p/Vq8Lz3N0cR2yWb6hT1eKpA/",
    public_since: NOW - 600,
    public_has_password: true,
    public_expires_at: NOW + 7 * DAY,
    public_header: false,
  }),
  // A private file a workflow's run published.
  art(IMG_ID, "file", "p95 latency at 2k rps", "The chart for the report", "p95-2k.png", 1, 184_000, {
    updated_at: NOW - 2400,
    workflow: { id: "wf-load", title: "Weekly load test" },
  }),
  // A public link that reached its expiry: private again.
  art(MD_ID, "file", "Auth middleware review notes", "What the review found", "review.md", 1, 14_000, {
    updated_at: NOW - 2 * DAY,
    public_expires_at: NOW - DAY,
    public_expired: true,
  }),
  // A copy from a paired instance's repository.
  art(COPY_ID, "file", "Nightly e2e summary", "The nightly run", "summary.md", 1, 48_000, {
    created_at: NOW - 900,
    updated_at: NOW - 900,
    origin: { engine: "peer", session_key: `peer:${LAB}`, cwd: "", project_id: null, mission_id: null },
    provenance: { kind: "peer", peer_id: LAB, repo_id: REPORTS, repo_name: "test-reports", item_id: "1101-2202-3303-4404", rev: 12 },
  }),
];

const SETTINGS = {
  enabled: true,
  artifacts: ARTIFACTS.length,
  public: 1,
  bytes: 61_900_000,
  caps: { revision_bytes: 209_715_200, revision_files: 2000, revisions: 20, total_bytes: 5_368_709_120 },
};

const SITE_FILES = [
  { path: "index.html", size: 18_000, type: "text/html" },
  { path: "img/p95.png", size: 212_000, type: "image/png" },
  { path: "css/site.css", size: 6_000, type: "text/css" },
];
const detail = (a: Json): Json =>
  a.id === SITE_ID
    ? {
        ...a,
        revisions: [
          { n: 4, created_at: NOW - 720, files: 38, bytes: 2_400_000 },
          { n: 3, created_at: NOW - 3 * DAY, files: 36, bytes: 2_300_000 },
        ],
        files: SITE_FILES,
      }
    : {
        ...a,
        revisions: [{ n: 1, created_at: a.created_at, files: 1, bytes: a.bytes }],
        files: [{ path: a.entry, size: a.bytes, type: "text/markdown" }],
      };

// --- Repositories (the shapes of `artifact-repos.spec.ts` and `artifact-repos-peers.spec.ts`) ----

const REPO_ID = "4821-3307-9154-6602";
const BRAND = "7731-4402-8815-2209";
const HOSTED = {
  id: REPO_ID,
  name: "design-assets",
  description: "Files several instances use",
  quota_bytes: QUOTA,
  bytes: 12_400_000,
  items: 3,
  created_at: NOW - 3 * DAY,
  updated_at: NOW - DAY,
};

const repoItem = (id: string, title: string, why: string, kind: string, entry: string, added_by: Json, over: Json = {}): Json => ({
  id,
  repository_id: REPO_ID,
  title,
  why,
  kind,
  revision: 2,
  added_by,
  source_artifact: null,
  created_at: NOW - 2 * DAY,
  updated_at: NOW - 3600,
  files: 1,
  bytes: 4_100_000,
  entry,
  url: `/artifacts/i/${id}/`,
  ...over,
});
const REPO_ITEMS = [
  repoItem("1846-2207-3391-5520", "Brand guidelines 2027", "The brand book", "file", "guidelines.pdf", { kind: "operator" }),
  repoItem("1846-2207-3391-5521", "Brand landing page", "A first draft of the page", "site", "index.html", {
    kind: "session",
    session_key: SESSION_KEY_2,
  }, { files: 12, bytes: 6_200_000, revision: 5 }),
  repoItem("1846-2207-3391-5522", "Palette swatches", "", "file", "palette.png", { kind: "peer", peer_id: LAB }, {
    bytes: 2_100_000,
    revision: 1,
  }),
];

const grant = (grant_id: string, peer_id: string, peer_name: string, level: string, expires_in: number, link_base: string | null): Json => ({
  grant_id,
  repo_id: REPO_ID,
  peer_id,
  peer_name,
  repo_name: HOSTED.name,
  level,
  expires_at: NOW + expires_in,
  revision: 1,
  state: "live",
  created_at: NOW - DAY,
  ended_at: null,
  end_reason: null,
  link_base,
});
const ACCESS = {
  grants: [
    grant("g7Jx9aBcDeFgHiJkLmNoPq", LAB, LAB_NAME, "read", 76 * DAY, "https://lab.battlelabos.com"),
    grant("h8Ky0bCdEfGhIjKlMnOpQr", OFFICE, OFFICE_NAME, "contribute", 16 * DAY, null),
  ],
  host_peer_id: "s".repeat(32),
  levels: ["read", "contribute"],
  default_level: "read",
  default_expires_in: { read: 90 * DAY, contribute: 30 * DAY },
  max_expires_in_by_level: { read: 365 * DAY, contribute: 90 * DAY },
};

const remote = (over: Json): Json => ({
  peer_id: LAB,
  peer_name: LAB_NAME,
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
  // The repository the sweep opens: Contribute access, its host offline since two hours ago.
  remote({
    peer_id: OFFICE,
    peer_name: OFFICE_NAME,
    connected: false,
    repo_id: BRAND,
    name: "brand-kit",
    description: "Logos and photos for the press",
    level: "contribute",
    expires_at: NOW + 16 * DAY,
    seen_at: NOW - 2 * 3600,
  }),
];

const CHECKSUM =
  "A file did not match its checksum, so nothing was stored. Try again; if it keeps failing, ask the host's operator to check the item.";
const REFUSED = "The host refused it: a file looked like a private key.";
const peerItem = (item_id: string, title: string, over: Json = {}): Json => ({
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
const LOGO = "1101-2202-3303-4405";
const PEER_ITEMS = [
  peerItem(LOGO, "Logo set", { why: "Every logo, light and dark", revision: 3, here: { artifact_id: "2718-2818-2845-9045", url: "/artifacts/2718-2818-2845-9045/" } }),
  peerItem("5505-6606-7707-8809", "Brand page preview", {
    kind: "site",
    bytes: 31_000_000,
    added_by: "you",
    copy: copyView({ done_bytes: 19_220_000 }),
  }),
  peerItem("9909-1001-2002-3004", "Press photos", {
    added_by: "another instance",
    copy: copyView({ state: "failed", error: "checksum", message: CHECKSUM }),
  }),
];
const PEER_REPO = { ...REMOTES[1], items: PEER_ITEMS };

const offer = (client_key: string, title: string, state: string, over: Json = {}): Json => ({
  client_key,
  peer_id: OFFICE,
  repo_id: BRAND,
  item_id: null,
  artifact_id: IMG_ID,
  artifact_rev: 1,
  title,
  kind: "file",
  files: 1,
  bytes: 184_000,
  state,
  reason: null,
  message: null,
  result_item: null,
  result_rev: null,
  created_at: NOW - 1800,
  updated_at: NOW - 1700,
  ...over,
});
const OFFERS = [
  offer("o-1", "Logo set, dark", "stored", { item_id: LOGO, result_item: LOGO, result_rev: 4 }),
  offer("o-2", "Office keys", "refused", { reason: "secret", message: REFUSED }),
  offer("o-3", "Brand colours", "judging", { created_at: NOW - 60, updated_at: NOW - 30 }),
];

// --- What may show untranslated ---------------------------------------------------------------------

const escape = (s: string) => s.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const exactly = (s: string) => new RegExp(`^${escape(s)}$`);
/** A date and time from `when` in `ArtifactDetail`: the browser's own `toLocaleString` (L2). */
const WHEN = "(?:[A-Z][a-z]{2} \\d{1,2}|\\d{1,2} [A-Z][a-z]{2}),? \\d{1,2}:\\d{2}(?:\\s?[AP]M)?";

/** What the sweep may show untranslated, and why:
 *  - the artifacts', repositories' and items' titles, their "why" lines and descriptions, the
 *    workflow's title, the sessions' titles, the project, its folder, the mission's title and the
 *    agent's id (`claude`): the agents', the operator's and the server's own words;
 *  - the paired instances' names, as this operator named them, and the server's words for a
 *    failed copy and a refused offer;
 *  - a kind tag that is the entry file's extension (`PNG`, `MD`, `PDF`), from its name;
 *  - the links (the preview's address, the public link) and the files' paths;
 *  - an age (`ago` in `artifactModel`: `12 min ago`, `yesterday`), a size (`formatSize`:
 *    `2.3 MB`) and a date (`when` in `ArtifactDetail`, the browser's `toLocaleString`, also as
 *    `(r3 <date>)` after Published): formatting, which L2 moves. A revision (`r4`), a file count's
 *    number and a link's `7d` have no word to check. */
const DATA = [
  ...[
    ...ARTIFACTS.flatMap((a) => [a.title as string, a.why as string]),
    "Weekly load test",
    ...Object.values(SESSION_TITLES),
    PROJECT.name,
    CWD,
    MISSION_TITLE,
    "claude",
    HOSTED.name,
    HOSTED.description,
    ...REPO_ITEMS.flatMap((i) => [i.title as string, i.why as string]),
    ...REMOTES.flatMap((r) => [r.name as string, r.description as string]),
    ...PEER_ITEMS.flatMap((i) => [i.title as string, i.why as string]),
    ...OFFERS.map((o) => o.title as string),
    LAB_NAME,
    OFFICE_NAME,
    CHECKSUM,
    REFUSED,
    ...SITE_FILES.map((f) => f.path),
    "summary.md",
  ]
    .filter((s) => s.trim())
    .map(exactly),
  /^(?:PNG|MD|PDF)$/,
  /^https?:\/\/\S+$/,
  /^(?:just now|\d+ min ago|\d+ h ago|yesterday|\d+ days ago)$/,
  /^\d+(?:\.\d)? (?:B|KB|MB|GB|TB)$/,
  new RegExp(`^${WHEN}$`),
  new RegExp(`^\\(r\\d+ ${WHEN}\\)$`),
];

const CONFIG = {
  csrf: "x",
  // Signed in: public links exist on this box (without a login they are off, `publicLinksOff`).
  auth_mode: "single-user",
  username: null,
  terminal_backend: "ws",
  pulse: { configured: true, window_days: 1 },
  new_session_engines: ["claude"],
  onboarded: true,
  agent_defaults: { default_engine: "claude", bypass: false },
};

const MISSION = {
  id: MISSION_ID,
  title: MISSION_TITLE,
  project_id: PROJECT.id,
  cwd: CWD,
  state: "running",
  created_at: NOW - 7200,
  updated_at: NOW - 120,
  closed_at: null,
  archived_at: null,
  outcome: null,
  session_keys: [SESSION_KEY],
};

async function instance(page: Page, lang: "en" | "de") {
  // Reverse registration order: the catch-all first (Playwright matches the newest first).
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  await mockRoster(page);
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({ json: { sessions: [], total: 0, next_offset: null, facets: { projects: [], engines: [] } } }),
  );
  // One session's read (`useArtifactNames`): its title.
  await page.route(/\/api\/sessions\/[^/?]+$/, (r) => {
    const key = decodeURIComponent(new URL(r.request().url()).pathname.split("/").pop() ?? "");
    const title = SESSION_TITLES[key];
    if (!title) return r.fulfill({ status: 404, json: { detail: "no such session" } });
    return r.fulfill({ json: { id: key, title, engine: key.split(":")[0], cwd: CWD } });
  });
  await page.route(/\/api\/projects(\?.*)?$/, (r) =>
    r.fulfill({
      json: {
        projects: [
          {
            ...PROJECT,
            color: "",
            folders: [CWD],
            default_folder: CWD,
            archived: false,
            created_at: 0,
            session_count: 1,
          },
        ],
      },
    }),
  );
  await page.route(/\/api\/folders(\?.*)?$/, (r) => r.fulfill({ json: { folders: [] } }));
  await page.route(/\/api\/specialists($|\?)/, (r) => r.fulfill({ json: { specialists: [] } }));
  await page.route(/\/api\/pulse\/notifications(\?.*)?$/, (r) =>
    r.fulfill({ json: { notifications: [], unread: 0, uncertain: 0, settled: [] } }),
  );
  await page.route(/\/api\/pulse\/needs-you(\?.*)?$/, (r) =>
    r.fulfill({
      json: {
        rows: [],
        total: 0,
        total_unfiltered: 0,
        needs_you_ids: [],
        truncated: false,
        facets: { engines: [], projects: [] },
        window_days: 1,
      },
    }),
  );
  await page.route(/\/api\/missions(\?.*)?$/, (r) =>
    r.fulfill({ json: { missions: [MISSION], total: 1, limit: 200, offset: 0, facets: { projects: [], states: [] } } }),
  );
  await page.route("**/api/artifacts**", (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/artifacts")
      return route.fulfill({ json: { items: ARTIFACTS, total: ARTIFACTS.length, next_cursor: null } });
    if (path === "/api/artifacts/settings") return route.fulfill({ json: SETTINGS });
    const a = ARTIFACTS.find((x) => path === `/api/artifacts/${x.id}`);
    if (a) return route.fulfill({ json: detail(a) });
    return route.fulfill({ status: 404, json: { detail: "no such artifact" } });
  });
  // The hosted bytes the preview frame loads (the real server answers with the sandbox CSP).
  await page.route(/^https?:\/\/[^/]+\/artifacts\/[0-9-]+(@\d+)?\/.*$/, (r) =>
    r.fulfill({
      contentType: "text/html",
      headers: { "Content-Security-Policy": "sandbox allow-scripts" },
      body: "<!doctype html><title>Hosted</title><h1>Hosted page</h1>",
    }),
  );
  await page.route("**/api/repos**", (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/repos") return route.fulfill({ json: { repositories: [HOSTED], quota_default: QUOTA } });
    if (path === `/api/repos/${REPO_ID}`) return route.fulfill({ json: HOSTED });
    if (path === `/api/repos/${REPO_ID}/items`)
      return route.fulfill({ json: { items: REPO_ITEMS, total: REPO_ITEMS.length, next_cursor: null } });
    return route.fulfill({ status: 404, json: { detail: "There is no such repository." } });
  });
  await page.route(/\/api\/federation(\/.*)?(\?.*)?$/, (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/federation") return route.fulfill({ json: FEDERATION });
    if (path === "/api/federation/repo-access" || path === `/api/federation/repos/${REPO_ID}/access`)
      return route.fulfill({ json: ACCESS });
    if (path === "/api/federation/remote-repos") return route.fulfill({ json: { repositories: REMOTES } });
    if (path === `/api/federation/remote-repos/${OFFICE}/${BRAND}`) return route.fulfill({ json: PEER_REPO });
    if (path === `/api/federation/remote-repos/${OFFICE}/${BRAND}/offers`)
      return route.fulfill({ json: { offers: OFFERS } });
    return route.fulfill({ status: 404, json: { detail: "not mocked" } });
  });
  // Registered last, so it wins over the catch-all.
  await page.route("**/api/config", (r) => r.fulfill({ json: { ...CONFIG, ui_language: lang } }));
}

interface Screen {
  name: string;
  path: string;
  /** The surface checked: the screen's own, not the shell around it. */
  root: string;
  ready: (page: Page) => Promise<void>;
}

const SCREENS: Screen[] = [
  {
    name: "the artifacts list",
    path: ARTIFACTS_PATH,
    root: '[data-testid="artifacts-page"]',
    ready: async (page) => {
      await expect(page.locator("[data-artifact]")).toHaveCount(ARTIFACTS.length);
      await expect(page.getByTestId("artifacts-totals")).toBeVisible();
      await expect(page.getByTestId("artifact-workflow")).toBeVisible();
      await expect(page.locator("[data-artifact] [data-fact='expired']:visible")).toHaveCount(1);
      await expect(page.locator("[data-artifact] [data-visibility='public']:visible")).toHaveCount(1);
      // The names, read after the list: the session's title and the copy's host.
      await expect(page.locator(`[data-artifact="${SITE_ID}"]`)).toContainText(SESSION_TITLES[SESSION_KEY]);
      await expect(page.getByTestId("artifact-copy-provenance")).toContainText(LAB_NAME);
    },
  },
  {
    name: "an artifact with a public link",
    path: artifactPath(SITE_ID),
    root: '[data-testid="artifact-detail"]',
    ready: async (page) => {
      await expect(page.getByTestId("artifact-public-url")).toBeVisible();
      await expect(page.getByTestId("artifact-sharing").locator("[data-fact]")).toHaveCount(3);
      await expect(page.getByTestId("artifact-revoke")).toBeVisible();
      await expect(page.getByTestId("artifact-preview")).toBeVisible();
      const origin = page.getByTestId("artifact-detail");
      await expect(origin.getByRole("link", { name: MISSION_TITLE })).toBeVisible();
      await expect(origin.getByRole("link", { name: SESSION_TITLES[SESSION_KEY] })).toBeVisible();
    },
  },
  {
    name: "a copy from a paired instance's repository",
    path: artifactPath(COPY_ID),
    root: '[data-testid="artifact-detail"]',
    ready: async (page) => {
      await expect(page.getByTestId("artifact-copy-no-share")).toBeVisible();
      await expect(page.getByTestId("artifact-copy-provenance")).toContainText(LAB_NAME);
    },
  },
  {
    name: "the repositories list",
    path: ARTIFACT_REPOS_PATH,
    root: '[data-testid="artifact-repos-page"]',
    ready: async (page) => {
      // The grants land after the list: the row then has a second `·` (shared with …).
      await expect(page.locator(`[data-repo="${REPO_ID}"]`)).toContainText(/·[^·]+·/);
      await expect(page.locator("[data-remote-repo]")).toHaveCount(REMOTES.length);
    },
  },
  {
    name: "a repository hosted here",
    path: artifactRepoPath(REPO_ID),
    root: '[data-testid="artifact-repo-page"]',
    ready: async (page) => {
      await expect(page.locator("[data-item]")).toHaveCount(REPO_ITEMS.length);
      await expect(page.getByTestId("repo-storage")).toBeVisible();
      await expect(page.getByTestId("repo-access").locator("[data-grant]")).toHaveCount(ACCESS.grants.length);
      await expect(page.getByTestId("repo-copy-link")).toBeVisible();
      await expect(page.locator(`[data-item="${REPO_ITEMS[1].id}"]`)).toContainText(SESSION_TITLES[SESSION_KEY_2]);
      await expect(page.locator(`[data-item="${REPO_ITEMS[2].id}"]`)).toContainText(LAB_NAME);
    },
  },
  {
    name: "a paired instance's repository",
    path: peerRepoPath(OFFICE, BRAND),
    root: '[data-testid="peer-repo-page"]',
    ready: async (page) => {
      await expect(page.locator("[data-item]")).toHaveCount(PEER_ITEMS.length);
      await expect(page.getByTestId("peer-repo-offline")).toBeVisible();
      await expect(page.getByTestId("copy-failed-message")).toBeVisible();
      await expect(page.getByTestId("peer-repo-offer")).toBeVisible();
      await expect(page.getByTestId("peer-repo-offers").locator("[data-offer]")).toHaveCount(OFFERS.length);
    },
  },
];

for (const screen of SCREENS) {
  test(`${screen.name}: in en-XA every message comes from a catalog and nothing is cut`, async ({ page }) => {
    await usePseudoLocale(page);
    await instance(page, "en");
    await page.goto(screen.path);
    await screen.ready(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
    await page.waitForTimeout(500);
    expect(await findUntranslated(page, screen.root, DATA), "plain English on screen").toEqual([]);
    expect(await findOverflow(page, screen.root), "cut or spilling text").toEqual([]);
  });

  test(`${screen.name}: in German nothing is cut`, async ({ page }) => {
    await instance(page, "de");
    await page.goto(screen.path);
    await screen.ready(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await page.waitForTimeout(500);
    expect(await findOverflow(page, screen.root), "cut or spilling text").toEqual([]);
  });
}
