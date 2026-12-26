/** The step list of an old conversation (#2251), read only since #2876, in a real browser, desktop
 *  and mobile.
 *
 *  What a DOM emulator cannot prove: that the list is drawn once, under the newest turn that changed
 *  it, with a quiet line where it was, and offers nothing; that a card of it that still waits is on
 *  screen in its own turn, exactly once, with its buttons; that a card HQ replaced is gone; and that
 *  nothing scrolls sideways.
 */
import { expect, test, type Page } from "@playwright/test";

import { minTarget, noSidewaysScroll, open, PID, shell } from "./askOperationShell";
import { turnOf, type FakeAsk } from "./askStream";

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

/** The list as the server serves it now: ended or finished, its steps naming no card. */
function steps(turn: string, created: string, over: Record<string, unknown> = {}) {
  const step = (n: number, title: string, state: string, outcome = "") => ({
    sid: `s0000000${n}`,
    n,
    title,
    detail: "",
    needs: [],
    state,
    reason: "",
    outcome,
    cards: [],
    settled_at: null,
  });
  return {
    id: LIST,
    revision: 2,
    title: "Set up Rentals",
    status: "ended",
    current: null,
    drawn_at_turn: turn,
    created_turn: created,
    owed: false,
    steps: [
      step(1, "Einen Ordner wählen", "done", "Folder created."),
      step(2, "Projekt „Rentals“ anlegen", "ended"),
      step(3, "Playbook „Rentals“", "skipped"),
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

test("an old step list is a record; its waiting card is in its own turn", async ({ page }) => {
  await setup(page);
  await open(page);
  // Drawn once, under the newest turn; the first turn keeps one quiet line.
  const list = page.getByTestId("ask-steps");
  await expect(list).toHaveCount(1);
  const turns = page.getByTestId("ask-turn");
  await expect(turns.nth(1).getByTestId("ask-steps")).toHaveCount(1);
  await expect(turns.nth(0).getByTestId("ask-steps-moved")).toBeVisible();
  // Every row keeps how it went, and the list offers nothing.
  await expect(list.getByTestId("ask-steps-progress")).toContainText("Ended");
  const rows = list.getByTestId("ask-step");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("Folder created.");
  await expect(rows.nth(0)).toContainText("Done");
  await expect(rows.nth(1)).toContainText("Ended");
  await expect(rows.nth(2)).toContainText("Skipped");
  await expect(list.getByRole("button")).toHaveCount(0);
  // The waiting card: once, outside the list, with its buttons; the card it replaced is gone.
  await expect(page.getByTestId("ask-operation")).toHaveCount(1);
  await expect(list.getByTestId("ask-operation")).toHaveCount(0);
  const waiting = turns.nth(1).getByTestId("ask-operation");
  await expect(waiting.getByTestId("ask-card-changed")).toContainText("Rentals");
  await expect(waiting.getByTestId("ask-operation-confirm")).toBeVisible();
  await expect(waiting.getByTestId("ask-operation-dismiss")).toBeEnabled();
  await minTarget(waiting.getByTestId("ask-operation-dismiss"));
  await expect(page.getByText("Creates the project “Housing”")).toHaveCount(0);
  await noSidewaysScroll(page);
});

test("a finished list says so", async ({ page }) => {
  const fake = await setup(page);
  const lst = fake.conversations[0].step_lists![0] as Record<string, unknown>;
  lst.status = "finished";
  lst.steps = [(lst.steps as unknown[])[0]];
  await open(page);
  await expect(page.getByTestId("ask-steps-progress")).toContainText("Finished");
});

test("an old turn that asked for a step's card still says so", async ({ page }) => {
  const fake = await setup(page);
  const second = fake.conversations[0].turns[1];
  Object.assign(second, { via: "card", create_card: "s00000002", question: "[BattleLab note]" });
  await open(page);
  await expect(page.getByTestId("ask-continuation")).toContainText("You asked for step 2’s card");
  await expect(page.getByText("[BattleLab note]")).toHaveCount(0);
});
