/** HQ's step list (#2251), in a real browser, desktop and mobile.
 *
 *  What a DOM emulator cannot prove: that exactly ONE card is on screen (the current step's, in
 *  its slot, never again in its turn); that a card HQ replaced is gone and the card that took its
 *  place shows what changed; that the list is drawn once, under the newest turn that changed it,
 *  with a quiet line where it was; that "Discuss this step" works by keyboard and keeps a draft
 *  already in the box; that End steps posts the list id; that the controls meet the 44px floor on
 *  a phone and nothing scrolls sideways.
 *
 *  And a step HQ left without a card (#2475): it says so and offers "Create the card", which asks
 *  once and starts nothing; HQ writing it, the card arriving, a proven refusal, an answer that
 *  never came (the same turn id again, one turn), where the focus goes, Stop in the composer and
 *  End steps meanwhile, and a reload.
 */
import { expect, test, type Locator, type Page, type Route } from "@playwright/test";

import { CID, minTarget, noSidewaysScroll, open, PID, shell } from "./askOperationShell";
import { openAsk, pickConversation } from "./askSidebar";
import { ASK_STREAM, turnOf, type FakeAsk, type FakeTurn } from "./askStream";

const OLD = "b".repeat(32);
const LIST = "c".repeat(16);

function card(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action_id: PID,
    kind: "operation",
    op: "project.create",
    risk: "reversible",
    label: "Create project",
    verb: "Create project",
    title: "",
    text: "Creates the project “Rentals” in the folder you choose below.",
    needs: ["folder"],
    state: "pending",
    summary: "",
    reason: "",
    can_confirm: true,
    can_dismiss: true,
    ...over,
  };
}

function steps(turn: string, created: string, over: Record<string, unknown> = {}) {
  const step = (n: number, sid: string, title: string, state: string, cards: string[] = []) => ({
    sid,
    n,
    title,
    detail: n === 2 ? "Eine Claude-Code-Session im neuen Projekt legt das Repo an." : "",
    needs: n === 2 ? ["s00000001"] : [],
    state,
    reason: "",
    outcome: "",
    cards,
    settled_at: null,
  });
  return {
    id: LIST,
    revision: 2,
    title: "Set up Rentals",
    status: "active",
    current: "s00000001",
    drawn_at_turn: turn,
    created_turn: created,
    owed: false,
    steps: [
      step(1, "s00000001", "Projekt „Rentals“ anlegen", "now", [PID]),
      step(2, "s00000002", "Forgejo-Repo „Rentals“ anlegen und auschecken", "next"),
      step(3, "s00000003", "Playbook „Rentals“", "next"),
    ],
    ...over,
  };
}

/** Two turns: the first staged "Housing" (since replaced), the second the corrected card. */
async function setup(page: Page): Promise<FakeAsk> {
  const fake = await shell(page, card());
  const conv = fake.conversations[0];
  const first = conv.turns[0];
  first.question = "Erstelle ein neues Projekt Housing, ein Forgejo-Repo, ein Playbook";
  first.answer = "Drei Schritte; vor dir liegt Schritt 1.";
  first.proposals = [
    card({
      action_id: OLD,
      text: "Creates the project “Housing” in the folder you choose below.",
      state: "dismissed",
      replaced_by: PID,
      can_confirm: false,
      can_dismiss: false,
    }),
  ];
  const second = turnOf("Nenne das Projekt besser Rentals", {
    answer: "Erledigt: das Projekt heißt jetzt „Rentals“.",
  });
  second.proposals = [
    card({ replaces: OLD, changes: [{ field: "name", from: "Housing", to: "Rentals" }] }),
  ];
  conv.turns.push(second);
  conv.step_lists = [steps(second.turn_id, first.turn_id)];
  return fake;
}

test("one card on screen: the current step's, in its slot; the replaced card is gone", async ({
  page,
}) => {
  await setup(page);
  await open(page);
  const list = page.getByTestId("ask-steps");
  await expect(list).toBeVisible();
  await expect(page.getByTestId("ask-steps")).toHaveCount(1);
  // Exactly one card, and it is in the step's slot.
  await expect(page.getByTestId("ask-operation")).toHaveCount(1);
  await expect(list.getByTestId("ask-step-slot").getByTestId("ask-operation")).toHaveCount(1);
  await expect(page.getByText("Creates the project “Housing”")).toHaveCount(0);
  // The card that replaced it says what changed.
  const changed = list.getByTestId("ask-card-changed");
  await expect(changed).toContainText("Name");
  await expect(changed.locator("s")).toHaveText("Housing");
  await expect(changed).toContainText("Rentals");
  // The rows: now, then two upcoming steps with their Discuss buttons.
  await expect(list.getByTestId("ask-step")).toHaveCount(3);
  await expect(list.getByTestId("ask-steps-progress")).toContainText("Step 1 of 3");
  await expect(list.getByTestId("ask-step-discuss")).toHaveCount(2);
  await expect(list.getByText("Needs step 1")).toBeVisible();
  // Drawn once, under the newest turn; the first turn keeps one quiet line.
  const turns = page.getByTestId("ask-turn");
  await expect(turns.nth(1).getByTestId("ask-steps")).toHaveCount(1);
  await expect(turns.nth(0).getByTestId("ask-steps")).toHaveCount(0);
  await expect(turns.nth(0).getByTestId("ask-steps-moved")).toBeVisible();
  await noSidewaysScroll(page);
});

test("Discuss this step by keyboard puts the step in front of the draft", async ({ page }) => {
  await setup(page);
  await open(page);
  const box = page.getByTestId("ask-sidebar").locator("textarea").first();
  await box.fill("bitte privat");
  const discuss = page.getByTestId("ask-step-discuss").first();
  await discuss.focus();
  await page.keyboard.press("Enter");
  await expect(box).toHaveValue("Step 2: bitte privat");
  await expect(box).toBeFocused();
  // Again: the prefix is not doubled.
  await discuss.focus();
  await page.keyboard.press("Enter");
  await expect(box).toHaveValue("Step 2: bitte privat");
});

test("End steps posts the list id and the list reads ended", async ({ page }) => {
  const fake = await setup(page);
  const bodies: unknown[] = [];
  await page.route(`**/api/ask/conversations/${CID}/steps/end`, (r) => {
    bodies.push(r.request().postDataJSON());
    const conv = fake.conversations[0];
    const lst = conv.step_lists![0] as Record<string, unknown>;
    lst.status = "ended";
    lst.current = null;
    lst.steps = (lst.steps as Record<string, unknown>[]).map((x) => ({ ...x, state: "ended" }));
    const p = conv.turns[1].proposals![0];
    Object.assign(p, { state: "dismissed", can_confirm: false, can_dismiss: false });
    return r.fulfill({ json: { steps: lst } });
  });
  await open(page);
  await page.getByTestId("ask-steps-end").click();
  await expect(page.getByTestId("ask-steps")).toHaveAttribute("data-status", "ended");
  expect(bodies).toEqual([{ list_id: LIST }]);
  await expect(page.getByTestId("ask-steps-progress")).toContainText("Ended");
  await expect(page.getByTestId("ask-steps-end")).toHaveCount(0);
  await expect(page.getByTestId("ask-operation")).toHaveCount(0);
});

test("the step controls meet the touch floor", async ({ page }, info) => {
  test.skip(info.project.name !== "mobile", "the 44px floor is the phone's");
  await setup(page);
  await open(page);
  await minTarget(page.getByTestId("ask-step-discuss").first());
  await minTarget(page.getByTestId("ask-steps-end"));
  await noSidewaysScroll(page);
});

// ---- a step without a card (#2475) --------------------------------------------------------------

const NO_CARD =
  'I did not create a card for step 2, "Forgejo-Repo anlegen", so there is nothing to confirm yet.';
const SID = "s00000002";

type Turn = FakeTurn & { via?: string; create_card?: string };
interface Req {
  turn_id: string;
  text?: string;
  create_card?: { list_id: string; revision: number; sid: string };
}

/** Step 1 done, step 2 without a card after HQ's continuation said so. */
async function emptyStep(page: Page): Promise<FakeAsk> {
  const fake = await shell(
    page,
    card({ action_id: OLD, state: "done", can_confirm: false, can_dismiss: false }),
  );
  const conv = fake.conversations[0];
  const said: Turn = { ...turnOf("[BattleLab note]", { answer: NO_CARD }), via: "card" };
  conv.turns.push(said);
  const l = steps(said.turn_id, conv.turns[0].turn_id, { current: SID });
  const [one, two, three] = l.steps;
  Object.assign(one, { state: "done", cards: [OLD], outcome: "Project created." });
  Object.assign(two, { state: "now", cards: [], no_card: true });
  l.steps = [one, two, three];
  conv.step_lists = [l];
  return fake;
}

async function openEmpty(page: Page): Promise<Locator> {
  await page.goto("/dashboard");
  const panel = await openAsk(page);
  await pickConversation(panel);
  await expect(panel.getByTestId("ask-steps")).toBeVisible();
  return panel;
}

const stepOf = (fake: FakeAsk) =>
  (fake.conversations[0].step_lists![0] as { steps: Record<string, unknown>[] }).steps[1];

/** The server admits a create request: its turn is stored, running. */
function admit(fake: FakeAsk, req: Req): Turn {
  const t = {
    ...turnOf("[BattleLab note: create]", { answer: "" }, req.turn_id),
    via: "card",
    create_card: req.create_card!.sid,
    status: "pending",
    answer: null,
  } as Turn;
  const conv = fake.conversations[0];
  if (!conv.turns.some((x) => x.turn_id === t.turn_id)) conv.turns.push(t);
  delete stepOf(fake).no_card;
  return t;
}

/** …and its turn settles: with the step's card, on the fixed text, or stopped. */
function settle(fake: FakeAsk, t: Turn, how: "card" | "none" | "stopped"): Turn {
  const conv = fake.conversations[0];
  const at = conv.turns.findIndex((x) => x.turn_id === t.turn_id);
  const now = {
    ...t,
    status: how === "stopped" ? "stopped" : "done",
    answer: how === "stopped" ? null : how === "card" ? "Step 2’s card is below." : NO_CARD,
    proposals: how === "card" ? [card({ text: "Creates the repository." })] : [],
    steps_changed: how !== "stopped",
  } as unknown as Turn;
  if (at >= 0) conv.turns[at] = now;
  if (how === "card") stepOf(fake).cards = [PID];
  else stepOf(fake).no_card = true;
  if (how !== "stopped") (conv.step_lists![0] as Record<string, unknown>).drawn_at_turn = t.turn_id;
  return now;
}

const line = (r: Route, turn: Turn) =>
  r.fulfill({
    status: 200,
    contentType: "application/x-ndjson",
    body: JSON.stringify({ type: "turn", status: 200, turn }) + "\n",
  });

/** The create request's stream, held open until `release`. */
async function heldStream(page: Page, fake: FakeAsk) {
  const reqs: Req[] = [];
  const gate: { route?: Route; turn?: Turn } = {};
  await page.route(ASK_STREAM, (r) => {
    const req = r.request().postDataJSON() as Req;
    reqs.push(req);
    gate.route = r;
    gate.turn = admit(fake, req);
  });
  return {
    reqs,
    turn: () => gate.turn!,
    release: (how: "card" | "none" | "stopped") =>
      line(gate.route!, settle(fake, gate.turn!, how)),
  };
}

const focusIn = (page: Page, testid: string) =>
  page.evaluate(
    (id) => Boolean(document.activeElement?.closest(`[data-testid="${id}"]`)),
    testid,
  );

test("a step without a card says so, and Create the card asks once and starts nothing", async ({
  page,
}, info) => {
  const fake = await emptyStep(page);
  const held = await heldStream(page, fake);
  const decided: string[] = [];
  await page.route("**/api/ask/proposals/**", (r) => {
    decided.push(r.request().url());
    return r.fulfill({ status: 500, json: {} });
  });
  const panel = await openEmpty(page);
  const list = panel.getByTestId("ask-steps");
  const row = list.locator(`[data-sid="${SID}"]`);
  await expect(row).toContainText("No card");
  const empty = list.getByTestId("ask-step-empty");
  await expect(empty).toContainText("No card was created for this step.");
  await expect(empty).toContainText("Nothing starts until you decide on it.");
  const create = empty.getByTestId("ask-step-create");
  await expect(create).toHaveText("Create the card");
  if (info.project.name === "mobile") {
    await minTarget(create);
    await minTarget(empty.getByTestId("ask-step-discuss-current"));
  }
  await noSidewaysScroll(page);
  // By keyboard on the desktop, by touch on the phone.
  if (info.project.name === "mobile") await create.tap();
  else {
    await create.focus();
    await page.keyboard.press("Enter");
  }
  await expect(list.getByTestId("ask-step-writing")).toContainText("HQ is writing the card.");
  await expect(empty).toHaveCount(0);
  await expect(row).toContainText("Now");
  // Its own line, never a bubble of the Commander's; the list is under it.
  const last = panel.getByTestId("ask-turn").last();
  await expect(last.getByTestId("ask-continuation")).toHaveText(/You asked for step 2’s card/);
  await expect(last.getByTestId("ask-steps")).toHaveCount(1);
  await expect(panel.getByTestId("ask-steps")).toHaveCount(1);
  await expect(panel.getByText("[BattleLab note")).toHaveCount(0);
  if (info.project.name !== "mobile") expect(await focusIn(page, "ask-step-slot")).toBe(true);
  expect(held.reqs).toHaveLength(1);
  expect(held.reqs[0].create_card).toEqual({ list_id: LIST, revision: 2, sid: SID });
  expect(held.reqs[0].text).toBeUndefined();

  await held.release("card");
  const slot = list.getByTestId("ask-step-slot");
  await expect(slot.getByTestId("ask-operation")).toBeVisible();
  await expect(list.getByTestId("ask-step-writing")).toHaveCount(0);
  await expect(panel.getByTestId("ask-operation")).toHaveCount(1); // exactly one
  if (info.project.name !== "mobile") expect(await focusIn(page, "ask-step-slot")).toBe(true);
  expect(held.reqs).toHaveLength(1);
  expect(decided).toEqual([]);
  await noSidewaysScroll(page);
});

test("still no card: HQ's words and the control, next to each other; nothing repeats", async ({
  page,
}) => {
  const fake = await emptyStep(page);
  const held = await heldStream(page, fake);
  const panel = await openEmpty(page);
  await panel.getByTestId("ask-step-create").click();
  await expect(panel.getByTestId("ask-step-writing")).toBeVisible();
  await held.release("none");
  const last = panel.getByTestId("ask-turn").last();
  await expect(last.getByTestId("ask-answer")).toContainText("nothing to confirm yet");
  await expect(last.getByTestId("ask-step-create")).toBeEnabled();
  await page.waitForTimeout(2500);
  expect(held.reqs).toHaveLength(1);
});

test("a proven refusal says HQ was not asked, keeps the control and adds no turn", async ({
  page,
}, info) => {
  await emptyStep(page);
  const reqs: Req[] = [];
  await page.route(ASK_STREAM, (r) => {
    reqs.push(r.request().postDataJSON() as Req);
    return r.fulfill({
      status: 409,
      json: { detail: "a question is already running in this conversation", asked: false },
    });
  });
  const panel = await openEmpty(page);
  const create = panel.getByTestId("ask-step-create");
  if (info.project.name === "mobile") await create.tap();
  else {
    await create.focus();
    await page.keyboard.press("Enter");
  }
  const said = panel.getByTestId("ask-step-refused");
  await expect(said).toContainText(
    "HQ was not asked: a question is already running in this conversation.",
  );
  await expect(panel.getByTestId("ask-turn")).toHaveCount(2);
  await expect(create).toBeEnabled();
  if (info.project.name !== "mobile")
    await expect.poll(() => focusIn(page, "ask-step-slot")).toBe(true);
  // The next press is a new request.
  await create.click();
  await expect.poll(() => reqs.length).toBe(2);
  expect(reqs[1].turn_id).not.toBe(reqs[0].turn_id);
});

test("an answer that never came is not called a refusal; trying again is the same request", async ({
  page,
}) => {
  const fake = await emptyStep(page);
  const reqs: Req[] = [];
  await page.route(ASK_STREAM, (r) => {
    const req = r.request().postDataJSON() as Req;
    reqs.push(req);
    if (reqs.length === 1) return r.abort("connectionreset"); // never reached the server
    if (reqs.length === 2)
      // A gateway's own page, then the server's refusal: neither settles the first request.
      return r.fulfill({ status: 503, body: "<html>bad gateway</html>" });
    if (reqs.length === 3)
      return r.fulfill({ status: 409, json: { detail: "already running", asked: false } });
    return line(r, settle(fake, admit(fake, req), "card"));
  });
  const panel = await openEmpty(page);
  await panel.getByTestId("ask-step-create").click();
  const empty = panel.getByTestId("ask-step-empty");
  for (const n of [1, 2, 3]) {
    await expect(empty).toHaveAttribute("data-mode", "uncertain");
    await expect(empty).toContainText("HQ may or may not have been asked.");
    await expect(panel.getByText("HQ was not asked")).toHaveCount(0);
    await expect(panel.locator(`[data-sid="${SID}"]`)).toContainText("Checking");
    expect(reqs).toHaveLength(n);
    await empty.getByRole("button", { name: "Try again" }).click();
    await expect.poll(() => reqs.length).toBe(n + 1);
  }
  await expect(panel.getByTestId("ask-step-slot").getByTestId("ask-operation")).toBeVisible();
  expect(new Set(reqs.map((r) => r.turn_id)).size).toBe(1);
  expect(fake.conversations[0].turns).toHaveLength(3);
});

test("accepted, its answer lost, the read failing too: the server settles it, one turn", async ({
  page,
}) => {
  const fake = await emptyStep(page);
  const reqs: Req[] = [];
  let turn: Turn | undefined;
  await page.route(ASK_STREAM, (r) => {
    reqs.push(r.request().postDataJSON() as Req);
    turn = admit(fake, reqs[0]);
    down = true;
    return r.abort("connectionreset");
  });
  let down = false;
  await page.route(new RegExp(`/api/ask/conversations/${CID}$`), (r) =>
    down && r.request().method() === "GET" ? r.abort("connectionreset") : r.fallback(),
  );
  const panel = await openEmpty(page);
  await panel.getByTestId("ask-step-create").click();
  await expect(panel.getByTestId("ask-step-empty")).toHaveAttribute("data-mode", "uncertain");
  down = false; // the next read gets through
  await expect(panel.getByTestId("ask-step-writing")).toBeVisible();
  settle(fake, turn!, "card");
  await expect(panel.getByTestId("ask-step-slot").getByTestId("ask-operation")).toBeVisible();
  expect(reqs).toHaveLength(1);
  // Reload: the same, from the server's records alone.
  const again = await openEmpty(page);
  await expect(again.getByTestId("ask-step-slot").getByTestId("ask-operation")).toBeVisible();
  await expect(again.getByTestId("ask-step-create")).toHaveCount(0);
  expect(fake.conversations[0].turns).toHaveLength(3);
});

test("its answer lost, then read as settled without a card: the next press asks HQ anew", async ({
  page,
}) => {
  const fake = await emptyStep(page);
  const reqs: Req[] = [];
  let down = false;
  await page.route(ASK_STREAM, (r) => {
    const req = r.request().postDataJSON() as Req;
    reqs.push(req);
    const stored = fake.conversations[0].turns.find((t) => t.turn_id === req.turn_id);
    if (stored) return line(r, stored); // the server's `_repeat`: the old answer, HQ not asked
    const turn = admit(fake, req);
    if (reqs.length > 1) return line(r, settle(fake, turn, "card"));
    settle(fake, turn, "none");
    down = true;
    return r.abort("connectionreset");
  });
  await page.route(new RegExp(`/api/ask/conversations/${CID}$`), (r) =>
    down && r.request().method() === "GET" ? r.abort("connectionreset") : r.fallback(),
  );
  const panel = await openEmpty(page);
  await panel.getByTestId("ask-step-create").click();
  const empty = panel.getByTestId("ask-step-empty");
  await expect(empty).toHaveAttribute("data-mode", "uncertain");
  down = false; // the poll finds the turn: settled, no card, the same revision
  await expect(empty).toHaveAttribute("data-mode", "empty");
  await panel.getByTestId("ask-step-create").click();
  await expect(panel.getByTestId("ask-step-slot").getByTestId("ask-operation")).toBeVisible();
  expect(reqs).toHaveLength(2);
  expect(reqs[1].turn_id).not.toBe(reqs[0].turn_id);
});

test("a reload while HQ writes shows the same, with no second control", async ({ page }) => {
  const fake = await emptyStep(page);
  const t = admit(fake, {
    turn_id: crypto.randomUUID(),
    create_card: { list_id: LIST, revision: 2, sid: SID },
  });
  const panel = await openEmpty(page);
  await expect(panel.getByTestId("ask-step-writing")).toBeVisible();
  await expect(panel.getByTestId("ask-step-create")).toHaveCount(0);
  await expect(panel.getByTestId("ask-turn").last().getByTestId("ask-steps")).toHaveCount(1);
  settle(fake, t, "none");
  await expect(panel.getByTestId("ask-step-create")).toBeVisible();
});

test("Stop in the composer ends the request and the control is back", async ({ page }) => {
  const fake = await emptyStep(page);
  const held = await heldStream(page, fake);
  const stops: string[] = [];
  await page.route(/\/api\/ask\/conversations\/[^/]+\/turns\/[^/]+\/stop$/, async (r) => {
    stops.push(new URL(r.request().url()).pathname);
    const turn = settle(fake, held.turn(), "stopped");
    await r.fulfill({ json: { turn, running: false } });
    await held.release("stopped");
  });
  const panel = await openEmpty(page);
  await panel.getByTestId("ask-step-create").click();
  await expect(panel.getByTestId("ask-step-writing")).toBeVisible();
  const stop = panel.getByTestId("composer-stop");
  await expect(stop).toBeVisible();
  await stop.click();
  await expect(panel.getByTestId("ask-stopped-line")).toBeVisible();
  await expect(panel.getByTestId("ask-step-create")).toBeEnabled();
  expect(stops).toEqual([
    `/api/ask/conversations/${CID}/turns/${held.reqs[0].turn_id}/stop`,
  ]);
  expect(held.reqs).toHaveLength(1);
});

test("End steps while HQ writes: no control is drawn any more", async ({ page }) => {
  const fake = await emptyStep(page);
  const held = await heldStream(page, fake);
  await page.route(`**/api/ask/conversations/${CID}/steps/end`, (r) => {
    const l = fake.conversations[0].step_lists![0] as Record<string, unknown>;
    Object.assign(l, { status: "ended", current: null });
    return r.fulfill({ json: { steps: l } });
  });
  const panel = await openEmpty(page);
  await panel.getByTestId("ask-step-create").click();
  await expect(panel.getByTestId("ask-step-writing")).toBeVisible();
  await panel.getByTestId("ask-steps-end").click();
  await expect(panel.getByTestId("ask-steps")).toHaveAttribute("data-status", "ended");
  await expect(panel.getByTestId("ask-step-writing")).toHaveCount(0);
  await held.release("none");
  await expect(panel.getByTestId("ask-answer").last()).toBeVisible();
  await expect(panel.getByTestId("ask-step-create")).toHaveCount(0);
});

test("the focus is never taken from the message box", async ({ page }) => {
  const fake = await emptyStep(page);
  const held = await heldStream(page, fake);
  const panel = await openEmpty(page);
  await panel.getByTestId("ask-step-create").click();
  await expect(panel.getByTestId("ask-step-writing")).toBeVisible();
  const box = panel.locator("textarea").first();
  await box.focus();
  await held.release("card");
  await expect(panel.getByTestId("ask-step-slot").getByTestId("ask-operation")).toBeVisible();
  await expect(box).toBeFocused();
});

test("Discuss this step on the current step puts it in the box", async ({ page }) => {
  await emptyStep(page);
  const panel = await openEmpty(page);
  await panel.getByTestId("ask-step-discuss-current").click();
  await expect(panel.locator("textarea").first()).toHaveValue("Step 2: ");
});
