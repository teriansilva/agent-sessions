/** The language sweep over the Library, which L1's eighth extraction moved into catalogs (#2614,
 *  #2814), on mobile 390 and desktop 1280: Playbooks, one playbook's page and its editor,
 *  Templates and one template's editor, Variables, Specialists and the new-specialist editor,
 *  Skills, Memory and Mission plans (the `playbooks`, `playbookEditor`, `templates`, `variables`,
 *  `specialists`, `skills`, `memory` and `missionPlans` namespaces, and the Library's shared frame).
 *
 *  - In the `en-XA` pseudo-locale (every message bracketed, about 40 % longer) no copy reads plain
 *    English: what does is text no catalog holds. Data is ignored by pattern.
 *  - In `en-XA` and in German nothing is cut or spills out of its box.
 *
 *  The server is mocked with the fixtures the Library's feature specs use: every API answers an
 *  empty object unless a screen reads it. */
import { expect, test, type Page } from "@playwright/test";

import {
  MEMORY_PATH,
  MISSION_PLANS_PATH,
  PLAYBOOKS_PATH,
  SKILLS_PATH,
  SPECIALIST_NEW_PATH,
  SPECIALISTS_PATH,
  TEMPLATES_PATH,
  VARIABLES_PATH,
  playbookEditPath,
  playbookPath,
} from "../src/lib/routes";
import { findOverflow, findUntranslated, usePseudoLocale } from "./i18nSweep";
import { mockFlowParts, PARTS } from "./flowParts";
import { mockRoster, ROSTER } from "./roster";

const NOW = Math.floor(Date.now() / 1000);
const ENGINE = "claude";
const MODEL = "claude-opus-5";

// --- Playbooks (from `playbook-editor.spec.ts`) ----------------------------------------------------

const REV = "a".repeat(64);
const PLAYBOOK = {
  id: "team-flow",
  name: "Team flow",
  summary: "Build a change, then have it reviewed.",
  publisher: "Team",
  version: "1.0.0",
  domain: "development",
};
const STEPS = [
  {
    id: "build",
    title: "Implement",
    actor: { kind: "agent", engine: ENGINE, model: MODEL },
    checklist: [{ key: "built", title: "Built", probe: "supervisor_judged" }],
  },
  {
    id: "review",
    title: "Independent review",
    actor: { kind: "external", label: "Reviewer" },
    after: ["build"],
    checklist: [{ key: "approved", title: "Approved", probe: "supervisor_judged" }],
  },
];
const FLOW = { format: 2, title: "Review loop", steps: STEPS };
const MANIFEST = {
  format: 2,
  identity: { id: PLAYBOOK.id, name: PLAYBOOK.name, summary: PLAYBOOK.summary, publisher: PLAYBOOK.publisher, version: PLAYBOOK.version, domain: PLAYBOOK.domain },
  flows: { default: "main" },
  variables: [{ name: "repo", type: "text", required: true }],
};
const README = "Build the change, then hand it to a reviewer.";
const AGENTS_FILE = "template/AGENTS.md";
const AGENTS_TEXT = "Keep every change small.";
const FILES = {
  "playbook.toml": "# manifest",
  "flows/main.toml": "# flow",
  "README.md": README,
  [AGENTS_FILE]: AGENTS_TEXT,
};
const PLAYBOOK_DETAIL = {
  ...PLAYBOOK,
  source: "local",
  editable: true,
  ok: true,
  error: null,
  default: false,
  revision: REV,
  recovery_total: 0,
  revertible: false,
  files: FILES,
  documents: { "playbook.toml": MANIFEST, "flows/main.toml": FLOW },
  readme: README,
  flows: [{ id: "main", ...FLOW }],
  ships: { materials: 0, runbooks: 0, templates: 1, variables: 1 },
  requires: { binaries: ["git"], connections: [] },
  requires_present: { binaries: { git: true } },
  connections: [],
  capabilities: [],
};
const SCHEMA = {
  agents: ["claude", "codex"],
  actors: ["agent", "external", "none", "operator"],
  memory: ["none", "read", "read-write"],
  distinct: ["session", "engine", "model"],
  distinct_role: ["engine", "model", "specialist"],
  grades: ["fast", "strong", "frontier"],
  skills: [
    { id: "forgejo-pr-flow", label: "Forgejo PR flow" },
    { id: "code-review", label: "Code review" },
  ],
  variable_types: ["text", "url", "enum", "bool", "int", "path"],
  probes: {
    supervisor_judged: { outputs: [], args: {} },
    none: { outputs: [], args: {} },
  },
  limits: { flows: 20, steps: 30, items: 12, variables: 32, distinct: 8, rework_min: 1, rework_max: 10 },
};

// --- Templates (from `templates.spec.ts`) ----------------------------------------------------------

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const IMAGE_PATH = "/home/u/.agent-sessions/uploads/20260903-1-shot.png";
const TEMPLATE_LIMITS = {
  name_max: 120,
  description_max: 300,
  tags_max: 8,
  body_max: 100_000,
  fields_max: 12,
  label_max: 60,
  default_max: 500,
  images_max: 8,
  image_suffixes: [".gif", ".jpeg", ".jpg", ".png", ".webp"],
};
const TEMPLATE = {
  id: "pr-review",
  name: "PR review checklist",
  description: "Review a PR against the checklist.",
  tags: ["review", "forgejo"],
  body: "Review PR {{pr_url}} against our checklist.",
  fields: [{ name: "pr_url", label: "PR link", default: "", required: true }],
  images: [{ name: "shot.png", path: IMAGE_PATH }],
  created_at: NOW - 30 * 86400,
  updated_at: NOW - 3 * 86400,
  used_count: 14,
  last_used_at: NOW - 2 * 86400,
};

// --- Variables (from `variables-secrets.spec.ts`) --------------------------------------------------

const VARIABLE_LIMITS = { value_max: 2000, name_max: 32, secret_min: 8 };
const TEXT_VARIABLE = {
  id: "id-host",
  name: "default_branch",
  kind: "text",
  definition: { value_type: "text", label: "default_branch" },
  set: true,
  value: "main",
  created_at: 1,
  updated_at: 10,
};
const SECRET = {
  id: "id-tok",
  name: "forgejo_token",
  kind: "secret",
  definition: { value_type: "text", label: "forgejo_token" },
  set: true,
  needs_reentry: false,
  agent_access: false,
  projects: [],
  created_at: 1,
  updated_at: 10,
};

// --- Specialists and skills (from `specialists.spec.ts`) -------------------------------------------

const skill = (id: string, name: string, revision = `r-${id}-2`) => ({
  id,
  revision,
  files: { "SKILL.md": `---\nname: ${name}\ndescription: ${name}\n---\n` },
  editable: true,
});
const SKILLS = [skill("tdd", "Test-driven development"), skill("git-hygiene", "Git hygiene")];
const SKILL_NAMES = ["Test-driven development", "Git hygiene"];
const SPECIALIST_TEMPLATES = [
  { id: "intern", title: "Intern", summary: "Small chores.", grade: "fast", skills: [] },
  { id: "implementer", title: "Implementer", summary: "Builds to acceptance criteria.", grade: "strong", skills: ["tdd"] },
];
const SPECIALIST = {
  id: "implementer",
  revision: 3,
  archived: false,
  grade: "strong",
  live: 1,
  skills_missing: ["ledger-rules"],
  skills_outdated: [],
  current: {
    version: 2,
    title: "Implementer",
    summary: "Builds a phase to its acceptance criteria.",
    skills: [
      { id: "tdd", revision: "r-tdd-2" },
      { id: "ledger-rules", revision: "r-x" },
    ],
    engine: ENGINE,
    model: MODEL,
    effort: null,
    capacity: 2,
    created_at: 1,
  },
};
const SPECIALIST_LIST = {
  specialists: [SPECIALIST],
  templates: SPECIALIST_TEMPLATES,
  max_instances: 6,
  live_total: 1,
  reserved_automations: 1,
  reserved_effective: 1,
  scope: {
    classes: ["shell", "file_read", "file_write", "web", "subagents"],
    builtin_servers: ["battlelab_memory", "battlelab_secrets", "battlelab_hq", "battlelab_shelf", "battlelab_artifacts"],
    enforcing_kinds: ["claude-mcp-config-flag"],
  },
};
const MCP_SERVERS = [{ id: "m1", name: "forgejo" }];

// --- Memory (from `memory.spec.ts`) ----------------------------------------------------------------

const PID = "p-1a2b3c4d";
const CLAUDE = { key: "claude:11111111-1111-4111-8111-111111111111", engine: "claude", kind: "terminal", resolved: true };
const CODEX_API = { key: "codex-api:22222222-2222-4222-8222-222222222222", engine: "codex-api", kind: "api", resolved: true };
const UNRESOLVED = { key: "", engine: "codex", kind: "terminal", resolved: false };
const PROJECTS = [
  { id: PID, name: "agent-sessions", color: "", enabled: true, notes: 2, pending: 1, quarantined: 1, last_write: NOW },
  { id: "p-99999999", name: "docs-site", color: "", enabled: false, notes: 0, pending: 0, quarantined: 0, last_write: null },
];
const NOTES = [
  { slug: "typed-ids", name: "Scopes are typed ids", description: "never names", type: "decision", body: "Use the project entity id. See [[inbox-nofollow]].", size: 52, created: NOW - 600, updated: NOW - 240, session: CLAUDE, links: ["inbox-nofollow"] },
  { slug: "inbox-nofollow", name: "Inbox files: O_NOFOLLOW", description: "refuse symlinks", type: "pitfall", body: "Open every inbox file with O_NOFOLLOW.", size: 40, created: NOW - 1200, updated: NOW - 1200, session: CODEX_API, links: [] },
];
const PENDING = { filename: "paste-gotcha.md", size: 1200, at: NOW - 5, session: CLAUDE };
const REFUSED = { filename: "whole-transcript.md", reason: "larger than 4 KiB", size: 61000, at: NOW - 60, session: CODEX_API };
const QUARANTINED = { id: 7, filename: "deploy-notes.md", reason: "looks like a credential", size: 90, at: NOW - 30, masked: "████████ (withheld)", session: UNRESOLVED };
const MEMORY_VIEW = {
  project: { id: PID, name: "agent-sessions", color: "" },
  enabled: true,
  notes: NOTES,
  pending: [PENDING],
  refused: [REFUSED],
  quarantine: [QUARANTINED],
  withheld: { notes: 0, reason: "" },
  instructions: "If `$BATTLELAB_MEMORY` is set, read `$BATTLELAB_MEMORY/MEMORY.md` before a task.",
  limits: { note_bytes: 4096, notes: 200, inbox_files: 20 },
  specialist: null,
  notebooks: [{ scope: `${PID}~implementer`, specialist: "implementer", title: "Implementer", notes: 1 }],
};
const IMPORT_PREVIEW = {
  sources: [
    {
      id: "s-here",
      engine: "claude",
      label: "Claude Code",
      path: "~/.claude/projects/-home-u-agent-sessions/memory",
      relation: "this folder",
      files: 12,
      over_agent_size: 0,
      over_cap: 0,
      beyond_max_files: 0,
      state: "ok",
      reason: "",
    },
  ],
  last: null,
  held: [],
};

// --- What may show untranslated ---------------------------------------------------------------------

const exactly = (s: string) => new RegExp(`^${s.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);

type RosterRow = { id: string; label?: string; display?: { name?: string; badge?: string } };
const AGENT_NAMES = [
  ...new Set(
    (ROSTER.engines as RosterRow[]).flatMap((e) => [e.id, e.label ?? "", e.display?.name ?? "", e.display?.badge ?? ""]),
  ),
].filter((s) => /[A-Za-z]{2}/.test(s));

/** What the sweep may show untranslated, and why:
 *  - the playbook's name, summary, flow and step titles, its external actor's label, checklist
 *    titles, README, shipped file names and text, its input (`{{repo}}`) and the binary it needs
 *    (`git`): the operator's data, from the playbook's own files;
 *  - the authoring schema's skill labels and the specialists' and skills' titles, summaries,
 *    skill ids and skill names (each SKILL.md's `name:`), the MCP server's name: data the server
 *    lists;
 *  - the template's name, description, tags, body (shown verbatim in the preview, its `{{field}}`
 *    left in) and its image's stored path;
 *  - the variables' names and the text variable's value, and a variable's value type id
 *    (`text`), which the row shows as the server names it;
 *  - the memory notes' names, the projects' names, inbox file names, the server's reasons for a
 *    refused or quarantined file and the quarantined file's masked text, the specialist
 *    notebook's title, and a writer's launch path (`terminal` / `api`), which the list shows as
 *    the server names it;
 *  - the agents' names, ids and badges, and the model id, from their manifests;
 *  - a row's age (`relTime` in `lib/format`), which moves with the `lib` batch. */
/** Two saved mission plans, as `GET /api/mission-plans` lists them (`e2e/mission-plans.spec.ts`). */
const plan = (id: string, title: string, over: Record<string, unknown> = {}) => ({
  id,
  title,
  version: 1,
  revision: 1,
  archived: false,
  summary: "",
  origin_kind: "mission",
  created_at: 1_700_000_000,
  updated_at: 1_700_000_000,
  counts: { objectives: 3, slots: 3, steps: 8 },
  ...over,
});
const PLANS = [
  plan("plan-1a2b3c4d", "Monthly invoice run", { summary: "Collect, file, reconcile." }),
  plan("plan-5e6f7a8b", "Ship a change with review", { origin_kind: "file" }),
];

const DATA = [
  ...[PLAYBOOK.name, PLAYBOOK.summary, FLOW.title, ...STEPS.map((s) => s.title), "Reviewer"].map(exactly),
  ...PARTS.nodes.flatMap((n) => (n.label ? [n.label, ...(n.step?.role?.skills ?? [])] : [])).map(exactly),
  ...STEPS.flatMap((s) => s.checklist.map((c) => exactly(c.title))),
  exactly(README),
  exactly(AGENTS_FILE),
  exactly(AGENTS_TEXT),
  ...Object.keys(FILES).map(exactly),
  /^\{\{repo\}\}$/,
  /^git$/,
  ...SCHEMA.skills.map((s) => exactly(s.label)),
  exactly(TEMPLATE.name),
  exactly(TEMPLATE.description),
  ...TEMPLATE.tags.map(exactly),
  exactly(TEMPLATE.body),
  exactly(IMAGE_PATH),
  ...[TEXT_VARIABLE.name, TEXT_VARIABLE.value, SECRET.name].map(exactly),
  /^text$/,
  ...[SPECIALIST.current.title, SPECIALIST.current.summary].map(exactly),
  ...SPECIALIST_TEMPLATES.flatMap((t) => [exactly(t.title), exactly(t.summary)]),
  ...[...SKILLS.map((s) => s.id), "ledger-rules", ...SKILL_NAMES].map(exactly),
  ...MCP_SERVERS.map((s) => exactly(s.name)),
  ...NOTES.map((n) => exactly(n.name)),
  ...PROJECTS.map((p) => exactly(p.name)),
  ...[PENDING.filename, REFUSED.filename, REFUSED.reason, QUARANTINED.filename, QUARANTINED.reason, QUARANTINED.masked].map(exactly),
  /^(terminal|api)$/,
  ...AGENT_NAMES.map(exactly),
  exactly(MODEL),
  ...PLANS.flatMap((p) => [exactly(p.title), ...(p.summary ? [exactly(p.summary)] : [])]),
  // relTime stays English until the lib batch (L2); the meta line joins it after other parts with " · ".
  /^(?:· )*(just now|\d+ (min|mins|hour|hours|day|days) ago)$/,
];

const CONFIG = {
  csrf: "x",
  new_session_engines: [],
  terminal_backend: "ws",
  auth_mode: "single-user",
  username: "ada",
  two_factor_enabled: false,
  overview_expanded: [],
  projects_hidden: [],
  onboarded: true,
  agent_defaults: { default_engine: "claude", bypass: false },
  clusters: { enabled: false, agent_tool: true, interval_minutes: 30, configured: true },
  model_grades: { [ENGINE]: { [MODEL]: "strong" } },
  model_grades_rev: 1,
};

async function instance(page: Page, lang: "en" | "de") {
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  await mockRoster(page);
  // The shell's reads.
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({ json: { sessions: [], next_offset: null, total: 0, facets: { projects: [], engines: [] } } }),
  );
  await page.route(/\/api\/projects(\?.*)?$/, (r) => r.fulfill({ json: { projects: [] } }));
  await page.route(/\/api\/folders(\?.*)?$/, (r) => r.fulfill({ json: { folders: [] } }));
  await page.route("**/api/system", (r) => r.fulfill({ json: { os: "Linux", cpus: 8, python: "3.11" } }));
  await page.route(/\/api\/pulse$/, (r) => r.fulfill({ json: { cards: [], generated_at: 1, window_days: 3 } }));
  await page.route("**/api/pulse/notifications**", (r) =>
    r.fulfill({ json: { notifications: [], unread: 0, uncertain: 0, settled: [] } }),
  );
  await page.route("**/api/missions**", (r) =>
    r.fulfill({ json: { missions: [], total: 0, next_offset: null, facets: { projects: [], states: [] } } }),
  );
  await page.route("**/api/agents/usage", (r) =>
    r.fulfill({ json: { budgets: { threshold_pct: 90, notify: true, engines: {} }, agents: [] } }),
  );
  await page.route(/\/api\/automations(\?.*)?$/, (r) => r.fulfill({ json: { automations: [] } }));
  // What every Library screen reads beside its own list: copies made from a file, and what paired
  // instances share here (none).
  await page.route("**/api/share/imports", (r) => r.fulfill({ json: { imports: {} } }));
  await page.route("**/api/federation/library/shared", (r) =>
    r.fulfill({ json: { shared: [], mirrored: [], owner: true } }),
  );
  await mockFlowParts(page);
  // Playbooks: the list, one playbook, its deployments (none) and the authoring schema.
  await page.route("**/api/playbooks**", (r) => {
    const path = new URL(r.request().url()).pathname;
    if (path.endsWith("/authoring/schema")) return r.fulfill({ json: SCHEMA });
    if (path.endsWith("/projects"))
      return r.fulfill({ json: { playbook_id: PLAYBOOK.id, revision: REV, projects: [] } });
    if (path === "/api/playbooks")
      return r.fulfill({ json: { playbooks: [PLAYBOOK_DETAIL], default: null, recovery_total: 0 } });
    if (path === `/api/playbooks/${PLAYBOOK.id}`) return r.fulfill({ json: PLAYBOOK_DETAIL });
    return r.fulfill({ status: 404, json: { detail: "not mocked" } });
  });
  // Templates, the template variables library (empty) and the template's image.
  await page.route(/\/api\/templates(\?.*)?$/, (r) =>
    r.fulfill({ json: { templates: [TEMPLATE], limits: TEMPLATE_LIMITS } }),
  );
  await page.route(/\/api\/template-variables(\?.*)?$/, (r) =>
    r.fulfill({ json: { variables: [], limits: { value_max: 2000, name_max: 32 } } }),
  );
  await page.route("**/api/uploads/*", (r) => r.fulfill({ status: 200, contentType: "image/png", body: PNG }));
  // Variables, and the secret-sharing reads beside them (no peers, nothing shared).
  await page.route(/\/api\/variables(\?.*)?$/, (r) =>
    r.fulfill({
      json: { variables: [TEXT_VARIABLE, SECRET], collections: [], migration_required: false, limits: VARIABLE_LIMITS },
    }),
  );
  await page.route("**/api/federation", (r) => r.fulfill({ json: { peers: [] } }));
  await page.route("**/api/federation/variable-grants", (r) =>
    r.fulfill({ json: { grants: [], risk: "", level: "use", value_max_bytes: 4096, default_expires_in: 86400 } }),
  );
  await page.route("**/api/federation/shared-variables", (r) => r.fulfill({ json: { variables: [], refusals: {} } }));
  // Specialists, skills and the MCP servers a scope may name.
  await page.route(/\/api\/specialists(\?.*)?$/, (r) => r.fulfill({ json: SPECIALIST_LIST }));
  await page.route(/\/api\/library\/skills(\?.*)?$/, (r) => r.fulfill({ json: { skills: SKILLS } }));
  await page.route(/\/api\/mcp\/servers(\?.*)?$/, (r) => r.fulfill({ json: { servers: MCP_SERVERS } }));
  // Memory: the projects, one project's notebook, the pass that takes in the inbox, the import
  // preview.
  await page.route(/\/api\/memory(\/.*)?(\?.*)?$/, (r) => {
    const path = new URL(r.request().url()).pathname;
    if (path === "/api/memory") return r.fulfill({ json: { projects: PROJECTS } });
    if (path === `/api/memory/${PID}`) return r.fulfill({ json: MEMORY_VIEW });
    if (path === `/api/memory/${PID}/ingest`)
      return r.fulfill({ json: { notes: 0, quarantined: 0, refused: 0, dropped: 0 } });
    if (path === `/api/memory/${PID}/import`) return r.fulfill({ json: IMPORT_PREVIEW });
    return r.fulfill({ status: 404, json: { detail: "not mocked" } });
  });
  // Registered last, so it wins over the catch-all (Playwright matches the newest first).
  await page.route("**/api/mission-plans**", (r) => r.fulfill({ json: { plans: PLANS } }));
  await page.route("**/api/config", (r) => r.fulfill({ json: { ...CONFIG, ui_language: lang } }));
}

const visibleText = (page: Page, text: string) =>
  page.getByText(text, { exact: true }).filter({ visible: true }).first();

const SCREENS: { name: string; path: string; ready: (page: Page) => Promise<void> }[] = [
  {
    name: "Library → Playbooks",
    path: PLAYBOOKS_PATH,
    ready: async (page) => {
      await expect(page.getByTestId("playbook-card-team-flow")).toBeVisible();
    },
  },
  {
    name: "a playbook's page",
    path: playbookPath(PLAYBOOK.id),
    ready: async (page) => {
      await expect(page.getByTestId("playbook-detail")).toBeVisible();
      await expect(page.getByRole("heading", { level: 1, name: PLAYBOOK.name })).toBeVisible();
      await expect(visibleText(page, STEPS[1].title)).toBeVisible();
    },
  },
  {
    name: "the playbook editor",
    path: playbookEditPath(PLAYBOOK.id),
    ready: async (page) => {
      await expect(page.locator('[data-part="specialist:tester"]')).toBeAttached();
      await expect(page.locator('.react-flow__node[data-id="build"]')).toContainText(STEPS[0].title);
    },
  },
  {
    name: "Templates",
    path: TEMPLATES_PATH,
    ready: async (page) => {
      await expect(page.locator(`[data-template-id="${TEMPLATE.id}"]`)).toBeVisible();
      await expect(page.getByRole("link", { name: TEMPLATE.name, exact: true })).toBeVisible();
    },
  },
  {
    name: "a template's editor",
    path: `${TEMPLATES_PATH}/${TEMPLATE.id}`,
    ready: async (page) => {
      await expect(page.locator("#tpl-name")).toHaveValue(TEMPLATE.name);
    },
  },
  {
    name: "Library → Variables",
    path: VARIABLES_PATH,
    ready: async (page) => {
      await expect(page.getByRole("article", { name: TEXT_VARIABLE.name })).toBeVisible();
      await expect(page.getByRole("article", { name: SECRET.name })).toBeVisible();
    },
  },
  {
    name: "Library → Specialists",
    path: SPECIALISTS_PATH,
    ready: async (page) => {
      await expect(page.getByTestId(`specialist-card-${SPECIALIST.id}`)).toBeVisible();
      await expect(page.getByTestId("pool-capacity")).toBeVisible();
    },
  },
  {
    name: "the new-specialist editor",
    path: SPECIALIST_NEW_PATH,
    ready: async (page) => {
      await expect(page.getByTestId("specialist-editor")).toBeVisible();
      await expect(page.getByRole("button", { name: /Implementer/ })).toBeVisible();
    },
  },
  {
    name: "Library → Skills",
    path: SKILLS_PATH,
    ready: async (page) => {
      await expect(page.getByTestId("skill-card-tdd")).toBeVisible();
    },
  },
  {
    name: "Library → Memory",
    path: MEMORY_PATH,
    ready: async (page) => {
      await expect(visibleText(page, NOTES[0].name)).toBeVisible();
    },
  },
  {
    name: "Library → Mission plans",
    path: MISSION_PLANS_PATH,
    ready: async (page) => {
      await expect(page.getByTestId("mission-plan-card-plan-1a2b3c4d")).toBeVisible();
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
    expect(await findUntranslated(page, "body", DATA), "plain English on screen").toEqual([]);
    expect(await findOverflow(page), "cut or spilling text").toEqual([]);
  });

  test(`${screen.name}: in German nothing is cut`, async ({ page }) => {
    await instance(page, "de");
    await page.goto(screen.path);
    await screen.ready(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await page.waitForTimeout(500);
    expect(await findOverflow(page), "cut or spilling text").toEqual([]);
  });
}
