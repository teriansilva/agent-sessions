import { expect, type Page, test } from "@playwright/test";
import { mockRoster, ROSTER } from "./roster";
import { TOUCH_FLOOR } from "./touchTarget";
import { specialistPath } from "../src/lib/routes";

// A specialist's Versions and Used by tabs (#2670), in a real browser on the desktop AND phone
// projects: every saved version listed and compared, what pins which version, and the updates —
// a mission through its Team panel's `assign` op, an automation through its PATCH and the server's
// own consent dialog. A session is never updated. The backend is mocked; agents come from the
// manifest roster, never named.

type Row = { id: string; kind?: string; present?: boolean; runtime?: string; tools?: { mcp?: string | null } };
const API = (ROSTER.engines as Row[]).find((e) => e.kind === "agent" && e.present && e.tools?.mcp)!;

const v = (n: number, o: Record<string, unknown> = {}) => ({
  version: n,
  title: "Reviewer",
  summary: "Reviews pull requests.",
  skills: [{ id: "pm-review", revision: "r-pm-review-1" }],
  engine: API.id,
  model: "deep-4",
  effort: "high",
  capacity: 2,
  created_at: 1765000000 + n * 86400,
  ...o,
});
const VERSIONS = [v(3, { model: "mimo-2", capacity: 3 }), v(2), v(1, { skills: [], effort: "medium" })];
const DETAIL = {
  id: "reviewer", revision: 5, archived: false, grade: null, live: 1, skills_missing: [], skills_outdated: [],
  current: VERSIONS[0], versions: VERSIONS,
};

const USAGE = {
  specialist: "reviewer",
  current_version: 3,
  archived: false,
  groups: {
    missions: {
      rows: [
        {
          kind: "mission", id: "m-412", label: "Review PR 412", step: "o1.review", step_title: "Review the diff",
          role: "assigned", version: 2, current: false, state: "planned", plan_revision: 4, approved: true,
          override: false, update: { available: true, reason: "" },
        },
        {
          kind: "mission", id: "m-500", label: "Running one", step: "o1.go", step_title: "Go",
          role: "assigned", version: 1, current: false, state: "running", plan_revision: 2, approved: true,
          override: false, update: { available: false, reason: "the mission is running: its team can't change now" },
        },
      ],
    },
    automations: {
      rows: [
        {
          kind: "automation", id: "a-prs", label: "PR reviews", version: 2, current: false, where: ["start_session"],
          pins: [{ where: "start_session", version: 2 }], state: "on", revision: 9, update: { available: true, reason: "" },
        },
      ],
    },
    sessions: {
      rows: [
        { kind: "session", id: `${API.id}:abc`, label: `${API.id}:abc`, version: 2, current: false, state: "live",
          update: { available: false, reason: "a session keeps its version until it ends" } },
      ],
    },
  },
};

const AUTOMATION = {
  id: "a-prs", name: "PR reviews", revision: 9, enabled: true,
  action: { kind: "start_session", engine: API.id, specialist: { specialist_id: "reviewer", version: 2 } },
};
const CONSENT = {
  detail: "this change widens what the automation may do; confirm it again",
  widened: ["the specialist"],
  scope_lines: ["Starts a session as Reviewer v3"],
  scope_digest: "sha256:" + "a".repeat(64),
};

async function backend(page: Page, posts: { url: string; body: unknown }[], usage: unknown = USAGE) {
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/config", (r) =>
    r.fulfill({ json: { csrf: "x", new_session_engines: [API.id], terminal_backend: "ws", auth_mode: "none",
      model_grades: {}, model_grades_rev: 1 } }));
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route(/\/api\/(folders|projects)(\?.*)?$/, (r) => r.fulfill({ json: { folders: [], projects: [] } }));
  await page.route("**/api/pulse/notifications", (r) =>
    r.fulfill({ json: { notifications: [], unread: 0, uncertain: 0, settled: [] } }));
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({ json: { sessions: [], next_offset: null, total: 0, facets: { projects: [], engines: [] } } }));
  await page.route("**/api/library/skills", (r) =>
    r.fulfill({ json: { skills: [{ id: "pm-review", revision: "r-pm-review-1", editable: true,
      files: { "SKILL.md": "---\nname: PM review\ndescription: x\n---\n" } }] } }));
  await page.route(/\/api\/specialists$/, (r) => r.fulfill({ json: { specialists: [DETAIL], templates: [] } }));
  await page.route(/\/api\/specialists\/reviewer$/, (r) => r.fulfill({ json: DETAIL }));
  await page.route(/\/api\/specialists\/reviewer\/usage$/, (r) => r.fulfill({ json: usage }));
  // One pinned version, read by the update itself (the button's version, never an older page's).
  await page.route(/\/api\/specialists\/reviewer\/versions\/\d+$/, (r) => {
    const n = Number(new URL(r.request().url()).pathname.split("/").pop());
    const v = VERSIONS.find((x) => x.version === n);
    return v ? r.fulfill({ json: v }) : r.fulfill({ status: 404, json: { detail: "unknown specialist version" } });
  });
  // The plan's revision on the server: every op makes a new one, and the listing is bound to it.
  let planRevision = 4;
  const listing = () => "sha256:" + String(planRevision).repeat(32).slice(0, 32);
  await page.route(/\/api\/missions\/m-412\/plan\/team\/choices\?step=o1\.[a-z]+$/, (r) =>
    r.fulfill({ json: { revision: planRevision, step: new URL(r.request().url()).searchParams.get("step"),
      candidates: { listing: listing(), choices: [
        { index: 0, specialist: { id: "other", version: 1 }, title: "Other", engine: API.id, model: "x", effort: null, grade: null, ok: true, reasons: [] },
        { index: 1, specialist: { id: "reviewer", version: 3 }, title: "Reviewer", engine: API.id, model: "mimo-2", effort: "high", grade: null, ok: true, reasons: [] },
      ] },
      overrides: { listing: "sha256:" + "c".repeat(32), choices: [] } } }));
  await page.route(/\/api\/missions\/m-412\/plan\/ops$/, (r) => {
    const body = r.request().postDataJSON();
    posts.push({ url: "ops", body });
    // The server's fence: a stale revision or a listing of another revision is refused.
    if (body.expected_revision !== planRevision || body.listing !== listing())
      return r.fulfill({ status: 409, json: { detail: `the plan changed: it is at revision ${planRevision}` } });
    planRevision += 1;
    return r.fulfill({ json: { revision: planRevision, replayed: false } });
  });
  await page.route(/\/api\/automations\/a-prs$/, (r) => {
    if (r.request().method() === "GET") return r.fulfill({ json: AUTOMATION });
    const body = r.request().postDataJSON();
    posts.push({ url: "patch", body });
    // The server's rule for an enabled automation: a widened scope needs the operator's consent.
    if (!body.consent) return r.fulfill({ status: 422, json: CONSENT });
    return r.fulfill({ json: { ...AUTOMATION, revision: 10, action: body.action } });
  });
  await mockRoster(page);
}

test("Versions lists every version and compares any two, field by field", async ({ page }) => {
  await backend(page, []);
  await page.goto(`${specialistPath("reviewer")}?tab=versions`);
  const list = page.getByTestId("version-list");
  await expect(list.getByRole("button")).toHaveCount(3);
  await expect(page.getByTestId("version-row-3")).toContainText("Current");
  await expect(page.getByTestId("version-row-3")).toContainText("changed: Model, Capacity");
  // Usage counts per version: v2 is pinned by a mission, an automation and a session.
  await expect(page.getByTestId("version-row-2")).toContainText("Used by 3");
  await expect(page.getByTestId("version-row-1")).toContainText("Used by 1");
  // The newest older version is compared with the current one first.
  await expect(page.getByTestId("version-row-2")).toHaveAttribute("aria-pressed", "true");
  const table = page.getByTestId("version-compare");
  const changed = table.locator("tr[data-changed]");
  await expect(changed).toHaveCount(2);
  await expect(changed.nth(0)).toContainText("deep-4");
  await expect(changed.nth(0)).toContainText("mimo-2");
  // Another pair: v1 against v2 changes effort and skills.
  await page.getByTestId("version-row-1").click();
  await page.getByTestId("version-compare-with").selectOption("2");
  await expect(changed).toHaveCount(2);
  // A revision is shown by its first 12 characters (a digest in real life).
  await expect(table).toContainText("PM review @ r-pm-review-");
  // The tab strip and the rows stay inside a phone's width, and every control is a touch target.
  const vw = await page.evaluate(() => document.documentElement.clientWidth);
  for (const el of await page.getByTestId("specialist-versions").locator("button, select").all()) {
    const box = (await el.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(vw + 1);
    expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
});

test("Used by updates a mission through its assign op and an automation through its consent", async ({ page }) => {
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  await backend(page, posts as never);
  await page.goto(specialistPath("reviewer"));
  await page.getByTestId("specialist-tab-used").click();
  await expect(page).toHaveURL(/tab=used/);
  await expect(page.getByTestId("specialist-tab-used")).toContainText("4 · 4 on older versions");

  const missions = page.getByTestId("used-by-missions");
  const rows = missions.getByTestId("used-by-row");
  await expect(rows).toHaveCount(2);
  // A running mission's team can't change: shown with why, no Update.
  await expect(rows.nth(1)).toContainText("its team can't change now");
  await expect(rows.nth(1).getByTestId("used-by-update")).toHaveCount(0);
  // A session is never updated.
  const session = page.getByTestId("used-by-sessions").getByTestId("used-by-row");
  await expect(session).toContainText("a session keeps its version until it ends");
  await expect(session.getByTestId("used-by-update")).toHaveCount(0);

  await rows.nth(0).getByTestId("used-by-update").click();
  await expect(rows.nth(0)).toContainText("Plan revision 5: approve the plan again");
  const op = posts.find((p) => p.url === "ops")!.body;
  // The index of v3 in the server's own listing, fenced on the plan revision it was read at.
  expect(op).toMatchObject({ op: "assign", step: "o1.review", index: 1, listing: "sha256:" + "4".repeat(32), expected_revision: 4 });
  expect(op.operation_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(op.reason).toBeTruthy();

  const auto = page.getByTestId("used-by-automations").getByTestId("used-by-row");
  await auto.getByTestId("used-by-update").click();
  // The enabled automation asks for consent in the server's own dialog; nothing is consented for
  // the operator.
  const dialog = page.getByTestId("consent-dialog");
  await expect(dialog).toContainText("Starts a session as Reviewer v3");
  const patches = () => posts.filter((p) => p.url === "patch").map((p) => p.body);
  expect(patches()).toHaveLength(1);
  expect(patches()[0]).not.toHaveProperty("consent");
  expect(patches()[0]).toMatchObject({ revision: 9, action: { specialist: { specialist_id: "reviewer", version: 3 } } });
  await page.getByTestId("consent-agree").check();
  await page.getByTestId("consent-confirm").click();
  await expect(auto).toContainText("Updated and approved.");
  expect(patches()[1]).toMatchObject({ consent: true, scope_digest: CONSENT.scope_digest });
});

test("an unreadable store says so instead of showing nothing uses it", async ({ page }) => {
  await backend(page, [], {
    ...USAGE,
    groups: { ...USAGE.groups, automations: { rows: [], unavailable: "the automations could not be read (OperationalError)" } },
  });
  await page.goto(`${specialistPath("reviewer")}?tab=used`);
  await expect(page.getByTestId("used-by-automations")).toContainText("Couldn’t check: the automations could not be read");
  await expect(page.getByTestId("used-by-automations")).not.toContainText("None.");
});

test("Update all moves two steps of one mission, reading the new revision between them", async ({ page }) => {
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  const step = (id: string, title: string) => ({
    ...USAGE.groups.missions.rows[0], step: id, step_title: title,
  });
  await backend(page, posts as never, {
    ...USAGE,
    groups: {
      missions: { rows: [step("o1.review", "Review the diff"), step("o1.check", "Check the fix")] },
      automations: { rows: [] },
      sessions: { rows: [] },
    },
  });
  await page.goto(`${specialistPath("reviewer")}?tab=used`);
  await page.getByTestId("used-by-update-all").click();
  const rows = page.getByTestId("used-by-missions").getByTestId("used-by-row");
  await expect(rows.nth(1)).toContainText("Plan revision 6");
  await expect(rows.nth(0)).toContainText("Plan revision 5");
  const ops = posts.filter((p) => p.url === "ops").map((p) => p.body);
  expect(ops.map((o) => [o.step, o.expected_revision])).toEqual([["o1.review", 4], ["o1.check", 5]]);
  expect(ops[0].operation_id).not.toEqual(ops[1].operation_id);
});

test("records that could not be read leave the list marked incomplete, and no count is definite", async ({ page }) => {
  await backend(page, [], { ...USAGE, groups: { ...USAGE.groups, missions: { ...USAGE.groups.missions, skipped: 2 } } });
  await page.goto(`${specialistPath("reviewer")}?tab=used`);
  await expect(page.getByTestId("used-by-missions").getByTestId("used-by-skipped")).toContainText(
    "2 could not be read, so this list may be incomplete",
  );
  await page.getByTestId("specialist-tab-versions").click();
  await expect(page.getByTestId("version-row-2")).not.toContainText("Used by");
  await expect(page.getByTestId("version-row-1")).not.toContainText("Unused");
});
