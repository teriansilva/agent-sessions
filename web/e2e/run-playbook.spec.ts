/** "Run a playbook" (#2221 P3) in a real browser, desktop and phone: the wizard's fields save the
 *  stored plugin shape; an install that switched unattended runs off offers only "you approve
 *  each run"; a released one holds the Limits step until the run has an end; and the automation's
 *  page lists the items it ran for, with an interrupted one waiting for the operator. Every control
 *  holds 44 px, nothing clips, and the new text meets AA contrast in both themes. */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { ACTION_PROCEDURES_API } from "../src/lib/apiPaths";
import { AUTOMATION_NEW_PATH, automationPath } from "../src/lib/routes";
import { ACTION_GALLERY, mockActions } from "./actions";
import { PROJECT, automation, mockAutomations, targetsAndOverflow, toStep, type Fake } from "./automations";
import { animationsSettled } from "./nightjarShell";
import { mockRoster } from "./roster";
import { mockWebhooks, webhook } from "./webhooks";

type Json = Record<string, unknown>;

const SHOP = webhook({
  id: "0a1b2c3d4e5f6a7b",
  name: "shop repo",
  last_delivery_at: Math.floor(Date.now() / 1000) - 120,
  last_event: "pull request opened",
  last_shape: [
    { path: "repository.html_url", type: "text" },
    { path: "pull_request.number", type: "number" },
    { path: "pull_request.head.sha", type: "text" },
  ],
});

const TEAM = { "o1.fix": { id: "fixer", version: 2 }, "o1.review": { id: "reviewer", version: 1 } };

const procedures = (unattended: boolean): Json => ({
  project_id: PROJECT.id,
  playbook: { id: "review-demo", name: "Review demo", revision: "r1" },
  reason: null,
  unattended,
  procedures: [
    {
      flow_id: "review",
      title: "Review a pull request",
      description: "",
      ready: true,
      reason: null,
      variables: { work_branch: ["https://forge.example/org/app"] },
      team: TEAM,
      team_reason: null,
      lines: ["Review: reviewer v1 reads the change", "Fix: fixer v2 applies the findings"],
    },
    {
      flow_id: "notes",
      title: "Write release notes",
      description: "",
      ready: true,
      reason: null,
      variables: {},
      team: null,
      team_reason: "no specialist in your pool fits the step “write”",
      lines: [],
    },
  ],
});

async function setup(page: Page, opts: { unattended?: boolean; automations?: Json[] } = {}): Promise<Fake> {
  const fake = await mockAutomations(page, {
    engines: [{ id: "claude-api", ok: true, reason: "" }],
    automations: opts.automations ?? [],
  });
  await mockWebhooks(page, [SHOP]);
  await mockRoster(page);
  await mockActions(page, ACTION_GALLERY);
  await page.route(`**${ACTION_PROCEDURES_API}**`, (r) =>
    r.fulfill({ json: procedures(opts.unattended ?? false) }),
  );
  return fake;
}

const created = (fake: Fake): Json => fake.requests.find((r) => r.method === "POST" && r.path === "")!.body as Json;

async function save(page: Page, name: string) {
  await toStep(page, "Review and enable");
  await page.getByTestId("automation-name").fill(name);
  await page.getByTestId("editor-save").click();
  await expect(page.getByTestId("editor-notice")).toContainText("Saved");
}

/** WCAG contrast of a text element against the first opaque background behind it. */
async function contrast(el: Locator): Promise<number> {
  return el.evaluate((node) => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    const rgba = (css: string) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    };
    let bgNode: Element | null = node;
    let bg = [0, 0, 0, 0];
    while (bgNode) {
      bg = rgba(getComputedStyle(bgNode).backgroundColor);
      if (bg[3] === 255) break;
      bgNode = bgNode.parentElement;
    }
    const fg = rgba(getComputedStyle(node).color);
    const lum = ([r, g, b]: number[]) =>
      [r, g, b]
        .map((v) => v / 255)
        .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
        .reduce((acc, c, i) => acc + c * [0.2126, 0.7152, 0.0722][i], 0);
    const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  });
}

async function pickProcedure(page: Page) {
  await toStep(page, "What does it do?");
  await page.getByTestId("action-kind-run_playbook").click();
  await page.getByTestId("play-project").selectOption(PROJECT.id);
  const flow = page.getByTestId("play-flow");
  await expect(flow.locator("option", { hasText: "Review a pull request" })).toBeEnabled();
  await flow.selectOption("review");
}

test("by hand: a project, a procedure and its team; every run waits for approval", async ({ page }) => {
  const fake = await setup(page);
  await page.goto(AUTOMATION_NEW_PATH);
  await pickProcedure(page);
  // A procedure no team fits is listed, says why, and can't be chosen.
  await expect(page.getByTestId("play-flow").locator("option", { hasText: "Write release notes" })).toBeDisabled();
  await expect(page.getByTestId("play-flow-unusable")).toContainText("no specialist in your pool fits");
  await expect(page.getByTestId("play-team-row")).toHaveText(["o1.fix: fixer v2", "o1.review: reviewer v1"]);
  // The plan the consent will show, behind a fold that is a full target.
  await page.getByTestId("play-plan").locator("summary").click();
  await expect(page.getByTestId("play-plan")).toContainText("Fix: fixer v2 applies the findings");
  // Switched off here: no way to choose unattended, and the page says so.
  await expect(page.getByTestId("play-start")).toHaveCount(0);
  await expect(page.getByTestId("play-start-what")).toContainText("No agent starts until you approve");
  await expect(page.getByTestId("play-unattended-held")).toBeVisible();
  // Without a webhook there is no item to be about.
  await expect(page.getByTestId("play-item")).toHaveCount(0);
  await animationsSettled(page);
  await targetsAndOverflow(page, "main");
  await save(page, "Weekly review");
  expect(created(fake).action).toEqual({
    kind: "plugin",
    plugin: "run_playbook",
    version: 1,
    inputs: { project_id: PROJECT.id, flow_id: "review", team: TEAM, start: "approval" },
  });
  await expect(page.getByTestId("editor-scope-lines")).toContainText("Each run starts ONE mission");
  await expect(page.getByTestId("editor-scope-lines")).toContainText("agents ask before using a tool");
});

test("from a webhook: one pull request per run, named by three typed fields of the delivery", async ({ page }) => {
  const fake = await setup(page);
  await page.goto(AUTOMATION_NEW_PATH);
  await page.getByTestId("trigger-kind").getByRole("button", { name: /When a webhook delivers/ }).click();
  await page.getByTestId("trigger-webhook").selectOption(SHOP.id);
  await pickProcedure(page);
  await page.getByTestId("play-item").getByRole("button", { name: "One pull request" }).click();
  await expect(page.getByTestId("play-number-path")).toHaveValue("pull_request.number");
  await expect(page.getByTestId("play-revision-path")).toHaveValue("pull_request.head.sha");
  // An address that is not a repository holds the step.
  await page.getByTestId("play-repos").fill("org/app");
  await expect(page.getByText("is not a repository address").first()).toBeVisible();
  await page.getByTestId("play-repos").fill("https://forge.example/org/app");
  await page.getByTestId("play-per-item").fill("2");
  await page.getByTestId("play-variable").selectOption("work_branch");
  await animationsSettled(page);
  await targetsAndOverflow(page, "main");
  await save(page, "Review every PR");
  expect(created(fake).action).toEqual({
    kind: "plugin",
    plugin: "run_playbook",
    version: 1,
    inputs: {
      project_id: PROJECT.id,
      flow_id: "review",
      team: TEAM,
      start: "approval",
      item: "pull_request",
      per_item: 2,
      variable: "work_branch",
    },
    from_delivery: {
      repo: { path: "repository.html_url", type: "choice", choices: ["https://forge.example/org/app"] },
      number: { path: "pull_request.number", type: "number" },
      revision: { path: "pull_request.head.sha", type: "text" },
    },
  });
});

test("wake-only events and a mission that closes itself: both chosen, both saved", async ({ page }) => {
  const fake = await setup(page);
  await page.goto(AUTOMATION_NEW_PATH);
  await page.getByTestId("trigger-kind").getByRole("button", { name: /When a webhook delivers/ }).click();
  await page.getByTestId("trigger-webhook").selectOption(SHOP.id);
  await pickProcedure(page);
  // You close it, unless you say otherwise; the other choice warns what it means.
  await expect(page.getByTestId("play-close-what")).toContainText("waits in review until you close it");
  await page.getByTestId("play-close").getByRole("button", { name: "It closes itself" }).click();
  await expect(page.getByTestId("play-close-what")).toContainText("A finished mission closes without asking you");
  await expect(page.getByTestId("play-close-what")).toContainText("such as a merge");
  await page.getByTestId("play-item").getByRole("button", { name: "One pull request" }).click();
  await page.getByTestId("play-repos").fill("https://forge.example/org/app");
  const wake = page.getByTestId("play-wake");
  await wake.locator("summary").click();
  await wake.getByTestId("play-wake-add").click();
  // A row without a field holds the step.
  await expect(page.getByText("Wake-only condition 1: pick a field of the delivery").first()).toBeVisible();
  await wake.getByTestId("cond-path").fill("review.state");
  await expect(page.getByText("Wake-only condition 1")).toHaveCount(0);
  await expect(wake.locator("summary")).toHaveText("Events that only wake a run (1)");
  await animationsSettled(page);
  await targetsAndOverflow(page, "main");
  for (const el of [
    page.getByTestId("play-close-what").locator("strong"),
    page.getByTestId("play-close-what").locator("span"),
    wake.locator("summary"),
  ])
    expect(await contrast(el), `${await el.textContent()}`).toBeGreaterThanOrEqual(4.5);
  await save(page, "Review every PR");
  const action = created(fake).action as { inputs: Json };
  expect(action.inputs.close).toBe("routine");
  expect(action.inputs.wake_when).toEqual([{ path: "review.state", op: "exists" }]);
});

test("released: unattended warns, and the Limits step holds until the run has an end", async ({ page }) => {
  const fake = await setup(page, { unattended: true });
  await page.goto(AUTOMATION_NEW_PATH);
  await pickProcedure(page);
  await expect(page.getByTestId("play-unattended-held")).toHaveCount(0);
  await page.getByTestId("play-start").getByRole("button", { name: "Unattended" }).click();
  const what = page.getByTestId("play-start-what");
  await expect(what).toContainText("Agents start without asking you");
  await expect(what).toContainText("Nothing here merges");
  // Its agents ask until the operator says otherwise, and the choice says what it gives up (#3022).
  const skip = page.getByTestId("mission-bypass");
  await expect(skip).not.toBeChecked();
  await skip.check();
  await expect(page.getByText("Nothing stops the mission’s agents before they delete")).toBeVisible();
  await skip.uncheck();
  await animationsSettled(page);
  await targetsAndOverflow(page, "main");
  await toStep(page, "Limits");
  // The expiry is in view (not folded away) and Next is held until it is set.
  const expires = page.getByTestId("limit-expires");
  await expect(expires).toBeVisible();
  await expect(page.getByText("An unattended run needs an expiry at most 30 days ahead").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
  const soon = new Date(Date.now() + 7 * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  await expires.fill(
    `${soon.getFullYear()}-${pad(soon.getMonth() + 1)}-${pad(soon.getDate())}T${pad(soon.getHours())}:${pad(soon.getMinutes())}`,
  );
  await expect(page.getByText("An unattended run needs an expiry at most 30 days ahead")).toHaveCount(0);
  await save(page, "Unattended review");
  const body = created(fake);
  expect((body.action as { inputs: Json }).inputs.start).toBe("unattended");
  expect((body.policy as Json).expires_at).not.toBeNull();
});

// ---- the items it ran for ------------------------------------------------------------------------

const MISSION = "msn_0123456789abcdef0123456789abcdef";
const item = (over: Json): Json => ({
  item: "https://forge.example/org/app#pull_request:7",
  label: "pull request 7 of org/app",
  state: "open",
  sorties: 1,
  run_id: "r1",
  mission_id: MISSION,
  outcome: "started",
  opened_at: 1,
  closed_at: null,
  updated_at: 1,
  ...over,
});

const SORTIE = () =>
  automation({
    id: "a1",
    name: "Review every PR",
    trigger: { kind: "webhook", webhook_id: SHOP.id },
    action: {
      kind: "plugin",
      plugin: "run_playbook",
      version: 1,
      inputs: { project_id: PROJECT.id, flow_id: "review", team: TEAM, start: "approval", item: "pull_request", per_item: 4 },
    },
    ledger: [
      item({}),
      item({
        item: "https://forge.example/org/app#pull_request:8",
        label: "pull request 8 of org/app",
        state: "unknown",
        outcome: "interrupted",
        mission_id: null,
        run_id: "r2",
      }),
      item({
        item: "https://forge.example/org/app#pull_request:5",
        label: "pull request 5 of org/app",
        state: "closed",
        outcome: "ok",
        sorties: 3,
        mission_id: null,
        run_id: "r0",
      }),
    ],
  });

for (const theme of ["dark", "light"] as const) {
  test(`the items it ran for; an interrupted one waits until you allow it again — ${theme}`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
    const fake = await setup(page, { automations: [SORTIE()] });
    const cleared: Json[] = [];
    await page.route("**/api/automations/a1/ledger/clear", async (r) => {
      const body = r.request().postDataJSON() as Json;
      cleared.push(body);
      const a = fake.state.automations[0];
      a.ledger = (a.ledger as Json[]).map((i) =>
        i.item === body.item ? { ...i, state: "closed", outcome: "cleared" } : i,
      );
      await r.fulfill({ json: { item: (a.ledger as Json[]).find((i) => i.item === body.item) } });
    });
    await page.goto(automationPath("a1"));
    const ledger = page.getByTestId("ledger");
    await expect(ledger.getByTestId("ledger-item")).toHaveCount(2);
    await expect(ledger.getByTestId("ledger-item").nth(0)).toContainText("Pull request 7 of org/app · a run is going · 1 run");
    await expect(ledger.getByTestId("ledger-item").nth(1)).toContainText("Pull request 5 of org/app · done · 3 runs");
    await expect(ledger.getByRole("link", { name: "Open mission" })).toHaveAttribute("href", `/mission?m=${MISSION}`);
    const unknown = ledger.getByTestId("ledger-unknown");
    await expect(unknown).toContainText("Pull request 8 of org/app: its last run was interrupted");
    await expect(unknown).toContainText("Nothing was started again");
    await animationsSettled(page);
    await targetsAndOverflow(page, "[data-testid=ledger]");
    for (const el of [
      ledger.getByTestId("ledger-item").nth(0).locator("span"),
      unknown.locator("strong"),
      unknown.locator("span").first(),
      ledger.getByTestId("ledger-clear"),
    ])
      expect(await contrast(el), `${await el.textContent()}`).toBeGreaterThanOrEqual(4.5);
    await ledger.getByTestId("ledger-clear").click();
    await expect(ledger.getByTestId("ledger-unknown")).toHaveCount(0);
    await expect(ledger.getByTestId("ledger-item")).toHaveCount(3);
    await expect(ledger.getByTestId("ledger-item").nth(1)).toContainText("cleared by you");
    expect(cleared).toEqual([{ item: "https://forge.example/org/app#pull_request:8" }]);
  });

  test(`the wizard's playbook fields meet AA contrast — ${theme}`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), theme);
    await setup(page, { unattended: true });
    await page.goto(AUTOMATION_NEW_PATH);
    await pickProcedure(page);
    await page.getByTestId("play-start").getByRole("button", { name: "Unattended" }).click();
    await animationsSettled(page);
    for (const el of [
      page.getByTestId("play-team-row").first(),
      page.getByTestId("play-start-what").locator("strong"),
      page.getByTestId("play-start-what").locator("span"),
      page.getByTestId("run-playbook-what"),
      page.getByTestId("play-flow-unusable"),
    ])
      expect(await contrast(el), `${await el.textContent()}`).toBeGreaterThanOrEqual(4.5);
  });
}
