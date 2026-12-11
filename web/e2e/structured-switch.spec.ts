import { expect, test, type Page } from "@playwright/test";

import { animationsSettled } from "./nightjarShell";
import { ID, mockStructuredGuidance } from "./structuredGuidanceFixture";
import { TOUCH_FLOOR } from "./touchTarget";

// #2588: Properties → Session → Run on switches a running API session's account and its model +
// reasoning effort, where the server says its client supports each. The model list is the one
// the PICKED account is offered (asked again when the pick changes); the level follows the model.
// Never mid-turn: while anything runs the controls stay but are disabled, with the reason. A switch
// is confirmed first, and its answer replaces what the section shows. Desktop + mobile, both
// themes. Red on origin/main: there is no Run on section at all.

const NOW = Math.floor(Date.now() / 1000);
const KEY = `claude-api:${ID}`;
const ROW = {
  id: KEY,
  engine: "claude-api",
  uuid: ID,
  short_uuid: ID.slice(0, 8),
  cwd: "/home/u/demo",
  project: { kind: "project", id: "p1", name: "BattleLab", color: "#ffb000" },
  last_mtime: NOW - 120,
  first_user_message: "Fix paging",
  title: "Fix paging drops rows when a filter is active",
  sticky: false,
  archived: false,
  ai_summary: "Filtering ran per page, so later pages lost rows.",
  ai_recap: "Reproduced the gap.\nFiltered before paging.",
  reviewed_at: NOW - 60,
  review_excluded: false,
  intervention_required: false,
  has_draft: false,
};

const WORK = { id: "a-1", label: "Work", email: "marcus@work.example" };
const HOME = { id: "a-2", label: "Personal", email: "marcus@home.example" };
const model = (id: string, efforts: string[]) => ({ id, label: id, description: null, efforts, is_default: false });
const LIST_WORK = {
  status: "ok",
  reason: null,
  models: [model("claude-opus-5", ["low", "medium", "high", "max"]), model("claude-sonnet-5", ["low", "medium", "high"])],
};
const LIST_HOME = { status: "ok", reason: null, models: [model("claude-sonnet-5", ["low", "medium", "high"]), model("claude-haiku-4-5", [])] };

type View = Record<string, unknown>;

function view(over: { account?: Partial<View>; model?: Partial<View> } = {}, listFor = "a-1", revision = 0): View {
  return {
    revision,
    account: {
      supported: true,
      reason: null,
      current: WORK,
      options: [
        { ...WORK, usable: true, problem: null },
        { ...HOME, usable: true, problem: null },
      ],
      ...over.account,
    },
    model: {
      supported: true,
      reason: null,
      current: { model: "claude-opus-5", effort: "high" },
      list: listFor === "a-2" ? LIST_HOME : LIST_WORK,
      for_account: listFor,
      ...over.model,
    },
  };
}

type Opts = {
  busy?: boolean;
  view?: View;
  /** The POST's answer: a status other than 200 answers `{detail}`. */
  answer?: { status: number; json: Record<string, unknown> };
  /** The first POST's answer is lost (the connection drops after the server took it). */
  loseFirst?: boolean;
  /** Reading another account's list fails. */
  listFails?: boolean;
};

async function session(page: Page, theme: string, opts: Opts = {}) {
  const fixture = await mockStructuredGuidance(page, "claude-api", "interrupt", theme);
  if (!opts.busy) {
    fixture.state.state = "idle";
    fixture.state.active_turn = "";
    fixture.state.turns[0].state = "completed";
    fixture.state.turns = [fixture.state.turns[0]];
  }
  Object.assign(fixture.state, { model_requested: "claude-opus-5", effort_requested: "high" });
  await page.route("**/api/sessions?**", (r) =>
    r.fulfill({ json: { sessions: [ROW], next_offset: null, total: 1, facets: { projects: [], engines: [] } } }),
  );
  await page.route(new RegExp(`/api/sessions/claude-api(?::|%3A)${ID}$`), (r) => r.fulfill({ json: ROW }));
  const reads: string[] = [];
  const posts: Record<string, unknown>[] = [];
  let current = opts.view ?? view();
  // The Login row's own lookup answers what the session runs on NOW.
  await page.route(/\/api\/agent-accounts\/claude\/session-account\?/, (r) => {
    const acc = ((current.account as View).current as { id: string; label: string } | null) ?? WORK;
    return r.fulfill({ json: { account: acc.id, label: acc.label } });
  });
  await page.route(new RegExp(`/api/structured/sessions/claude-api(?::|%3A)${ID}/switch(\\?.*)?$`), (r) => {
    if (r.request().method() === "POST") {
      const body = r.request().postDataJSON();
      posts.push(body);
      if (opts.loseFirst && posts.length === 1) return r.abort("connectionreset");
      if (opts.answer && opts.answer.status !== 200) return r.fulfill({ status: opts.answer.status, json: opts.answer.json });
      const acc = body.account === HOME.id ? HOME : WORK;
      // What the server's next snapshot says once the switch landed.
      Object.assign(fixture.state, { model_requested: body.model, effort_requested: body.effort });
      current = view(
        { account: { current: acc }, model: { current: { model: body.model, effort: body.effort } } },
        acc.id,
        (current.revision as number) + 1,
      );
      return r.fulfill({ json: current });
    }
    const account = new URL(r.request().url()).searchParams.get("account");
    reads.push(account ?? "");
    if (account && opts.listFails) return r.fulfill({ status: 409, json: { detail: "account 'Personal' cannot be used" } });
    if (account) return r.fulfill({ json: view({}, account) });
    return r.fulfill({ json: current });
  });
  await page.goto(`/s/claude-api/${ID}`);
  await expect(page.getByTestId("structured-pane")).toBeVisible();
  return { fixture, reads, posts };
}

const head = (page: Page) => page.getByTestId("structured-pane").locator("[data-panel-head]");

async function openProperties(page: Page) {
  const chip = head(page).locator("[data-head-action='properties']");
  if (await chip.isVisible()) return chip.click();
  await page.getByRole("button", { name: /^(Actions for this session|More session actions)$/ }).first().click();
  await page.getByRole("menuitem", { name: "Show properties" }).click();
}

const options = (select: ReturnType<Page["getByTestId"]>) =>
  select.locator("option").evaluateAll((els) => els.map((e) => (e as HTMLOptionElement).value));

for (const theme of ["dark", "light"] as const) {
  test(`#2588: switch account and model from Properties → Session; the list follows the account (${theme})`, async ({ page }, info) => {
    const { reads, posts } = await session(page, theme);
    await openProperties(page);
    const rail = page.getByTestId("api-rail");
    const box = rail.getByTestId("session-switch");
    await expect(box).toBeVisible();
    const account = box.getByTestId("session-switch-account");
    const modelSel = box.getByTestId("session-switch-model");
    const effort = box.getByTestId("session-switch-effort");
    // What it runs on now, preselected; the account shows its email.
    await expect(account).toHaveValue("a-1");
    await expect(rail.getByTestId("api-rail-login")).toContainText("Work");
    await expect(account.locator("option:checked")).toHaveText("Work · marcus@work.example");
    await expect(modelSel).toHaveValue("claude-opus-5");
    await expect(effort).toHaveValue("high");
    expect(await options(modelSel)).toEqual(["default", "claude-opus-5", "claude-sonnet-5"]);
    // Nothing changed yet: nothing to switch.
    await expect(box.getByTestId("session-switch-start")).toBeDisabled();
    await animationsSettled(page);
    await box.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`switch-idle-${theme}.png`) });

    // Another account: its own list, read for it. Opus is not on it, so it is named as such and
    // Switch stays off until a model it offers is picked.
    await account.selectOption("a-2");
    await expect.poll(() => reads).toContain("a-2");
    await expect.poll(() => options(modelSel)).toEqual(["default", "claude-sonnet-5", "claude-haiku-4-5", "claude-opus-5"]);
    await expect(modelSel.locator("option:checked")).toContainText("not offered on this account");
    await expect(box.getByTestId("session-switch-start")).toBeDisabled();
    await modelSel.selectOption("claude-sonnet-5");
    // The level follows the model: back to the model's default, then this model's levels.
    await expect(effort).toHaveValue("default");
    expect(await options(effort)).toEqual(["default", "low", "medium", "high"]);
    await effort.selectOption("medium");
    // A model with no levels hides the level.
    await modelSel.selectOption("claude-haiku-4-5");
    await expect(box.getByTestId("session-switch-effort")).toHaveCount(0);
    await modelSel.selectOption("claude-sonnet-5");
    await box.getByTestId("session-switch-effort").selectOption("medium");

    await box.getByTestId("session-switch-start").click();
    const confirm = box.getByTestId("session-switch-confirm");
    await expect(confirm).toContainText("Personal · marcus@home.example · claude-sonnet-5 · medium");
    await expect(confirm).toContainText("with this session’s history");
    for (const target of [account, modelSel, box.getByTestId("session-switch-effort"), box.getByTestId("session-switch-apply"), confirm.getByRole("button", { name: "Cancel" })]) {
      expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await animationsSettled(page);
    await confirm.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`switch-confirm-${theme}.png`) });

    await box.getByTestId("session-switch-apply").click();
    await expect(box.getByTestId("session-switch-done")).toContainText("Switched to Personal · marcus@home.example · claude-sonnet-5");
    expect(posts).toHaveLength(1);
    // Decided on the revision it was shown: a switch made meanwhile refuses it.
    expect(posts[0]).toMatchObject({ account: "a-2", model: "claude-sonnet-5", effort: "medium", expected_revision: 0 });
    expect(typeof posts[0].operation_id).toBe("string");
    // The answer is now what runs: the controls start from it, and the Login row reads it again.
    await expect(rail.getByTestId("api-rail-login")).toContainText("Personal");
    // …and the pane reads the session again, so the facts above the switch agree with it.
    await expect(rail.getByTestId("api-rail-model")).toContainText("claude-sonnet-5");
    await expect(account).toHaveValue("a-2");
    await expect(modelSel).toHaveValue("claude-sonnet-5");
    await expect(box.getByTestId("session-switch-start")).toBeDisabled();
  });

  test(`#2588: never mid-turn — the controls stay, disabled, with the reason (${theme})`, async ({ page }, info) => {
    const { posts } = await session(page, theme, { busy: true });
    await openProperties(page);
    const box = page.getByTestId("api-rail").getByTestId("session-switch");
    await expect(box.getByTestId("session-switch-busy")).toContainText("a turn is running");
    await expect(box.getByTestId("session-switch-account")).toBeDisabled();
    await expect(box.getByTestId("session-switch-model")).toBeDisabled();
    await expect(box.getByTestId("session-switch-start")).toBeDisabled();
    await animationsSettled(page);
    await box.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`switch-busy-${theme}.png`) });
    expect(posts).toEqual([]);
  });
}

test("#2588: a client that offers neither switch shows what it runs on, and why", async ({ page }, info) => {
  await session(page, "dark", {
    view: view({
      account: { supported: false, reason: "this client holds one login", options: [], current: { id: "default", label: "default login", email: null } },
      model: { supported: false, reason: "its model is set in the agent’s own configuration", current: { model: null, effort: null }, list: null, for_account: null },
    }),
  });
  await openProperties(page);
  const box = page.getByTestId("api-rail").getByTestId("session-switch");
  await expect(box.getByTestId("session-switch-account-fixed")).toContainText("this client holds one login");
  await expect(box.getByTestId("session-switch-model-fixed")).toContainText("Agent default");
  await expect(box.getByTestId("session-switch-model-fixed")).toContainText("own configuration");
  await expect(box.getByTestId("session-switch-account")).toHaveCount(0);
  await expect(box.getByTestId("session-switch-start")).toBeDisabled();
  await animationsSettled(page);
  await box.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("switch-unsupported-dark.png") });
});

test("#2588: model only — opencode-style clients switch model and level, no account", async ({ page }) => {
  const { posts } = await session(page, "dark", {
    view: view({ account: { supported: false, reason: "this client has no accounts", options: [], current: null } }),
  });
  await openProperties(page);
  const box = page.getByTestId("api-rail").getByTestId("session-switch");
  await box.getByTestId("session-switch-model").selectOption("claude-sonnet-5");
  await box.getByTestId("session-switch-effort").selectOption("low");
  await box.getByTestId("session-switch-start").click();
  await box.getByTestId("session-switch-apply").click();
  await expect.poll(() => posts.length).toBe(1);
  // No account is sent when the client offers no account switch.
  expect(posts[0]).not.toHaveProperty("account");
  expect(posts[0]).toMatchObject({ model: "claude-sonnet-5", effort: "low" });
});

test("#2588: a refused switch says why, changes nothing and reads the session again", async ({ page }) => {
  const { reads } = await session(page, "dark", {
    answer: { status: 409, json: { detail: "this session started a turn; switch once it is idle" } },
  });
  await openProperties(page);
  const box = page.getByTestId("api-rail").getByTestId("session-switch");
  await box.getByTestId("session-switch-model").selectOption("claude-sonnet-5");
  await box.getByTestId("session-switch-start").click();
  await box.getByTestId("session-switch-apply").click();
  await expect(box.getByTestId("session-switch-refused")).toHaveText("this session started a turn; switch once it is idle");
  // A 409 means the session moved on: its view is read again (another tab may have switched it).
  await expect.poll(() => reads.filter((r) => r === "").length).toBeGreaterThan(1);
  await expect(box.getByTestId("session-switch-model")).toHaveValue("claude-sonnet-5");
  await expect(box.getByTestId("session-switch-done")).toHaveCount(0);
});

test("#2588: a switch whose answer was lost is retried with the same operation id", async ({ page }) => {
  const { posts } = await session(page, "dark", { loseFirst: true });
  await openProperties(page);
  const box = page.getByTestId("api-rail").getByTestId("session-switch");
  await box.getByTestId("session-switch-model").selectOption("claude-sonnet-5");
  await box.getByTestId("session-switch-start").click();
  await box.getByTestId("session-switch-apply").click();
  await expect(box.getByTestId("session-switch-refused")).toBeVisible();
  // The same pick again: the server sees a replay, never a second switch.
  await box.getByTestId("session-switch-start").click();
  await box.getByTestId("session-switch-apply").click();
  await expect(box.getByTestId("session-switch-done")).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[1].operation_id).toBe(posts[0].operation_id);
});

test("#2588: an account whose list cannot be read offers only the default model", async ({ page }) => {
  await session(page, "dark", { listFails: true });
  await openProperties(page);
  const box = page.getByTestId("api-rail").getByTestId("session-switch");
  await box.getByTestId("session-switch-account").selectOption("a-2");
  await expect(box.getByTestId("session-switch-models-unavailable")).toContainText("account 'Personal' cannot be used");
  await expect(box.getByTestId("session-switch-start")).toBeDisabled();
  await box.getByTestId("session-switch-model").selectOption("default");
  await expect(box.getByTestId("session-switch-start")).toBeEnabled();
});
