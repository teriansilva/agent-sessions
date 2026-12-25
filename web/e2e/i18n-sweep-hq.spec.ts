/** The language sweep over HQ, which L1's last HQ extraction moved into catalogs (#2614), on mobile
 *  390 and desktop 1280: the HQ sidebar opened over the dashboard on a conversation with one HQ
 *  reply and one staged card, HQ's page with its conversation list (`/hq`) and with one
 *  conversation open, Notifications (`/hq/d`), the dashboard's Needs you list with one entry, and
 *  the HQ tasks strip the top bar's working mark opens, with one running and one queued task (the
 *  `hqConsole`, `hqSteps`, `hqCards`, `hqLibrary`, `needsYou`, `hqPage`, `hqTasks` and `call`
 *  namespaces).
 *
 *  - In the `en-XA` pseudo-locale (every message bracketed, about 40 % longer) no copy reads plain
 *    English: what does is text no catalog holds. Data is ignored by pattern.
 *  - In `en-XA` and in German nothing is cut or spills out of its box.
 *
 *  Each screen is checked inside its own surface (`root`): the sidebar, the Needs you section and
 *  the tasks popover or sheet sit over the dashboard, whose tiles are another batch's copy; the
 *  HQ page and Notifications are whole pages and are checked whole.
 *
 *  The conversations are `askStream.ts`'s fake, the roster is the stock one (`hqRoster.ts`); the
 *  card, the Needs you row, the bell's rows and HQ's line, and the task list are the shapes
 *  `ask-operations.spec.ts`, `ask-needs-you.spec.ts`, `hq-notifications.spec.ts` and
 *  `hq-tasks.spec.ts` mock (copied: a spec file can't be imported without registering its tests),
 *  read only. Every other API answers an empty object unless a screen reads it. Not swept: a
 *  call in progress (the `call` namespace's call layer needs a live voice socket, so only its
 *  call button in the console's head is on screen), the Needs you details dialog and the
 *  sidebar's switcher menu (each needs a tap past the screen's first state). */
import { expect, test, type Page } from "@playwright/test";

import { HQ_TASKS_API } from "../src/lib/apiPaths";
import { DASHBOARD_PATH, HQ_DISPATCHES_PATH, HQ_PATH, hqConversationPath } from "../src/lib/routes";
import { openAsk } from "./askSidebar";
import { mockAskConversations, turnOf, type FakeConversation } from "./askStream";
import { HQ_ROSTER, mockHqRoster } from "./hqRoster";
import { findOverflow, findUntranslated, usePseudoLocale } from "./i18nSweep";
import { mockRoster, ROSTER } from "./roster";
import { openHqList } from "./hqList";

/** Now, so every time a screen shows reads "today": an older row's date is the browser's own
 *  `toLocaleDateString` (`Dec 22`), not a catalog message, on the HQ list, Notifications' day
 *  heads and the switcher. Today's reads from the catalog. */
const NOW = Math.floor(Date.now() / 1000);
const CONTACT = "africa-woman";

// --- The conversations: one with HQ's reply and a staged card, one HQ started itself -------------

const A = "ask_" + "a".repeat(32);
const B = "ask_" + "b".repeat(32);
const AID = "a".repeat(32);

/** A staged operation card, as `ask-operations.spec.ts` mocks it: the server words its action
 *  (`label`, `verb`), its target and what it does. */
const CARD = {
  action_id: AID,
  kind: "operation",
  op: "session.archive",
  risk: "reversible",
  label: "Archive",
  verb: "Archive",
  title: "docs-site: rewrite the install guide",
  text: "Stops its agent and moves it to the archive. You can unarchive it later.",
  needs: [],
  state: "pending",
  summary: "",
  reason: "",
  can_confirm: true,
  can_dismiss: true,
};
const QUESTION = "Archive the docs session, it is finished";
const ANSWER = "I found the docs session. Confirm the archive on the card below.";
const B_TITLE = "Morning check of the release train";
const B_QUESTION = "Is the release train on time today?";
const B_ANSWER = "Two of the three checks are green; the docs build is still running.";
const INSTRUCTION = "Every morning, check the release train and tell me what is late.";

function conversations(): FakeConversation[] {
  const staged = { ...turnOf(QUESTION, { answer: ANSWER }), contact: CONTACT, proposals: [CARD] };
  const started = { ...turnOf(B_QUESTION, { answer: B_ANSWER }), contact: CONTACT };
  return [
    { id: A, created_at: NOW - 120, updated_at: NOW, turns: [staged] },
    {
      id: B,
      created_at: NOW - 600,
      updated_at: NOW - 1,
      turns: [started],
      title: B_TITLE,
      started_by_hq: { instruction: INSTRUCTION },
      unread: true,
    },
  ];
}

// --- Needs you (the shapes of `ask-needs-you.spec.ts`): one session waiting on a choice ----------

const SESSION = "claude:aaaaaaaa-0000-4000-8000-00000000000a";
const MENU = {
  engine: "claude",
  question: "How should I proceed?",
  options: [
    { n: 1, label: "Keep the retry", selected: true },
    { n: 2, label: "Delete it", selected: false },
  ],
};
const NEEDS_ROW = {
  id: SESSION,
  engine: "claude",
  title: "api: rebase onto main",
  project: { id: "p1", name: "agent-sessions" },
  last_activity: NOW - 60,
  since: NOW - 60,
  reason: "waiting on you",
  summary: "",
  flagged: true,
  kind: "choice",
  menu: MENU,
  action: { id: "act-choose", verb: "choose", state: "proposed", option: 2, can_approve: true, can_reject: true, menu: MENU },
};
const NEEDS_YOU = {
  rows: [NEEDS_ROW],
  total: 1,
  total_unfiltered: 1,
  needs_you_ids: [SESSION],
  truncated: false,
  facets: { engines: ["claude"], projects: [NEEDS_ROW.project] },
  window_days: 1,
};

// --- Notifications (the shapes of `hq-notifications.spec.ts`): one line of HQ's over two events, a
// live row inside it, a member no longer in the bell, and a row HQ wrote nothing about ------------

const UUID = "11111111-1111-4111-8111-111111111111";
const BUNDLE = "d_" + (1).toString(16).padStart(16, "0");
const NY_TAG = `needs-you:claude:${UUID}:1`;
const AUTO_TAG = "automation:nightlydocs:r1";
const LINE = "Two in a minute: a Claude Code session in agent-sessions is waiting on you, and the nightly docs automation failed.";
const MEMBERS = [
  { class: "needs you", title: "docs: connectors guide", reason: "", link: `/s/claude/${UUID}`, ts: NOW - 90, tag: NY_TAG },
  {
    class: "automation failed",
    title: "Automation failed: nightly docs",
    reason: "refused: the scope did not match",
    link: "/mission/automations/nightlydocs",
    ts: NOW - 120,
    tag: AUTO_TAG,
  },
];
const DISPATCH = {
  id: BUNDLE,
  at: NOW - 60,
  opened_at: NOW - 120,
  line: LINE,
  contact: "General Amara Okafor",
  by: "Gen. Okafor",
  members: MEMBERS,
};
const BELL_ROWS = [
  {
    id: "n-solo",
    ts: NOW - 30,
    read: false,
    title: "Automation failed: weekly report",
    project: "",
    reason: "failed: timeout",
    session_id: "",
    engine: "",
    action_id: "automation:weekly:r9",
  },
  {
    id: "n-docs",
    ts: NOW - 90,
    read: false,
    title: MEMBERS[0].title,
    project: "docs-site",
    reason: "Asks you a question",
    session_id: `claude:${UUID}`,
    engine: "claude",
    action_id: "",
    needs_you: true,
    dispatch: { id: BUNDLE, line: LINE, by: DISPATCH.by, bundled: MEMBERS.length, tag: NY_TAG },
  },
];
const NOTIFICATIONS = { notifications: BELL_ROWS, unread: BELL_ROWS.length, uncertain: 0, settled: [] };

// --- HQ's tasks (the shapes of `hq-tasks.spec.ts`): one running, one queued, one answered --------

const task = (over: { state: string; question: string } & Record<string, unknown>) => ({
  cid: A,
  turn_id: crypto.randomUUID(),
  via: null,
  conversation: "What changed in the map since yesterday?",
  steps: 0,
  step: null,
  stopping: false,
  asked_at: NOW - 60,
  started_at: null,
  ended_at: null,
  elapsed_ms: null,
  ...over,
});
const TASKS = {
  tasks: [
    task({
      state: "running",
      question: "How far are we with #1613 and who is working on it?",
      steps: 7,
      step: "session_status",
      started_at: NOW - 42,
      elapsed_ms: 42_000,
    }),
    task({ state: "queued", question: "And which sessions are blocked on review right now?" }),
  ],
  recent: [
    task({
      cid: B,
      state: "answered",
      question: B_QUESTION,
      conversation: B_TITLE,
      steps: 3,
      started_at: NOW - 300,
      ended_at: NOW - 240,
      elapsed_ms: 9_000,
    }),
  ],
  counts: { running: 1, queued: 1, question: 0 },
  queue_max: 3,
};
const NO_TASKS = { tasks: [], recent: [], counts: { running: 0, queued: 0, question: 0 }, queue_max: 3 };

// --- What may show untranslated ---------------------------------------------------------------------

const escape = (s: string) => s.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const exactly = (s: string) => new RegExp(`^${escape(s)}$`);
/** One or more of these data strings, joined the way a meta line joins them (`a · b`), with the
 *  separator that leads or ends a text node of its own (`claude` `· agent-sessions` `·`). */
const joined = (items: string[]) => {
  const one = `(?:${[...new Set(items.map((s) => s.trim()).filter(Boolean))].map(escape).join("|")})`;
  return new RegExp(`^·?\\s*${one}(?:\\s*·\\s*${one})*\\s*·?$`);
};

type RosterRow = { id: string; label?: string; display?: { name?: string; badge?: string } };
const AGENT_NAMES = [
  ...new Set(
    (ROSTER.engines as RosterRow[]).flatMap((e) => [e.id, e.label ?? "", e.display?.name ?? "", e.display?.badge ?? ""]),
  ),
].filter((s) => /[A-Za-z]{2}/.test(s));
const CONTACT_NAMES = HQ_ROSTER.contacts.flatMap((c) => [c.name, c.role]).filter((s) => /[A-Za-z]{2}/.test(s));
/** A row's age (`relTime` in `lib/format`), which moves with the `lib` batch. */
const AGE = "(?:just now|\\d+ (?:min|mins|hour|hours|day|days) ago)";

/** What the sweep may show untranslated, and why:
 *  - the conversations' titles, the operator's questions, HQ's answers and the instruction HQ
 *    started one from: the operator's and HQ's own words;
 *  - the staged card's action and button (`label`, `verb`), its target and what it does: worded
 *    by the server's operation catalog and shown verbatim;
 *  - the HQ contacts' names and regions, from the roster the server serves;
 *  - the Needs you row's session title, project, reason and the option its Approve names (agent
 *    text), and its meta line (agent id · project · age);
 *  - the bell's rows' titles, reasons and projects, HQ's line and its members' titles and
 *    reasons: notification text the server writes;
 *  - the tasks' questions and conversation titles;
 *  - the agents' names, ids and badges, from their manifests;
 *  - a row's age (`relTime`), which moves with the `lib` batch. */
const DATA = [
  ...[QUESTION, ANSWER, B_TITLE, B_QUESTION, B_ANSWER, INSTRUCTION].map(exactly),
  ...[CARD.label, CARD.verb, CARD.title, CARD.text].map(exactly),
  ...CONTACT_NAMES.map(exactly),
  ...[NEEDS_ROW.title, NEEDS_ROW.reason, ...MENU.options.map((o) => o.label)].map(exactly),
  ...BELL_ROWS.flatMap((r) => [r.title, r.reason]).map(exactly),
  exactly(LINE),
  ...MEMBERS.flatMap((m) => [m.title, m.reason]).filter(Boolean).map(exactly),
  ...[...TASKS.tasks, ...TASKS.recent].flatMap((t) => [t.question, t.conversation]).map(exactly),
  joined([...AGENT_NAMES, NEEDS_ROW.project.name, "docs-site"]),
  new RegExp(`^·?\\s*${AGE}$`),
  ...AGENT_NAMES.map(exactly),
];

const CONFIG = {
  csrf: "x",
  auth_mode: "none",
  username: null,
  terminal_backend: "ws",
  pulse: { configured: true, window_days: 1 },
  new_session_engines: ["claude"],
  onboarded: true,
  hq_contact: CONTACT,
  hq_contact_rev: 1,
  agent_defaults: { default_engine: "claude", bypass: false },
};

async function instance(page: Page, lang: "en" | "de", { tasks = false }: { tasks?: boolean } = {}) {
  // Reverse registration order: the catch-all first (Playwright matches the newest first).
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  await mockRoster(page);
  await mockHqRoster(page);
  // The shell's reads.
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({ json: { sessions: [], total: 0, next_offset: null, facets: { projects: [], engines: [] } } }),
  );
  await page.route(/\/api\/projects(\?.*)?$/, (r) => r.fulfill({ json: { projects: [] } }));
  await page.route(/\/api\/folders(\?.*)?$/, (r) => r.fulfill({ json: { folders: [] } }));
  await page.route(/\/api\/pulse$/, (r) => r.fulfill({ json: { cards: [], generated_at: 1, window_days: 1 } }));
  await page.route("**/api/missions**", (r) =>
    r.fulfill({ json: { missions: [], total: 0, next_offset: null, facets: { projects: [], states: [] } } }),
  );
  // The dashboard behind the sidebar, Needs you and the tasks strip: nothing running, no quota.
  await page.route(/\/api\/dashboard\/sessions/, (r) =>
    r.fulfill({
      json: {
        live: { health: "ok", total: 0, working: 0, by_engine: {}, rows: [] },
        recent: { total: 0, rows: [] },
      },
    }),
  );
  await page.route("**/api/agents/usage", (r) => r.fulfill({ json: { budgets: {}, agents: [] } }));
  await page.route(/\/api\/pulse\/recap(\?.*)?$/, (r) =>
    r.fulfill({
      json: { window_days: 1, source: "local", generated_at: NOW, stale: false, configured: true, error: null, entries: [] },
    }),
  );
  await page.route(/\/api\/pulse\/needs-you(\?.*)?$/, (r) => r.fulfill({ json: NEEDS_YOU }));
  // The bell's rows and HQ's line over them, read only: the view's one `seen` post moves nothing.
  await page.route(/\/api\/pulse\/notifications(\?.*)?$/, (r) => r.fulfill({ json: NOTIFICATIONS }));
  await page.route(/\/api\/hq\/dispatches(\/[^?]*)?(\?.*)?$/, (r) => {
    const path = new URL(r.request().url()).pathname;
    if (path === "/api/hq/dispatches/seen") return r.fulfill({ json: { moved: false, new: 0 } });
    if (path === "/api/hq/dispatches") return r.fulfill({ json: { dispatches: [DISPATCH], new: 0, unreadable: false } });
    if (path === `/api/hq/dispatches/${BUNDLE}`) return r.fulfill({ json: { dispatch: DISPATCH, new: 0 } });
    return r.fulfill({ status: 404, json: { detail: "that dispatch isn't here" } });
  });
  // HQ's tasks: the busy list on the tasks screen, else none (the HQ page's strip says so).
  await page.route(`**${HQ_TASKS_API}`, (r) => r.fulfill({ json: tasks ? TASKS : NO_TASKS }));
  await mockAskConversations(page, conversations());
  // Registered last, so it wins over the catch-all.
  await page.route("**/api/config", (r) => r.fulfill({ json: { ...CONFIG, ui_language: lang } }));
}

interface Screen {
  name: string;
  path: string;
  /** The surface checked: the screen's own, not the page behind an overlay. */
  root: string;
  tasks?: boolean;
  ready: (page: Page) => Promise<void>;
}

const SCREENS: Screen[] = [
  {
    name: "the HQ sidebar over the dashboard",
    path: DASHBOARD_PATH,
    root: '[data-testid="ask-sidebar"]',
    ready: async (page) => {
      const panel = await openAsk(page);
      // A, as the row that isn't B: the switcher groups HQ's own unread conversation (B) apart,
      // so a row's position doesn't say which conversation it is.
      await panel.getByTestId("ask-switcher").click();
      await panel.getByTestId("ask-switcher-item").filter({ hasNotText: B_TITLE }).click();
      await expect(panel.getByTestId("ask-switcher-menu")).toHaveCount(0);
      await expect(panel.getByTestId("ask-answer")).toHaveText(ANSWER);
      await expect(panel.getByTestId("ask-operation")).toBeVisible();
      await expect(panel.getByTestId("hq-head-name")).toBeVisible();
    },
  },
  {
    name: "HQ's page and its conversation list",
    path: HQ_PATH,
    root: "body",
    ready: async (page) => {
      await openHqList(page);
      await expect(page.getByTestId("hq-list-item")).toHaveCount(2);
      await expect(page.getByTestId("hq-list-started")).toBeVisible();
      await expect(page.getByTestId("hq-tasks")).toBeVisible();
    },
  },
  {
    name: "HQ's page on one conversation",
    path: hqConversationPath(A),
    root: "body",
    ready: async (page) => {
      const thread = page.getByTestId("hq-thread");
      await expect(thread.getByTestId("ask-answer")).toHaveText(ANSWER);
      await expect(thread.getByTestId("ask-operation")).toBeVisible();
    },
  },
  {
    name: "HQ → Notifications",
    path: HQ_DISPATCHES_PATH,
    root: "body",
    ready: async (page) => {
      const view = page.getByTestId("hq-notifications");
      await expect(view.getByTestId("hq-dispatch-line")).toHaveText(LINE);
      await expect(view.getByTestId("notification-row")).toHaveCount(3);
      await expect(view.getByTestId("notification-gone")).toBeVisible();
    },
  },
  {
    name: "the dashboard's Needs you",
    path: DASHBOARD_PATH,
    root: '[data-testid="needs-you"]',
    ready: async (page) => {
      const row = page.getByTestId("needs-you").getByTestId("needs-you-row");
      await expect(row).toHaveCount(1);
      await expect(row.getByTestId("needs-you-approve")).toBeVisible();
    },
  },
  {
    name: "the HQ tasks strip",
    path: DASHBOARD_PATH,
    root: '[data-testid="hq-tasks-sheet"], [data-testid="hq-tasks-popover"]',
    tasks: true,
    ready: async (page) => {
      const mark = page.locator('.hud-topbar [data-testid="hq-tasks-mark"]');
      await mark.click();
      await expect(mark).toHaveAttribute("aria-expanded", "true");
      const strip = page.getByTestId("hq-tasks");
      await expect(strip.getByTestId("hq-task")).toHaveCount(2);
      await expect(strip.getByTestId("hq-task-recent")).toHaveCount(1);
    },
  },
];

for (const screen of SCREENS) {
  test(`${screen.name}: in en-XA every message comes from a catalog and nothing is cut`, async ({ page }) => {
    await usePseudoLocale(page);
    await instance(page, "en", screen);
    await page.goto(screen.path);
    await screen.ready(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
    await page.waitForTimeout(500);
    expect(await findUntranslated(page, screen.root, DATA), "plain English on screen").toEqual([]);
    expect(await findOverflow(page, screen.root), "cut or spilling text").toEqual([]);
  });

  test(`${screen.name}: in German nothing is cut`, async ({ page }) => {
    await instance(page, "de", screen);
    await page.goto(screen.path);
    await screen.ready(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await page.waitForTimeout(500);
    expect(await findOverflow(page, screen.root), "cut or spilling text").toEqual([]);
  });
}
