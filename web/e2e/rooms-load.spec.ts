/** What a room with 50 bots costs, and background work after an answer (#2547 P3), in a real
 *  browser against a stubbed server that counts.
 *
 *  The budgets below were fixed on the issue BEFORE this was first run (issue 2547, "Budgets,
 *  fixed before the measurement"); the numbers a run produced are in `docs/invariants/rooms.md`.
 *  This proves what the PAGE asks for. It says nothing about what the host can serve. */
import { expect, test, type Page } from "@playwright/test";

import { roomPath } from "../src/lib/routes";
import { mockRoster } from "./roster";

const RID = "0123456789abcdef0123456789abcdef";
const NOW = Math.floor(Date.now() / 1000);
const BOTS = 50;
type Json = Record<string, unknown>;

/** The budgets (issue 2547). */
const MAX_REQUESTS_PER_S = 6;
const MAX_BYTES_PER_S = 200_000;
const MAX_P95_PAINT_MS = 2_500;
const EVENTS_HOLD_MS = 3_000; // the server's own cap on a held read (`routes/structured.py`)

const sid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const key = (i: number) => `claude-api:${sid(i)}`;
const turnId = (i: number) => `11111111-0000-4000-8000-${String(i).padStart(12, "0")}`;
const member = (i: number) => ({
  id: `m-${i}`, kind: "bot", nickname: `bot${i}`, joined: NOW, left: null, engine: "claude-api",
  cwd: "/home/u/demo", session_key: key(i), answers_to: "everyone", specialist: null,
  skip_approvals: false,
});

interface Session {
  revision: number;
  /** A turn the bot is working on for the room, or null. */
  turn: string | null;
  reply: string;
  /** Background tasks its worker still runs. */
  tasks: number;
}

function snapshot(i: number, s: Session): Json {
  const common = { text_truncated: false, reply_truncated: false, tools_truncated: false, reason: null };
  return {
    session_key: key(i), revision: s.revision, event_cursor: s.revision, cwd: "/home/u/demo",
    state: s.turn ? "running" : "idle", active_turn: s.turn, model_requested: null, files: true,
    omitted_turns: 0, pending_requests: [], read_only: null,
    native: {
      native_id: "native", worker: "worker", background_active: s.tasks > 0, send_now: "interrupt",
      background_turn: null, send_now_background: "", withdraw: true,
      background_tasks: Array.from({ length: s.tasks }, (_, n) => ({
        task_id: `task-${i}-${n}`, state: "running", source: "engine",
        description: `npm run watch ${n}`, started_at: NOW, updated_at: NOW,
      })),
    },
    turns: s.turn
      ? [{
          ...common, turn_id: s.turn, operation_id: s.turn, state: "running",
          text: "check startup please", reply: s.reply, ts: NOW, reply_ts: NOW,
          tools: Array.from({ length: 12 }, (_, n) => ({
            id: `tool-${n}`, name: "command", summary: `rg -n 'session' src/file-${n}.py`,
            outcome: "completed",
          })),
        }]
      : [],
  };
}

interface Hit {
  at: number;
  kind: "snapshot" | "events" | "room" | "seen";
  session: number | null;
  bytes: number;
}

/** Twenty people reading along (#2866), one of them further at every poll: the worst case, every
 *  poll carries the whole block. */
const READERS = 20;
const readers = (step: number) => ({
  tag: step.toString(16).padStart(16, "0"),
  more: 0,
  people: Array.from({ length: READERS }, (_, i) => ({
    id: `p-${i}`, kind: "peer", name: `Person ${i}`, seq: step % READERS > i ? 1 : 0,
    at: step % READERS > i ? NOW : null, from: 1, left: false,
  })),
});

async function serve(page: Page, opts: { live: number[]; background: number[]; readers?: boolean }) {
  await page.addInitScript(() => localStorage.setItem("tr-theme", "dark"));
  await page.route("**/api/**", (r) => r.fulfill({ status: 404, json: { detail: "not mocked" } }));
  await page.route("**/api/config", (r) => r.fulfill({ json: {
    csrf: "test", terminal_backend: "ws", auth_mode: "none", theme: "dark",
    overview_expanded: [], projects_hidden: [],
  } }));
  await page.route("**/api/sessions**", (r) => r.fulfill({ json: {
    sessions: [], next_offset: null, total: 0, facets: { projects: [], engines: [] },
  } }));
  await mockRoster(page);

  const sessions = new Map<number, Session>();
  for (let i = 0; i < BOTS; i++) sessions.set(i, { revision: 1, turn: null, reply: "", tasks: 0 });
  for (const i of opts.live) Object.assign(sessions.get(i)!, { turn: turnId(i), reply: "Looking." });
  for (const i of opts.background) sessions.get(i)!.tasks = 2;

  const hits: Hit[] = [];
  const inFlight = new Map<string, number>();
  let overlaps = 0;
  const begin = (id: string) => {
    const n = (inFlight.get(id) ?? 0) + 1;
    inFlight.set(id, n);
    if (n > 1) overlaps++;
  };
  const end = (id: string) => inFlight.set(id, (inFlight.get(id) ?? 1) - 1);
  const send = async (r: Parameters<Parameters<Page["route"]>[1]>[0], hit: Omit<Hit, "bytes">, json: Json) => {
    const body = JSON.stringify(json);
    hits.push({ ...hit, bytes: body.length });
    await r.fulfill({ contentType: "application/json", body }).catch(() => {});
  };

  const route = /\/api\/structured\/sessions\/claude-api(?::|%3A)00000000-0000-4000-8000-(\d{12})(\/events)?(\?.*)?$/;
  await page.route(route, async (r) => {
    const m = r.request().url().match(route)!;
    const i = Number(m[1]);
    const s = sessions.get(i)!;
    const at = Date.now();
    if (!m[2]) {
      begin(`${i}:snapshot`);
      await send(r, { at, kind: "snapshot", session: i }, snapshot(i, s));
      return end(`${i}:snapshot`);
    }
    begin(`${i}:events`);
    const url = new URL(r.request().url());
    const after = Number(url.searchParams.get("after") ?? 0);
    const wait = Math.min(EVENTS_HOLD_MS, Number(url.searchParams.get("wait") ?? 0) * 1000);
    // A held read, as the server holds it: answered when the journal moves or the wait ends.
    const until = at + wait;
    while (s.revision === after && Date.now() < until) await new Promise((ok) => setTimeout(ok, 25));
    await send(r, { at, kind: "events", session: i }, {
      revision: s.revision, next_cursor: s.revision, events: [],
    });
    end(`${i}:events`);
  });

  // One operator message to every live bot (each working on it), and an answer that left
  // background work running from every background bot.
  const dispatches = opts.live.map((i, n) => ({
    id: `d${n}`, seq: 1, target: `m-${i}`, state: "sent", recorded: false, turn_state: "running",
    reason: null, reply_seq: null, created: NOW, updated: NOW, attempt: turnId(i), turn: turnId(i),
  }));
  const store = { open: dispatches as Json[] };
  const messages: Json[] = [
    { seq: 1, author: "m-me", text: "check startup please", ts: NOW, dispatch: null,
      addressed: opts.live.slice(0, 20).map((i) => `m-${i}`), attachments: [] },
    ...opts.background.map((i, n) => ({
      seq: 2 + n, author: `m-${i}`, text: "Started the watcher.", ts: NOW, dispatch: `old-${i}`,
      addressed: null, attachments: [], tools: { count: 1, more: false, background: true },
    })),
  ];
  const last = messages.length;
  let step = 0;
  await page.route(`**/api/rooms/${RID}/seen`, (r) =>
    send(r, { at: Date.now(), kind: "seen", session: null }, { moved: true }),
  );
  await page.route(new RegExp(`/api/rooms/${RID}(/messages)?(\\?.*)?$`), async (r) => {
    const url = new URL(r.request().url());
    const at = Date.now();
    if (!url.pathname.endsWith("/messages")) {
      return send(r, { at, kind: "room", session: null }, {
        id: RID, title: "Fifty bots", created: NOW, archived: null, last_seq: last, last_message: NOW,
        members: [
          { id: "m-me", kind: "operator", nickname: "You", joined: NOW, left: null },
          ...Array.from({ length: BOTS }, (_, i) => member(i)),
          ...(opts.readers
            ? Array.from({ length: READERS }, (_, i) => ({
                id: `p-${i}`, kind: "peer", nickname: `Person ${i}`, joined: NOW, left: null,
              }))
            : []),
        ],
        dispatches: store.open,
      });
    }
    const after = Number(url.searchParams.get("after") ?? 0);
    return send(r, { at, kind: "room", session: null }, {
      messages: after ? [] : messages, dispatches: store.open, last_seq: last,
      more_before: false, open: store.open, ...(opts.readers ? { reads: readers(++step) } : {}),
    });
  });
  return { sessions, hits, store, overlaps: () => overlaps };
}

const hide = (page: Page, hidden: boolean) =>
  page.evaluate((h) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);

const quantile = (xs: number[], q: number) =>
  [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * q) - 1];

test("50 bots, three live turns, background work and 20 readers: inside the budgets", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "desktop", "what the page asks for does not depend on the viewport");
  test.setTimeout(150_000);
  const live = Array.from({ length: 20 }, (_, i) => i); // 20 bots work; 3 are shown live
  const background = Array.from({ length: 10 }, (_, i) => 20 + i); // 10 answers left work running
  const { sessions, hits, overlaps } = await serve(page, { live, background, readers: true });
  // When a marked answer is painted, by the wall clock the stub uses too.
  await page.addInitScript(() => {
    const seen = ((window as unknown as { __paints: Record<string, number> }).__paints = {});
    new MutationObserver(() => {
      for (const el of document.querySelectorAll('[data-testid="structured-reply"]')) {
        const mark = /tick-\d+-\d+/.exec(el.textContent ?? "")?.[0];
        if (mark && !(mark in seen)) seen[mark] = Date.now();
      }
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  await page.goto(roomPath(RID));
  await expect(page.getByTestId("room-bot-turn")).toHaveCount(3);
  // The other 17 working bots and all 10 with background work wait: no session of theirs is read.
  await expect(page.getByTestId("room-background-waiting")).toHaveCount(10);
  await page.waitForTimeout(2_000); // the opening reads are not the steady state

  const WINDOW_MS = 60_000;
  const from = Date.now();
  const sent: Record<string, number> = {};
  for (let n = 0; n < 15; n++) {
    await page.waitForTimeout(WINDOW_MS / 15);
    const i = n % 3; // the three live sessions in turn
    const s = sessions.get(i)!;
    const mark = `tick-${i}-${n}`;
    s.reply = `Looking. ${mark}`;
    sent[mark] = Date.now();
    s.revision++;
  }
  await page.waitForTimeout(MAX_P95_PAINT_MS + 500);
  const to = from + WINDOW_MS;
  const window_ = hits.filter((h) => h.at >= from && h.at < to);
  const perSecond = window_.length / (WINDOW_MS / 1000);
  const bytesPerSecond = window_.reduce((n, h) => n + h.bytes, 0) / (WINDOW_MS / 1000);
  const paints = await page.evaluate(() => (window as unknown as { __paints: Record<string, number> }).__paints);
  const lags = Object.entries(sent).map(([mark, at]) => (paints[mark] ?? Infinity) - at);
  const readSessions = new Set(window_.filter((h) => h.session !== null).map((h) => h.session));
  const report = {
    requests_per_s: +perSecond.toFixed(2),
    by_kind: Object.fromEntries(
      (["snapshot", "events", "room", "seen"] as const).map((k) => [k, window_.filter((h) => h.kind === k).length]),
    ),
    bytes_per_s: Math.round(bytesPerSecond),
    paint_ms: { p50: quantile(lags, 0.5), p95: quantile(lags, 0.95), max: Math.max(...lags) },
    sessions_read: readSessions.size,
    overlapping_reads: overlaps(),
  };
  console.log(`rooms-load ${JSON.stringify(report)}`);
  await info.attach("rooms-load.json", { body: JSON.stringify(report, null, 2), contentType: "application/json" });

  // The page reported how far it read once, when it opened; nothing moved since.
  expect(hits.filter((h) => h.kind === "seen").length).toBeLessThanOrEqual(1);
  expect(readSessions.size).toBe(3); // 3 of 50, whatever the number working
  expect(perSecond).toBeLessThanOrEqual(MAX_REQUESTS_PER_S);
  expect(bytesPerSecond).toBeLessThanOrEqual(MAX_BYTES_PER_S);
  expect(quantile(lags, 0.95)).toBeLessThanOrEqual(MAX_P95_PAINT_MS);
  expect(overlaps()).toBe(0);

  // Hidden: nothing of the room's starts more than a second after the tab hides.
  await hide(page, true);
  const hiddenAt = Date.now();
  await page.waitForTimeout(8_000);
  expect(hits.filter((h) => h.at > hiddenAt + 1_000)).toEqual([]);
  // Back: the same three sessions through the same slots, not a burst across the candidates.
  await hide(page, false);
  const backAt = Date.now();
  await expect(page.getByTestId("room-bot-turn")).toHaveCount(3);
  await page.waitForTimeout(2_000);
  const back = hits.filter((h) => h.at >= backAt && h.session !== null);
  expect(new Set(back.map((h) => h.session)).size).toBe(3);
  expect(overlaps()).toBe(0);
});

test("background work after an answer: three sessions watched, the rest in turn, live turns first", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const background = [5, 6, 7, 8, 9];
  const { sessions, hits, store, overlaps } = await serve(page, { live: [], background });
  await page.goto(roomPath(RID));
  const strips = page.getByTestId("room-bot-background");
  const waiting = page.getByTestId("room-background-waiting");
  await expect(strips).toHaveCount(3);
  await expect(waiting).toHaveCount(2);
  await expect(strips.first()).toContainText("npm run watch");
  await expect(waiting.first().getByRole("link", { name: "Open its session" })).toBeVisible();
  // One read each for the three watched, none for the two that wait (no burst).
  const read = () => [...new Set(hits.filter((h) => h.session !== null).map((h) => h.session))].sort();
  expect(read()).toEqual([5, 6, 7]);
  expect(hits.filter((h) => h.kind === "snapshot")).toHaveLength(3);
  if ((page.viewportSize()?.width ?? 1280) <= 800) {
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
  }

  // The oldest answer's work ends: its strip goes at its next read and the next in line is read.
  sessions.get(5)!.tasks = 0;
  await expect(page.locator('[data-seq="2"]').getByTestId("room-bot-background")).toHaveCount(0, {
    timeout: 20_000,
  });
  await expect(strips).toHaveCount(3);
  await expect(waiting).toHaveCount(1);
  expect(read()).toEqual([5, 6, 7, 8]);

  // A bot starts working on a message: its live turn takes a slot from the background watchers.
  const d = {
    id: "d-live", seq: 1, target: "m-0", state: "sent", recorded: false, turn_state: "running",
    reason: null, reply_seq: null, created: NOW, updated: NOW, attempt: turnId(0), turn: turnId(0),
  };
  Object.assign(sessions.get(0)!, { turn: turnId(0), reply: "Looking." });
  store.open = [d];
  await expect(page.getByTestId("room-bot-turn")).toHaveCount(1, { timeout: 10_000 });
  await expect(strips).toHaveCount(2);
  await expect(waiting).toHaveCount(2);

  // Hidden reads nothing; back, the slots are filled again in the same order.
  await hide(page, true);
  await expect(strips).toHaveCount(0);
  const hiddenAt = Date.now();
  await page.waitForTimeout(4_000);
  expect(hits.filter((h) => h.at > hiddenAt + 1_000)).toEqual([]);
  await hide(page, false);
  await expect(strips).toHaveCount(2);
  await expect(page.getByTestId("room-bot-turn")).toHaveCount(1);
  expect(overlaps()).toBe(0);
});
