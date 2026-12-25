/** The language sweep over the workflow gallery, the workflow pages, the webhooks, the public
 *  content gallery and the overview map, which L1 moved into catalogs (#2614), on mobile 390 and
 *  desktop 1280: the workflow gallery with one item ready, one that needs an API agent first and a
 *  mission item whose playbook is not deployed; one item's setup with its questions answered, its
 *  specialist, what it sets up and what it may do; an item's setup that needs something first; a
 *  set-up workflow whose setup did not finish and one whose automation was deleted (a finished one
 *  only forwards to its automation, so it has no page of its own to sweep); the webhooks list with
 *  one receiving and one never delivered; each of those two webhooks' pages; the public gallery's
 *  playbooks with one public item, one withdrawn and one already in your library; and the overview
 *  map with two sessions in one project, expanded (the `workflows`, `webhooks`, `gallery` and
 *  `overview` namespaces).
 *
 *  - In the `en-XA` pseudo-locale (every message bracketed, about 40 % longer) no copy reads plain
 *    English: what does is text no catalog holds. Data is ignored by pattern.
 *  - In `en-XA` and in German nothing is cut or spills out of its box.
 *
 *  The map's root is the whole canvas (`[data-overview-map]`): its strip, legend, sectors and unit
 *  cards. React Flow places the nodes with a CSS transform, which leaves each element's own
 *  scroll and client widths (layout pixels) and its text range against its box (both scaled
 *  alike) comparable, so the overflow check reads the cards as it reads any other box.
 *
 *  The shapes are the ones `workflows.spec.ts`, `webhooks.spec.ts`, `content-gallery.spec.ts`,
 *  `library-gallery.spec.ts` and `overview.spec.ts` mock, and the fixtures of `./workflows.ts` and
 *  `./webhooks.ts` (helpers, imported; a spec file can't be imported without registering its
 *  tests). The workflow routes are this file's own, so the preview's lines and blocks are known
 *  here and allowlisted as the server's words. Every other API answers an empty object unless a
 *  screen reads it. Not swept: the dialogs (Discard this setup, Delete webhook, the folder picker,
 *  New session over the map), the secret shown once after a rotate, New webhook, a gallery entry's
 *  review and update pages, the skills gallery, and the map's session windows. */
import { expect, test, type Page, type Route } from "@playwright/test";

import { WORKFLOWS_API } from "../src/lib/apiPaths";
import {
  GALLERY_PLAYBOOKS_PATH,
  WEBHOOKS_PATH,
  WORKFLOWS_PATH,
  webhookPath,
  workflowPath,
  workflowSetupPath,
} from "../src/lib/routes";
import { findOverflow, findUntranslated, usePseudoLocale } from "./i18nSweep";
import { mockRoster } from "./roster";
import { PR_SHAPE, mockWebhooks, webhook } from "./webhooks";
import { ENGINES, MISSION, NEEDS, PLAYBOOK_NEED, PRICE, REPORT, workflow } from "./workflows";

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;

type Json = Record<string, unknown>;

// --- The workflow gallery and its pages (the shapes of `./workflows.ts`) ---------------------------

interface Block {
  kind: string;
  name: string;
  detail: string;
  new?: boolean;
  id?: string;
}
interface Defn {
  id: string;
  title: string;
  summary: string;
  note?: string;
  questions: { label: string; hint?: string; choices?: string[] }[];
  blocks: Block[];
}
const DEFS: Defn[] = [REPORT, PRICE, MISSION];

/** What the definitions read says: the report is ready, the price watch needs an API agent and
 *  the mission item needs its playbook deployed. */
const DEFINITIONS = {
  definitions: [
    { ...REPORT, needs: [] },
    { ...PRICE, needs: [NEEDS[0]] },
    { ...MISSION, needs: [PLAYBOOK_NEED] },
  ],
  engines: ENGINES,
};

/** The report's preview, once its one required answer is given: the server's own lines and the
 *  objects this setup creates or uses (as `install._planned_blocks` names them). */
const LINES = [
  "Create a project “Keep a report up to date” in /home/operator/projects/keep-a-report-up-to-date-0000beef.",
  "Start a session: Claude Code (API), in that folder. Every mon at 07:00.",
  "The session asks before it uses a tool. Permission bypass: off.",
  "At most 4 runs a day. It pauses after 3 failures in a row. A run is stopped after 30 minutes. Tokens per run are not limited.",
  "Run once now, then on its schedule.",
];
const PLANNED: Block[] = [
  {
    kind: "automation",
    name: REPORT.title,
    detail: "Starts one session per run, on its schedule, as the specialist below and with the template below.",
    new: true,
  },
  { kind: "template", id: "wf-0000beef", name: REPORT.title, detail: "The instructions.", new: true },
  { kind: "specialist", id: "wf-researcher", name: "Researcher", detail: "The role each run works as.", new: true },
  {
    kind: "skill",
    id: "research-with-citations",
    name: "research-with-citations",
    detail: "In your Library already; used unchanged.",
    new: false,
  },
  {
    kind: "project",
    name: REPORT.title,
    detail: "/home/operator/projects/keep-a-report-up-to-date-0000beef",
    new: true,
  },
];
const PREVIEW = {
  definition: REPORT,
  ready: true,
  needs: [],
  engines: ENGINES,
  run_now: true,
  engine: ENGINES[0].id,
  project: { name: REPORT.title, folder: "/home/operator/projects/keep-a-report-up-to-date-0000beef" },
  folder: "/home/operator/projects/keep-a-report-up-to-date-0000beef",
  files: null,
  lines: LINES,
  blocks: PLANNED,
  specialist: { title: "Researcher", state: "new" },
  bound_digest: "d-report",
};

const RESTARTED = "BattleLab was restarted during setup";
const PARTS = [
  { step: "folder", label: "Its folder", state: "done" },
  { step: "project", label: "Its project", state: "done" },
  { step: "automation", label: "Its schedule", state: "started" },
  { step: "enable", label: "Switched on", state: "todo" },
  { step: "first_run", label: "First run", state: "todo" },
];
const UNFINISHED = workflow({
  id: "aaaa000000000001",
  state: "partial",
  status: "setup_unfinished",
  error: RESTARTED,
  automation_id: null,
  trigger: null,
  next_run_at: null,
  parts: PARTS,
});
const GONE = workflow({ id: "aaaa000000000002", automation_id: null, status: "missing" });
const WORKFLOWS = [UNFINISHED, GONE];

// --- Webhooks (the shapes of `webhooks.spec.ts`) --------------------------------------------------

const SHOP = webhook({
  id: "0a1b2c3d4e5f6a7b",
  name: "shop repo",
  last_delivery_at: NOW - 120,
  last_event: "pull_request",
  last_note: "opened",
  unsigned_24h: 2,
  used_by: [{ id: "rv2", name: "Review every PR" }],
  last_shape: PR_SHAPE,
});
const STATUS = webhook({ id: "2c3d4e5f6a7b8c9d", name: "status page" });

// --- The public gallery (the shapes of `content-gallery.spec.ts` and `galleryFixture.ts`) ---------

const PUBLISHER = "BattleLab";
const entry = (
  n: string,
  id: string,
  title: string,
  summary: string,
  version: string,
  requirements: string[],
  over: Json = {},
): Json => ({
  digest: n.repeat(64),
  available: true,
  content: {
    format: 1,
    kind: "playbook",
    id,
    version,
    title,
    author: "Ada Byron",
    publisher: PUBLISHER,
    summary,
    source: `https://example.com/${id}`,
    requirements,
    files: {
      "playbook.toml": `format = 2\n[identity]\nid = "${id}"\nname = "${title}"\nversion = "${version}"\n`,
      "flows/ship.toml": 'format = 1\n[[steps]]\nid = "plan"\n',
      "AGENTS.md": "# How this repository works\n\nOpen an issue first, branch from main.\n",
    },
  },
  ...over,
});
const ENTRIES = [
  entry("e", "issue-to-live", "Issue to live", "Plan, build, review and ship one issue with a reviewer at the end.", "1.3.0", [
    "A git repository with a main branch",
    "One coding agent",
  ]),
  // Already in your library: a local copy names this entry as its origin.
  entry("f", "release-notes", "Release notes", "Drafts the release notes from the merged pull requests.", "2.0.0", []),
  // Withdrawn by its publisher: view only.
  entry("c", "inbox-triage", "Inbox triage", "Sorts a shared inbox by urgency.", "1.2.0", ["An inbox"], { available: false }),
  // A skill: the playbooks view leaves it out.
  {
    digest: "9".repeat(64),
    available: true,
    content: {
      format: 1,
      kind: "skill",
      id: "review-checklist",
      version: "1.0.0",
      title: "Review checklist",
      author: PUBLISHER,
      publisher: PUBLISHER,
      summary: "A short checklist an agent follows before it calls a change done.",
      source: "https://example.com/review-checklist",
      requirements: [],
      files: { "SKILL.md": "# Review\nRead the change.\n" },
    },
  },
];
const LISTING = {
  state: "ready",
  entries: ENTRIES,
  error: null,
  sequence: 4,
  digest: "d".repeat(64),
  issued_at: NOW - DAY,
  expires_at: NOW + 30 * DAY,
};
const HELD = {
  playbooks: [
    {
      id: "release-notes",
      name: "Release notes",
      source: "local",
      editable: true,
      gallery_origin: {
        state: "verified",
        kind: "playbook",
        title: "Release notes",
        id: "release-notes",
        version: "2.0.0",
        publisher: PUBLISHER,
        source: "https://example.com/release-notes",
        entry_digest: "f".repeat(64),
        base_revision: "b".repeat(64),
        pointer: "a".repeat(32),
      },
    },
  ],
  default: null,
  recovery_total: 0,
};

// --- The overview map (the shapes of `overview.spec.ts`) ------------------------------------------

const CWD = "/home/u/orbital-api";
const PROJECT = { id: "p-orbital", name: "orbital-api" };
const unit = (id: string, title: string, ago: number, over: Json = {}): Json => ({
  id: `claude:${id}`,
  engine: "claude",
  uuid: id,
  short_uuid: id.slice(0, 8),
  cwd: CWD,
  project: { kind: "project", ...PROJECT },
  last_mtime: NOW - ago,
  first_user_message: "",
  title,
  sticky: false,
  archived: false,
  running: false,
  ...over,
});
const SESSIONS = [
  unit("7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b4001", "Profile the ingest path", 120, { running: true }),
  unit("7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b4002", "Draft the brand page", 3 * 3600),
];

// --- What may show untranslated ---------------------------------------------------------------------

const escape = (s: string) => s.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const exactly = (s: string) => new RegExp(`^${escape(s)}$`);
/** One or more of these data strings, joined the way a line joins them (`a · b`). */
const joined = (items: string[]) => {
  const one = `(?:${[...new Set(items.map((s) => s.trim()).filter(Boolean))].map(escape).join("|")})`;
  return new RegExp(`^${one}(?:\\s*·\\s*${one})*$`);
};

/** What the sweep may show untranslated, and why:
 *  - the gallery items' titles, summaries, notes and questions (labels, hints), the blocks each
 *    names and their details, a need's title and detail, the preview's lines, blocks and its
 *    specialist's title, a workflow's title, its setup's steps and the reason it stopped: the
 *    server's own words (`workflows/manifest.py`, `install.py`), which a language never changes;
 *  - the webhooks' names, the automation that uses one, the last delivery's event and note and
 *    its fields' paths (`pull_request.head.ref`; the `[]` of a list path is bracket-counted away),
 *    and a field's type (`· text`, `· yes/no`): what the sender sent, and the server's names for
 *    the six value types (`webhooks._type_of`, see the report: a closed set the page could put in
 *    words);
 *  - a webhook's address, a URL with this preview's origin;
 *  - the public entries' titles, summaries, authors and publishers (the publisher's words) and their size
 *    (`sizeOf` in `ContentGallery`, `1.2 KB`: number formatting, which L2 moves);
 *  - the project's and the sessions' names, the folder (`~/orbital-api`), and a card's age
 *    (`relTime` in `lib/format`, `2 mins ago`: the `lib` batch's). */
const DATA = [
  ...[
    ...DEFS.flatMap((d) => [
      d.title,
      d.summary,
      d.note ?? "",
      ...d.questions.flatMap((q) => [q.label, q.hint ?? "", ...(q.choices ?? [])]),
      ...d.blocks.flatMap((b) => [b.name, b.detail]),
    ]),
    ...[NEEDS[0], PLAYBOOK_NEED].flatMap((n) => [n.title, n.detail]),
    ...LINES,
    ...PLANNED.flatMap((b) => [b.name, b.detail]),
    PREVIEW.specialist.title,
    UNFINISHED.title,
    RESTARTED,
    ...PARTS.map((p) => p.label),
    ...[SHOP, STATUS].flatMap((h) => [h.name, ...h.used_by.map((u) => u.name)]),
    ...ENTRIES.flatMap((e) => {
      const c = e.content as Json;
      return [c.title as string, c.summary as string, c.author as string, c.publisher as string];
    }),
    ...SESSIONS.map((s) => s.title as string),
    PROJECT.name,
    CWD,
    "~/orbital-api",
  ]
    .filter((s) => s.trim())
    .map(exactly),
  joined([SHOP.last_event, SHOP.last_note]),
  // A field's path as the bracket count leaves it: `pull_request.labels[].name` loses its `[]`.
  ...PR_SHAPE.map((f) => exactly(f.path.replace(/\[\]/g, ""))),
  // the type is its own text node after " · "
  /^(?:· )?(?:text|number|yes\/no|empty|list|object)$/,
  /^https?:\/\/\S+$/,
  /^\d+(?:\.\d)? (?:B|KB)$/,
  /^(?:just now|\d+ (?:min|mins|hour|hours|day|days) ago)$/,
];

const CONFIG = {
  csrf: "x",
  auth_mode: "none",
  username: null,
  terminal_backend: "ws",
  // An AI endpoint is set: the gallery's "Something else" offers its field, not the setup note.
  pulse: { configured: true, window_days: 1 },
  new_session_engines: ["claude"],
  onboarded: true,
  agent_defaults: { default_engine: "claude", bypass: false },
  // The map opens with the project's sector expanded, so its unit cards are on screen.
  overview_expanded: [`project:${PROJECT.id}`],
  projects_hidden: [],
  project_names: {},
};

async function instance(page: Page, lang: "en" | "de") {
  // Reverse registration order: the catch-all first (Playwright matches the newest first).
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  await mockRoster(page);
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({
      json: {
        sessions: SESSIONS,
        total: SESSIONS.length,
        next_offset: null,
        facets: { projects: [{ kind: "project", ...PROJECT }], engines: ["claude"] },
      },
    }),
  );
  await page.route(/\/api\/projects(\?.*)?$/, (r) =>
    r.fulfill({
      json: {
        projects: [
          { ...PROJECT, color: "", folders: [CWD], default_folder: CWD, archived: false, created_at: 0, session_count: 2 },
        ],
      },
    }),
  );
  await page.route(/\/api\/folders(\?.*)?$/, (r) => r.fulfill({ json: { folders: [{ cwd: CWD, label: "orbital-api" }] } }));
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
  await page.route(new RegExp(`${WORKFLOWS_API}(/[^?]*)?(\\?.*)?$`), (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.slice(WORKFLOWS_API.length);
    if (path === "/definitions") return route.fulfill({ json: DEFINITIONS });
    if (path === "/preview" && req.method() === "POST")
      return route.fulfill({ json: { ...PREVIEW, answers: (req.postDataJSON() as Json).answers } });
    if (path === "" && req.method() === "GET") return route.fulfill({ json: { workflows: WORKFLOWS } });
    const w = WORKFLOWS.find((x) => path === `/${x.id}`);
    if (w && req.method() === "GET") return route.fulfill({ json: w });
    return route.fulfill({ status: 404, json: { detail: "no such workflow" } });
  });
  await mockWebhooks(page, [SHOP, STATUS]);
  await page.route(/\/api\/gallery(\/refresh)?$/, (r) => r.fulfill({ json: LISTING }));
  await page.route(/\/api\/playbooks(\?.*)?$/, (r) => r.fulfill({ json: HELD }));
  await page.route(/\/api\/library\/skills(\?.*)?$/, (r) => r.fulfill({ json: { skills: [] } }));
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
    name: "the workflow gallery",
    path: WORKFLOWS_PATH,
    root: '[data-testid="workflows-page"]',
    ready: async (page) => {
      await expect(page.getByTestId("workflow-card")).toHaveCount(DEFS.length);
      await expect(page.getByTestId("workflow-card-in-use")).toHaveCount(DEFS.length);
      await expect(page.getByTestId("workflows-filter-all")).toBeVisible();
      await expect(page.getByTestId("workflow-else")).toBeVisible();
      await expect(page.getByTestId("workflows-something-else")).toBeVisible();
    },
  },
  {
    name: "a workflow's setup, answered",
    path: workflowSetupPath(REPORT.id),
    root: '[data-testid="workflow-setup-page"]',
    ready: async (page) => {
      await page.getByTestId("wf-q-topic").fill("GPU prices in Europe");
      await expect(page.getByTestId("workflow-setup-lines")).toHaveAttribute("data-current", "true");
      await expect(page.getByTestId("workflow-setup-lines").locator("li")).toHaveCount(LINES.length);
      await expect(page.getByTestId("workflow-setup-specialist")).toBeVisible();
      await expect(page.getByTestId("workflow-block-place")).toHaveCount(PLANNED.length);
      await expect(page.getByTestId("wf-kept-when")).toBeVisible();
      await expect(page.getByTestId("workflow-setup-confirm")).toBeEnabled();
    },
  },
  {
    name: "a workflow's setup that needs something first",
    path: workflowSetupPath(PRICE.id),
    root: '[data-testid="workflow-setup-page"]',
    ready: async (page) => {
      await expect(page.locator(`[data-testid="workflow-needs"] [data-need="${NEEDS[0].code}"]`)).toBeVisible();
      await expect(page.getByTestId("workflow-needs-recheck")).toBeVisible();
    },
  },
  {
    name: "a workflow whose setup did not finish",
    path: workflowPath(UNFINISHED.id),
    root: '[data-testid="workflow-page"]',
    ready: async (page) => {
      await expect(page.getByTestId("workflow-unfinished").locator("li")).toHaveCount(PARTS.length);
      await expect(page.getByTestId("workflow-continue")).toBeVisible();
      await expect(page.getByTestId("workflow-discard")).toBeVisible();
    },
  },
  {
    name: "a workflow whose automation was deleted",
    path: workflowPath(GONE.id),
    root: '[data-testid="workflow-page"]',
    ready: async (page) => {
      await expect(page.getByTestId("workflow-gone")).toBeVisible();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(GONE.title);
    },
  },
  {
    name: "the webhooks list",
    path: WEBHOOKS_PATH,
    root: '[data-testid="webhooks-page"]',
    ready: async (page) => {
      await expect(page.getByTestId("webhook-row")).toHaveCount(2);
      await expect(page.getByTestId("webhook-row-meta")).toHaveCount(2);
      await expect(page.getByTestId("page-tabs")).toBeVisible();
    },
  },
  {
    name: "a webhook that receives",
    path: webhookPath(SHOP.id),
    root: '[data-testid="webhook-detail"]',
    ready: async (page) => {
      await expect(page.getByTestId("webhook-name")).toHaveText(SHOP.name);
      await expect(page.getByTestId("webhook-field")).toHaveCount(PR_SHAPE.length);
      await expect(page.getByTestId("webhook-unsigned")).toBeVisible();
      await expect(page.getByTestId("webhook-user")).toHaveCount(1);
      await expect(page.getByTestId("webhook-delete-why")).toBeVisible();
    },
  },
  {
    name: "a webhook never delivered to",
    path: webhookPath(STATUS.id),
    root: '[data-testid="webhook-detail"]',
    ready: async (page) => {
      await expect(page.getByTestId("webhook-name")).toHaveText(STATUS.name);
      await expect(page.getByTestId("webhook-unused")).toBeVisible();
      await expect(page.getByTestId("webhook-last")).toBeVisible();
    },
  },
  {
    name: "the public gallery's playbooks",
    path: GALLERY_PLAYBOOKS_PATH,
    root: '[data-testid="content-gallery"]',
    ready: async (page) => {
      await expect(page.locator('[data-testid^="gallery-card-"]')).toHaveCount(3);
      await expect(page.getByTestId("in-your-library")).toHaveCount(1);
      await expect(page.getByTestId("gallery-listing")).toBeVisible();
      // The automatic check settled: Refresh is offered again, not "Checking…".
      await expect(page.getByTestId("gallery-listing").getByRole("button")).toBeEnabled();
    },
  },
  {
    name: "the overview map",
    path: "/overview",
    root: "[data-overview-map]",
    ready: async (page) => {
      await expect(page.locator(".tr-overview .tr-ov-chip")).toHaveCount(SESSIONS.length);
      await expect(page.locator('[data-map-count="sectors"]')).toHaveText("1");
      await expect(page.locator('[data-map-count="units"]')).toHaveText(String(SESSIONS.length));
      await expect(page.locator(".tr-ov-group")).toHaveCount(1);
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
