import { expect, test, type Page } from "@playwright/test";
import { mockRoster } from "./roster";
import { TOUCH_FLOOR } from "./touchTarget";

// #2668 P1: every open decision of an API session is pinned in the dock above the composer. A
// permission request used to render inline in its turn, so the conversation that followed pushed
// it (and its buttons) out of view while the session sat "waiting for your decision".

const ID = "d410d52a-4d13-4e9b-a4f6-5c4110378070";
const TURN = "d410d52a-4d13-4e9b-a4f6-5c4110378071";
type Json = Record<string, unknown>;

function command(id: string, text = "git status", extra: Json = {}): Json {
  return {
    request_id: id, turn_id: TURN, kind: "command", complete: true, choices: ["approve", "reject", "cancel"],
    payload_digest: `digest-${id}`, payload: { command: text, cwd: "/home/u/project" }, ...extra,
  };
}

/** A long conversation before the waiting turn, so the log scrolls. */
function filler(n: number): Json[] {
  return Array.from({ length: n }, (_, i) => ({
    turn_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, state: "completed",
    text: `Earlier message ${i}`, reply: "A long earlier reply line.\n\n".repeat(6), tools: [],
    text_truncated: false, reply_truncated: false,
  }));
}

async function setup(page: Page, theme: string, requests: Json[], earlier = 10) {
  await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
  await page.route("**/api/**", (r) => r.fulfill({ status: 404, json: {} }));
  await page.route("**/api/config", (r) => r.fulfill({ json: { csrf: "x", auth_mode: "none", theme, default_project: "/home/u/project", new_session_engines: ["codex-api"], unavailable_clients: [], overview_expanded: [], projects_hidden: [], terminal_backend: "ws" } }));
  await page.route("**/api/sessions**", (r) => r.fulfill({ json: { sessions: [], total: 0, next_offset: null, facets: { projects: [], engines: [] } } }));
  await page.route(/\/api\/projects(\?.*)?$/, (r) => r.fulfill({ json: { projects: [] } }));
  await mockRoster(page);
  const state = {
    session_key: `codex-api:${ID}`, revision: 4, event_cursor: 4, cwd: "/home/u/project",
    state: "awaiting_approval", active_turn: TURN, read_only: null, omitted_turns: 0,
    model_requested: null, model_effective: null, native: { worker: "w1" },
    turns: [...filler(earlier), { turn_id: TURN, operation_id: TURN, state: "awaiting_approval", text: "Review the bugs", reply: "", tools: [], text_truncated: false, reply_truncated: false }],
    pending_requests: requests,
  };
  const decisions: Json[] = [];
  await page.route("**/api/structured/sessions/**", async (r) => {
    const url = r.request().url();
    if (url.includes("/events?")) return r.fulfill({ json: { revision: state.revision, next_cursor: state.revision, events: [] } });
    if (url.endsWith("/decisions")) {
      const body = r.request().postDataJSON() as Json;
      decisions.push(body);
      state.pending_requests = state.pending_requests.filter((x) => x.request_id !== body.request_id);
      state.revision++;
      state.event_cursor = state.revision;
      return r.fulfill({ json: { decision: body.decision, handoff: "sent" } });
    }
    return r.fulfill({ json: state });
  });
  await page.goto(`/s/codex-api/${ID}`);
  return { state, decisions };
}

const dock = (page: Page) => page.getByTestId("structured-question-dock");
const log = (page: Page) => page.getByTestId("api-log");
const composer = (page: Page) => page.getByRole("textbox", { name: "Message Codex" });

for (const theme of ["dark", "light"]) {
  test(`#2668: a permission request stays above the composer while the log scrolls (${theme})`, async ({ page }, testInfo) => {
    const { decisions } = await setup(page, theme, [command("7", "git push origin main")]);
    const approve = dock(page).getByRole("button", { name: "Approve once", exact: true });
    await expect(approve).toBeVisible();
    // Read the conversation from the top: the request and its buttons stay in view.
    await log(page).evaluate((el) => { el.scrollTop = 0; });
    await expect(approve).toBeInViewport();
    // The log keeps a one-line marker where it was asked, never the card.
    await expect(log(page).getByTestId("structured-request")).toHaveCount(0);
    await expect(log(page).getByTestId("structured-decision-marker")).toContainText("decide below");
    await expect(page.getByTestId("structured-dock-count")).toContainText("1 waiting");
    // The dock leaves the log at least half the pane and never covers the composer.
    const pane = (await page.getByTestId("structured-pane").boundingBox())!;
    const box = (await dock(page).boundingBox())!;
    expect(box.height).toBeLessThanOrEqual(pane.height * 0.5 + 1);
    const comp = (await composer(page).boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(comp.y + 1);
    expect((await approve.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    await page.screenshot({ path: testInfo.outputPath(`decision-dock-${theme}.png`) });
    // Deciding from the dock is the same decision, and the dock empties.
    await approve.click();
    await expect.poll(() => decisions.length).toBe(1);
    expect(decisions[0]).toMatchObject({ request_id: "7", decision: "approve" });
    await expect(dock(page)).toBeHidden();
  });
}

test("#2668: the marker brings a minimised dock back and focuses its first action", async ({ page }) => {
  await setup(page, "dark", [command("7")]);
  const minimise = page.getByTestId("structured-dock-minimise");
  expect((await minimise.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  await minimise.click();
  await expect(dock(page).getByRole("button", { name: "Approve once", exact: true })).toBeHidden();
  await log(page).getByTestId("structured-decision-marker").click();
  await expect(dock(page).getByRole("button", { name: "Approve once", exact: true })).toBeFocused();
});

test("#2668: a turn's request and a background task's request page in the dock, by keyboard", async ({ page }) => {
  const background = command("bg-1", "npm test", {
    // On purpose the id of a turn on screen: the request is still ONE item, in its own queue.
    turn_id: "00000000-0000-4000-8000-000000000003",
    background_task: { task_id: "t-1", description: "Run the test suite" },
    choices: ["approve", "reject"],
  });
  await setup(page, "dark", [command("7", "git status"), background]);
  await expect(page.getByTestId("structured-dock-count")).toContainText("2 waiting");
  const position = page.getByTestId("structured-dock-position");
  await expect(position).toHaveText(/^1\/2$/);
  const visibleCommands = () => dock(page).locator("[data-testid=structured-request]").filter({ visible: true });
  const first = await visibleCommands().first().textContent();
  const next = page.getByRole("button", { name: "Next decision" });
  expect((await next.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  await next.focus();
  await page.keyboard.press("Enter");
  await expect(position).toHaveText(/^2\/2$/);
  await expect(next).toBeFocused();
  expect(await visibleCommands().first().textContent()).not.toBe(first);
  await page.keyboard.press(" ");
  await expect(position).toHaveText(/^1\/2$/);
  expect(await visibleCommands().first().textContent()).toBe(first);
});

test("#2668: at 320×568 a long command keeps the composer reachable; focus moves dock → composer", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const long = `d=$(cat /tmp/.dir_* | head -1); ${"curl -s -K $d/c https://tfs.example.test/_apis/wit/workitems/10310 | python3 -c 'import json,sys'; ".repeat(12)}rm -f /tmp/.dir_*`;
  await setup(page, "dark", [command("7", long, { risk: { level: "risky", reasons: ["deletes files recursively or forcibly"] } })], 4);
  const approve = dock(page).getByRole("button", { name: "Approve once", exact: true });
  await expect(approve).toBeVisible();
  // The composer is still on screen, under the dock.
  await expect(composer(page)).toBeInViewport();
  const box = (await dock(page).boundingBox())!;
  const comp = (await composer(page).boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(comp.y + 1);
  // The dock's body scrolls inside its cap rather than pushing the composer off.
  const body = dock(page).locator("[data-dock-key]").first().locator("..");
  const { scroll, client } = await body.evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight }));
  expect(client).toBeGreaterThan(0);
  expect(scroll).toBeGreaterThanOrEqual(client);
  // Keyboard: from the dock's action, Tab reaches the composer.
  await approve.focus();
  let reached = false;
  for (let i = 0; i < 25 && !reached; i++) {
    await page.keyboard.press("Tab");
    reached = await composer(page).evaluate((el) => el === document.activeElement);
  }
  expect(reached).toBe(true);
});
