import { expect, test, type Page } from "@playwright/test";
import { NEW_SESSION_PATH } from "../src/lib/routes";
import { TOUCH_FLOOR } from "./touchTarget";

// #2527: room bots are ordinary sessions, and the sidebar's agent filter is ONE menu with four
// groups (Agent, Specialist, Room, Runs as). Picking in one group sends that filter alone to
// `/api/sessions`; "All agents" lifts it. Both projects: on a phone the sidebar is the drawer.

const ROOM = "0123456789abcdef0123456789abcdef";
const row = (n: number, engine: string, title: string, extra: object = {}) => ({
  id: `${engine}:aaaaaaaa-0000-0000-0000-00000000000${n}`,
  engine,
  uuid: `aaaaaaaa-0000-0000-0000-00000000000${n}`,
  short_uuid: "aaaaaaaa",
  cwd: "/x",
  project: { kind: "folder", id: "/x", name: "/x" },
  last_mtime: 1,
  first_user_message: title,
  title,
  sticky: false,
  archived: false,
  tag: "",
  room: null,
  specialist: null,
  runtime: "pty",
  ...extra,
});
const ALL = [
  row(1, "claude-api", "Design review", {
    runtime: "api",
    room: { id: ROOM, title: "Landing page", nickname: "pixel" },
    specialist: { id: "sp-design", title: "Designer" },
  }),
  row(2, "claude", "Fix the login bug"),
  row(3, "codex", "Cut the release"),
];

type Sent = Record<"engine" | "room" | "specialist" | "runtime", string | null>;

async function setup(page: Page, project: string): Promise<Sent[]> {
  const sent: Sent[] = [];
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        new_session_engines: ["claude"],
        terminal_backend: "ws",
        auth_mode: "none",
        overview_expanded: [],
        projects_hidden: [],
      },
    }),
  );
  await page.route("**/api/sessions?**", (r) => {
    const p = new URL(r.request().url()).searchParams;
    const q: Sent = {
      engine: p.get("engine"),
      room: p.get("room"),
      specialist: p.get("specialist"),
      runtime: p.get("runtime"),
    };
    sent.push(q);
    const sessions = ALL.filter(
      (s) =>
        (!q.engine || s.engine === q.engine) &&
        (!q.room ||
          (q.room === "hide" ? s.room === null : q.room === "any" ? s.room !== null : s.room?.id === q.room)) &&
        (!q.specialist || s.specialist?.id === q.specialist) &&
        (!q.runtime || s.runtime === q.runtime),
    );
    return r.fulfill({
      json: {
        sessions,
        next_offset: null,
        total: sessions.length,
        facets: {
          projects: [],
          engines: ["claude", "claude-api", "codex"],
          rooms: [{ id: ROOM, title: "Landing page", count: 1 }],
          specialists: [{ id: "sp-design", title: "Designer", count: 1 }],
          runtimes: { api: 1, pty: 2 },
        },
      },
    });
  });
  await page.route("**/api/prefs", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.goto(NEW_SESSION_PATH);
  if (project === "mobile") await page.locator("header .navToggle").click();
  await expect(page.locator("aside.sidebar")).toBeVisible();
  return sent;
}

test("the agent filter offers Agent, Specialist, Room and Runs as; one is in force at a time", async ({
  page,
}, testInfo) => {
  const sent = await setup(page, testInfo.project.name);
  const sidebar = page.locator("aside.sidebar");
  await expect(sidebar.getByText("Fix the login bug")).toBeVisible();
  // A room's bot is the room's: the list leaves it out until its room is picked.
  expect(sent.at(-1)?.room).toBe("hide");
  await expect(sidebar.getByText("Design review")).toHaveCount(0);
  const select = sidebar.getByLabel("Filter by agent");
  await expect(select.locator("optgroup")).toHaveCount(4);
  expect(await select.locator("optgroup").evaluateAll((g) => g.map((x) => (x as HTMLOptGroupElement).label))).toEqual(
    ["Agent", "Specialist", "Room", "Runs as"],
  );
  if (testInfo.project.name === "mobile") {
    expect((await select.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }

  await select.selectOption({ label: "Landing page" });
  await expect.poll(() => sent.at(-1)).toEqual({ engine: null, room: ROOM, specialist: null, runtime: null });
  await expect(sidebar.getByText("Design review")).toBeVisible();
  await expect(sidebar.getByText("Fix the login bug")).toHaveCount(0);

  // Another group replaces the pick: never two at once.
  await select.selectOption({ label: "Terminal sessions" });
  await expect.poll(() => sent.at(-1)).toEqual({ engine: null, room: "hide", specialist: null, runtime: "pty" });
  await expect(sidebar.getByText("Design review")).toHaveCount(0);
  await expect(sidebar.getByText("Cut the release")).toBeVisible();

  await select.selectOption({ label: "Designer" });
  await expect.poll(() => sent.at(-1)?.specialist).toBe("sp-design");
  await select.selectOption("codex");
  await expect.poll(() => sent.at(-1)).toEqual({ engine: "codex", room: "hide", specialist: null, runtime: null });

  await select.selectOption({ label: "All agents" });
  await expect.poll(() => sent.at(-1)).toEqual({ engine: null, room: "hide", specialist: null, runtime: null });
  await expect(sidebar.getByText("Design review")).toHaveCount(0);
  await expect(sidebar.getByText("Fix the login bug")).toBeVisible();
});
