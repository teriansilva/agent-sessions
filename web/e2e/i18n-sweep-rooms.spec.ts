/** The language sweep over the dashboard's tiles and the rooms, which L1 moved into catalogs
 *  (#2614), on mobile 390 and desktop 1280: the dashboard with running sessions, missions and two
 *  agents' quotas, the rooms list with one room here and one on a paired instance, one room with
 *  the operator, a bot, a paired instance and a refused dispatch, and that room seen from the
 *  paired instance (the `dashboard`, `rooms` and `peerRooms` namespaces).
 *
 *  - In the `en-XA` pseudo-locale (every message bracketed, about 40 % longer) no copy reads plain
 *    English: what does is text no catalog holds. Data is ignored by pattern.
 *  - In `en-XA` and in German nothing is cut or spills out of its box.
 *
 *  The shapes are the ones `dashboard.spec.ts`, `rooms.spec.ts` and `rooms-peers.spec.ts` mock
 *  (copied: a spec file can't be imported without registering its tests), read only. Every other
 *  API answers an empty object unless a screen reads it. Not swept: the dialogs (Add a bot, Invite,
 *  Public link, guardrails), each a tap past the screen's first state. */
import { expect, test, type Page, type Route } from "@playwright/test";

import { DASHBOARD_PATH, ROOMS_PATH, peerRoomPath, roomPath } from "../src/lib/routes";
import { openPeople } from "./roomPane";
import { findOverflow, findUntranslated, usePseudoLocale } from "./i18nSweep";
import { ROSTER, mockRoster } from "./roster";
import { HQ_ROSTER } from "./hqRoster";

const NOW = Math.floor(Date.now() / 1000);

// --- The dashboard (the shapes of `dashboard.spec.ts`) ------------------------------------------

const A = "claude:aaaaaaaa-0000-4000-8000-00000000000a";
const B = "codex:aaaaaaaa-0000-4000-8000-00000000000b";
const STATE_LINE = "running the e2e suite";

const liveRow = (id: string, title: string, over: Record<string, unknown> = {}) => ({
  id,
  title,
  engine: id.split(":")[0],
  project: { id: "p1", name: "Alpha" },
  working: true,
  last_activity: NOW - 60,
  state_line: STATE_LINE,
  ...over,
});

const DASH = {
  live: {
    health: "ok",
    total: 7,
    working: 3,
    by_engine: { claude: { live: 5, working: 2 }, codex: { live: 2, working: 1 } },
    rows: [liveRow(A, "Rebase the API branch"), liveRow(B, "Write the release notes", { working: false })],
  },
  recent: { total: 0, rows: [] },
};

const mission = (id: string, title: string, state: string) => ({
  id,
  title,
  project_id: null,
  cwd: null,
  state,
  created_at: NOW - 7200,
  updated_at: NOW - 120,
  closed_at: null,
  archived_at: null,
  outcome: null,
  session_keys: [A, B],
});
const MISSIONS: Record<string, ReturnType<typeof mission>[]> = {
  running: [mission("m1", "Ship the checkout redesign", "running")],
  review: [mission("m3", "Tidy the docs site", "review")],
};

const USAGE = {
  budgets: {},
  agents: [
    {
      engine: "claude",
      source: "plan",
      windows: [
        { label: "weekly", used_pct: 82, resets_at: null },
        { label: "session", used_pct: 30, resets_at: null },
      ],
      at: NOW - 400,
      checked_at: NOW - 400,
      stale: false,
      limit_tokens: 0,
      manual_used: 0,
      used_pct: 82,
      forecast: { state: "ok", window: "weekly", resets_at: null, runs_out_at: null, pct_at_reset: 90, rate_per_h: 1 },
    },
    {
      engine: "opencode",
      source: "tokens",
      windows: [],
      tokens: { in: 1_000_000, out: 100_000 },
      at: NOW - 300,
      checked_at: NOW - 300,
      stale: false,
      limit_tokens: 5_000_000,
      manual_used: 0,
      used_pct: 22,
      forecast: null,
    },
  ],
};

// --- The rooms (the shapes of `rooms.spec.ts` and `rooms-peers.spec.ts`) ------------------------

const RID = "0123456789abcdef0123456789abcdef";
const PEER = "id3mzf6b6e53lnobgrpbehb4mddxdhd6";
const GRANT = "b".repeat(32);
const ROOM_TITLE = "Checkout redesign";
const PEER_NAME = "Stephan's lab";
const HOST_NAME = "Marcus' instance";
const BOT_NAME = "pixel";
const QUILL = "quill";
const NOTE = "Kickoff: the price goes above the fold.";
const QUESTION = "@pixel what would you change?";
const BOT_ANSWER = "Shorten the headline and move the price up.";
const PEER_NOTE = "Thanks, I'll test it on our tablets.";
const REFUSAL = "The session is stopped.";

const MEMBERS = [
  { id: "m-op", kind: "operator", nickname: "You", joined: NOW - 3600, left: null },
  {
    id: "m-pixel",
    kind: "bot",
    nickname: BOT_NAME,
    joined: NOW - 3600,
    left: null,
    engine: "claude-api",
    cwd: "/home/u/shop",
    session_key: "claude-api:7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b4001",
    answers_to: "everyone",
    specialist: null,
    skip_approvals: false,
  },
  {
    id: "m-peer",
    kind: "peer",
    nickname: PEER_NAME,
    joined: NOW - 1800,
    left: null,
    peer_id: PEER,
    grant_id: GRANT,
    read_from: 1,
    access: { state: "live", grant_id: GRANT, expires_at: NOW + 30 * 86400 },
    peer_name: PEER_NAME,
    here: true,
  },
];

const ROOM = {
  id: RID,
  title: ROOM_TITLE,
  created: NOW - 3600,
  archived: null,
  last_seq: 4,
  last_message: NOW - 60,
  members: MEMBERS,
};

const DISPATCH = {
  id: "d4",
  seq: 4,
  target: "m-pixel",
  state: "not_sent",
  recorded: false,
  turn_state: null,
  reason: REFUSAL,
  reply_seq: null,
  created: NOW - 60,
  updated: NOW - 60,
};

const MESSAGES = [
  { seq: 1, author: "m-op", text: NOTE, ts: NOW - 3000, dispatch: null, addressed: null, attachments: [] },
  { seq: 2, author: "m-op", text: "@pixel first pass?", ts: NOW - 2900, dispatch: null, addressed: ["m-pixel"], attachments: [] },
  { seq: 3, author: "m-pixel", text: BOT_ANSWER, ts: NOW - 2800, dispatch: "d2" },
  { seq: 4, author: "m-op", text: QUESTION, ts: NOW - 60, dispatch: null, addressed: ["m-pixel"], attachments: [] },
];

const REMOTE_ROOM = {
  peer_id: PEER,
  peer_name: HOST_NAME,
  room_id: RID,
  title: ROOM_TITLE,
  nick: PEER_NAME,
  expires_at: NOW + 30 * 86400,
  seen_at: NOW,
  connected: true,
};

// The guest joined after the room's first message, so the page says where its history starts.
const EVENTS = {
  title: ROOM_TITLE,
  read_from: 2,
  last_seq: 2,
  messages: [
    { seq: 2, ts: NOW - 300, author: { kind: "peer", name: PEER_NAME, mine: true }, text: PEER_NOTE, to: [], files: [], reply: false },
  ],
  withheld: 0,
  dispatches: [],
  members: [
    { handle: "3".repeat(16), kind: "host", here: true },
    { handle: "4".repeat(16), kind: "peer", name: PEER_NAME, mine: true, here: true },
    { handle: "1".repeat(16), kind: "bot", name: BOT_NAME, answers_everyone: true, ready: true, working: false },
    { handle: "2".repeat(16), kind: "bot", name: QUILL, answers_everyone: false, ready: true, working: false },
  ],
  next_after: 2,
  more: false,
  next_since: 0,
  more_dispatches: false,
  expires_at: NOW + 30 * 86400,
};

// --- What may show untranslated ---------------------------------------------------------------------

const escape = (s: string) => s.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const exactly = (s: string) => new RegExp(`^${escape(s)}$`);
/** One or more of these data strings, joined the way a meta line joins them (`a · b`), with the
 *  separator that leads or ends a text node of its own. */
const joined = (items: string[]) => {
  const one = `(?:${[...new Set(items.map((s) => s.trim()).filter(Boolean))].map(escape).join("|")})`;
  // A segment may be empty: a catalog word between two separators is bracketed and counted away.
  return new RegExp(`^·?\\s*${one}(?:\\s*·\\s*(?:${one})?)*\\s*·?$`);
};

type RosterRow = { id: string; label?: string; display?: { name?: string; badge?: string } };
const AGENT_NAMES = [
  ...new Set(
    (ROSTER.engines as RosterRow[]).flatMap((e) => [e.id, e.label ?? "", e.display?.name ?? "", e.display?.badge ?? ""]),
  ),
].filter((s) => /[A-Za-z]{2}/.test(s));
/** A message's time (`clock` in `roomModel`, the browser's own `toLocaleTimeString`). */
const CLOCK = /^\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AP]M)?$/;
/** A row's age (`relTime` in `lib/format`), which moves with the `lib` batch. */
const AGE = "(?:just now|\\d+ (?:min|mins|hour|hours|day|days) ago)";

/** What the sweep may show untranslated, and why:
 *  - the sessions' and missions' titles, a session's project and state line, the agents' names,
 *    ids and badges: the operator's, the agents' and the manifests' own words;
 *  - a mission's state (`running`), shown as the server names it (its words are an L2 change);
 *  - a quota window's name (`weekly`) and the quota rows' captions and staleness notes, from
 *    `lib/agentUsage` (the `lib` batch);
 *  - the rooms' title, the members' names, a bot's folder, the messages, the bot's answer and the
 *    server's reason for refusing a dispatch;
 *  - a message's time, the browser's own clock format (L2);
 *  - a row's age (`relTime`), which moves with the `lib` batch. */
const DATA = [
  ...[...DASH.live.rows.flatMap((r) => [r.title, r.state_line]), ...Object.values(MISSIONS).flat().map((m) => m.title)].map(
    exactly,
  ),
  joined([...AGENT_NAMES, "Alpha", STATE_LINE]),
  /^(?:running|weekly|session)$/,
  /^(?:weekly|session)(?: · .+)?$/,
  /^[\d.]+[KM]? tokens(?: · .+)?$/,
  ...[ROOM_TITLE, PEER_NAME, HOST_NAME, BOT_NAME, QUILL, `@${BOT_NAME}`, `@${QUILL}`, NOTE, QUESTION, "@pixel first pass?", BOT_ANSWER, PEER_NOTE, REFUSAL].map(
    exactly,
  ),
  joined([...AGENT_NAMES, BOT_NAME, "/home/u/shop", "shop"]),
  new RegExp(`^·?\\s*${AGE}$`),
  CLOCK,
  ...AGENT_NAMES.map(exactly),
  // HQ's contacts, from the roster the server serves (the dashboard names today's)
  ...HQ_ROSTER.contacts.flatMap((c) => [c.name, c.role]).filter((s) => /[A-Za-z]{2}/.test(s)).map(exactly),
];

const CONFIG = {
  csrf: "x",
  auth_mode: "none",
  username: null,
  terminal_backend: "ws",
  pulse: { configured: true, window_days: 1 },
  new_session_engines: ["claude", "claude-api"],
  onboarded: true,
  agent_defaults: { default_engine: "claude", bypass: false },
};

async function instance(page: Page, lang: "en" | "de") {
  // Reverse registration order: the catch-all first (Playwright matches the newest first).
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  await mockRoster(page, {
    overrides: {
      "claude-api": {
        present: true,
        supports_new: true,
        api: { kind: "claude-stream-json", source: "claude", unavailable_reason: null, can_bypass: true },
      },
    },
  });
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({ json: { sessions: [], total: 0, next_offset: null, facets: { projects: [], engines: [] } } }),
  );
  await page.route(/\/api\/projects(\?.*)?$/, (r) => r.fulfill({ json: { projects: [] } }));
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
  await page.route(/\/api\/pulse\/recap(\?.*)?$/, (r) =>
    r.fulfill({
      json: { window_days: 1, source: "local", generated_at: NOW, stale: false, configured: true, error: null, entries: [] },
    }),
  );
  await page.route(/\/api\/dashboard\/sessions/, (r) => r.fulfill({ json: DASH }));
  await page.route("**/api/missions**", (r) => {
    const state = new URL(r.request().url()).searchParams.get("state") ?? "";
    const rows = MISSIONS[state] ?? [];
    return r.fulfill({ json: { missions: rows, total: rows.length, next_offset: null, facets: { projects: [], states: [] } } });
  });
  await page.route("**/api/agents/usage", (r) => r.fulfill({ json: USAGE }));
  await page.route("**/api/rooms**", async (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/rooms") return route.fulfill({ json: { rooms: [ROOM] } });
    if (path === `/api/rooms/${RID}`) return route.fulfill({ json: { ...ROOM, dispatches: [DISPATCH] } });
    if (path === `/api/rooms/${RID}/messages`)
      return route.fulfill({
        json: { messages: MESSAGES, dispatches: [DISPATCH], last_seq: 4, more_before: false, open: [DISPATCH] },
      });
    return route.fulfill({ status: 404, json: { detail: "not mocked" } });
  });
  await page.route("**/api/federation/remote-rooms**", async (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/federation/remote-rooms") return route.fulfill({ json: { rooms: [REMOTE_ROOM] } });
    if (path === `/api/federation/remote-rooms/${PEER}/${RID}/events`) return route.fulfill({ json: EVENTS });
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
    name: "the dashboard's tiles",
    path: DASHBOARD_PATH,
    root: '[data-testid="dashboard-pane"]',
    ready: async (page) => {
      await expect(page.getByTestId("running-row")).toHaveCount(2);
      await expect(page.getByTestId("mission-row")).toHaveCount(2);
      await expect(page.getByTestId("quota-row")).toHaveCount(2);
      await expect(page.getByTestId("quota-also")).toBeVisible();
      await expect(page.getByTestId("quota-forecast")).toBeVisible();
      await expect(page.getByTestId("running-show-all")).toBeVisible();
    },
  },
  {
    name: "the rooms list",
    path: ROOMS_PATH,
    root: '[data-testid="rooms-page"]',
    ready: async (page) => {
      await expect(page.getByRole("link", { name: ROOM_TITLE }).first()).toBeVisible();
      await expect(page.locator(`[data-peer-room="${RID}"]`)).toBeVisible();
    },
  },
  {
    name: "a room with a bot and a paired instance",
    path: roomPath(RID),
    root: '[data-testid="room-page"]',
    ready: async (page) => {
      await expect(page.getByText(BOT_ANSWER)).toBeVisible();
      await expect(page.locator('[data-dispatch="not_sent"]')).toContainText(REFUSAL);
      await openPeople(page);
      await expect(page.locator(`[data-peer="${PEER}"]`)).toBeVisible();
    },
  },
  {
    name: "the room from the paired instance",
    path: peerRoomPath(PEER, RID),
    root: '[data-testid="peer-room-page"]',
    ready: async (page) => {
      await expect(page.getByText(PEER_NOTE)).toBeVisible();
      await expect(page.getByTestId("peer-room-joined")).toBeVisible();
      await openPeople(page);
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
