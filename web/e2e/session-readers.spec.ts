/** Who has read a message in a shared API session (#2866 P3), in a real browser on desktop and
 *  phone, from each side: the owner, a visitor on a link and a paired instance. The server is a
 *  model of the three snapshots; positions and access rules are `tests/test_session_reads.py`'s. */
import { expect, test, type Page } from "@playwright/test";

import { GRANT_A, openPane, setup, snapshot, turn } from "./shareFixture";
import { ACTIVE, ID, mockStructuredGuidance } from "./structuredGuidanceFixture";

type Json = Record<string, unknown>;
const NOW = Math.floor(Date.now() / 1000);
const reader = (kind: string, name: string | null, seq: number): Json => ({
  id: kind === "host" ? "host" : `${kind}-${name}`, kind, name, seq, at: NOW, from: 1, left: false,
});
const reads = (tag: string, people: Json[], over: Json = {}) => ({ tag: tag.repeat(16), people, more: 0, ...over });
const LONG = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1} of the answer.`).join("\n\n");

/** Every position the page reports to `path`. */
async function reports(page: Page, path: RegExp) {
  const seen: number[] = [];
  await page.route(path, (r) => {
    seen.push((r.request().postDataJSON() as { seq: number }).seq);
    return r.fulfill({ json: { moved: true } });
  });
  return seen;
}

test("the owner sees who read each message, and tells nobody while the session is private", async ({ page }) => {
  const { state } = await mockStructuredGuidance(page, "claude-api", "interrupt");
  const seen = await reports(page, /\/api\/structured\/sessions\/[^/]+\/seen$/);
  const s = state as unknown as Json;
  Object.assign(state.turns[0], { position: 2, reply: LONG });
  Object.assign(state.turns[1], { position: 3, state: "completed", reply: LONG, author: { name: "Alex", via: "public_link" } });
  Object.assign(s, { state: "idle", active_turn: null });
  state.turns[0].state = "completed";
  await page.goto(`/s/claude-api/${ID}`);
  const mine = page.getByTestId("structured-turn").filter({ hasText: "Check startup." });
  await expect(mine.locator('[data-receipt="read"]').first()).toBeAttached();
  await expect(page.getByTestId("read-by")).toHaveCount(0); // shared with nobody
  await page.waitForTimeout(3_500);
  expect(seen).toEqual([]);

  s.reads = reads("a", [reader("visitor", "Alex", 3), reader("peer", "gpu-box", 2)], { audience: "one" });
  state.revision++;
  await expect(mine.getByTestId("read-faces")).toHaveText("AG");
  // The conversation is at the end of a long answer: its message above has been passed.
  await expect.poll(() => seen).toEqual([3]);
  // Its author is no reader of their own message; the paired instance has not come that far.
  const theirs = page.getByTestId("structured-turn").filter({ hasText: "Only inspect the files." });
  await expect(theirs.getByTestId("read-faces")).toHaveCount(0);
  await theirs.getByTestId("read-by").scrollIntoViewIfNeeded();
  await theirs.getByTestId("read-by").click();
  await expect(theirs.getByTestId("readers").locator("li")).toHaveText([/gpu-box\s*not read yet/]);
  // A new link has heard nothing yet.
  s.reads = reads("b", [], { audience: "two" });
  state.revision++;
  await expect.poll(() => seen.length).toBe(2);
  expect(ACTIVE).toBeTruthy();
});

test("a visitor sees that the owner read, and reports only once they gave a name", async ({ page }) => {
  let name: string | null = null;
  let held = reads("a", []);
  const seen: number[] = [];
  const share = () => ({
    link: "LINK", kind: "api", mode: "send", title: "Checkout", expires_at: null, name, name_required: !name,
  });
  const message = (id: string, position: number, text: string, mine: boolean): Json => ({
    kind: "operator", turn_id: id, position, state: "completed", delivery: null, text, text_truncated: false,
    reply: "Done.", reply_ts: NOW, reply_truncated: false, attachments: [], tools: [], tools_truncated: false,
    author: mine ? { name: "Alex", via: "public_link" } : null, mine,
  });
  await page.route(/\/p\/[A-Za-z0-9_-]*$/, async (r) => {
    const response = await r.fetch({ url: new URL("/share.html", r.request().url()).toString() });
    await r.fulfill({ response });
  });
  await page.route("**/api/**", (r) => r.fulfill({ status: 599, json: { detail: "operator route from the viewer" } }));
  await page.route(/\/api\/public\/.*/, (r) => {
    const path = new URL(r.request().url()).pathname;
    if (path === "/api/public/unlock" || path === "/api/public/share")
      return r.fulfill({ json: { share: share(), csrf: "c" } });
    if (path === "/api/public/name") {
      name = (r.request().postDataJSON() as { name: string }).name;
      return r.fulfill({ json: { share: share() } });
    }
    if (path === "/api/public/seen") {
      expect(r.request().headers()["x-csrf-token"]).toBe("c");
      seen.push((r.request().postDataJSON() as { seq: number }).seq);
      return r.fulfill({ json: { moved: true } });
    }
    if (path === "/api/public/events") return r.fulfill({ json: { link: "LINK", revision: 9, next_cursor: 9, events: [] } });
    if (path === "/api/public/session")
      return r.fulfill({ json: {
        link: "LINK", revision: 9, event_cursor: 9, state: "idle", active_turn: null, omitted_turns: 0,
        turns: [message("t1", 4, "Is it ready?", false), message("t2", 7, "Yes, ship it.", true)],
        pending_requests: [], read_only: false, images: true, can_send: true, mission_held: false,
        operator_name: "Marcus", ...(name ? { reads: held } : {}),
      } });
    return r.fulfill({ status: 404, json: { detail: "unmocked" } });
  });
  await page.goto("/p/token");
  await expect(page.getByText("Yes, ship it.")).toBeVisible();
  await page.waitForTimeout(3_500);
  expect(seen).toEqual([]);
  await page.getByRole("button", { name: "Join to write" }).click();
  await expect(page.getByTestId("share-name-form-dialog")).toContainText("which messages you have read");
  await page.getByTestId("share-name-form").locator("input").fill("Alex");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect.poll(() => seen, { timeout: 15_000 }).toEqual([7]);
  await expect(page.getByTestId("read-by")).toHaveCount(0);
  held = reads("b", [{ ...reader("host", "Marcus", 7) }]);
  const own = page.locator('[data-turn="t2"]');
  await expect(own.getByTestId("read-faces")).toHaveText("M", { timeout: 15_000 });
  await own.getByTestId("read-by").click();
  await expect(own.getByTestId("readers")).toContainText("Marcus");
  // The owner is no reader of the owner's own message.
  await expect(page.locator('[data-turn="t1"]').getByTestId("read-by")).toHaveCount(0);
  // Another name is another reader: the same screen is reported again, without a new message.
  await page.getByRole("button", { name: "change name" }).click();
  await page.getByTestId("share-name-form").locator("input").fill("Tom");
  await page.getByRole("button", { name: "Save" }).click();
  await expect.poll(() => seen, { timeout: 15_000 }).toEqual([7, 7]);
});

test("a paired instance sees that the owner read, and never asks an older one", async ({ page }) => {
  const own = turn("bbbbbbbb-0000-4000-8000-000000000001", "Which LUT is in use?", "ACES 1.3.", {
    position: 4, author: { name: "studio", via: "peer" },
  });
  let build: "old" | "new" = "old";
  let host = 0;
  const asked: (string | null)[] = [];
  await setup(page, (f) => {
    f.onRead = (kind) =>
      kind === "events"
        ? { json: { link: "L".repeat(24), revision: 5, next_cursor: 5, events: [] } }
        : { json: snapshot([own], build === "new" ? { reads: reads("a", []) } : {}) };
  });
  const seen = await reports(page, new RegExp(`/api/federation/remote/[^/]+/${GRANT_A}/seen$`));
  await page.route(new RegExp(`/remote/[^/]+/${GRANT_A}/events`), async (r) => {
    const tag = new URL(r.request().url()).searchParams.get("reads");
    asked.push(tag);
    const now = reads(host ? "b" : "a", host ? [reader("host", null, host)] : []);
    return r.fulfill({ json: {
      link: "L".repeat(24), revision: 5, next_cursor: 5, events: [],
      ...(tag !== null && tag !== now.tag ? { reads: now } : {}),
    } });
  });
  await openPane(page);
  await expect(page.getByText("Which LUT is in use?")).toBeVisible();
  await page.waitForTimeout(3_500);
  expect(seen).toEqual([]);
  expect(asked.every((t) => t === null)).toBe(true);

  build = "new";
  await page.reload();
  await expect(page.getByText("The others here see what you have read.")).toBeVisible();
  await expect.poll(() => seen).toEqual([4]);
  await expect(page.getByTestId("read-by")).toHaveCount(0);
  host = 4;
  await expect(page.getByTestId("read-faces")).toHaveText("G");
  await page.getByTestId("read-by").click();
  await expect(page.getByTestId("readers")).toContainText("gpu-box");
});
