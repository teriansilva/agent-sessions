/** What starts a playbook, on its canvas (#3033): added, changed and removed beside the steps, and
 *  one review before anything is saved. */
import { expect, test, type Page } from "@playwright/test";
import { ACTION_PROCEDURES_API } from "../src/lib/apiPaths";
import { playbookEditPath } from "../src/lib/routes";
import type { ChangeItem, FlowStarts, SaveRequest } from "../src/types/flowChanges";
import { automation, mockAutomations } from "./automations";
import { addPart, selectStep, setup } from "./playbookEditor";
import { TOUCH_FLOOR } from "./touchTarget";
import { mockWebhooks } from "./webhooks";

type Json = Record<string, unknown>;
const ON = {
  id: "a1",
  name: "Every night",
  flow_id: "main",
  project_id: "p1",
  revision: 1,
  enabled: true,
  state: "enabled" as const,
  reapproval_reason: "",
  trigger: { kind: "schedule" as const, cadence: { kind: "daily" as const, time: "03:00" }, tz: "UTC" },
};
const TEAM = { "o1.build": { id: "fixer", version: 2 } };

async function open(page: Page, { starts = [ON] as FlowStarts["starts"], held = false, ask = false } = {}) {
  await mockAutomations(page, {
    automations: [
      automation({
        name: ON.name,
        trigger: ON.trigger,
        action: { kind: "plugin", plugin: "run_playbook", version: 1, inputs: { project_id: "p1", flow_id: "main", start: "approval" } },
      }) as Json,
    ],
  });
  await mockWebhooks(page, []);
  const { calls } = await setup(page, { format: 5, flow: { format: 5, title: "Main flow", steps: [
    { id: "build", title: "Build", actor: { kind: "operator" }, checklist: [{ key: "built", title: "Built", probe: "supervisor_judged" }] },
  ] } });
  await page.route(`**${ACTION_PROCEDURES_API}**`, (r) =>
    r.fulfill({
      json: {
        project_id: "p1",
        playbook: { id: "team-flow", name: "Team flow", revision: "r1" },
        reason: null,
        unattended: false,
        procedures: [
          { flow_id: "main", title: "Main flow", description: "", ready: true, reason: null, variables: {}, team: TEAM, team_reason: null, lines: [] },
        ],
      },
    }),
  );
  const server = { starts, reviews: 0, saves: [] as SaveRequest[], drop: false };
  const project = { id: "p1", name: "Shop", ready: true, reason: null };
  await page.route("**/api/flows/starts/**", (r) =>
    r.fulfill({ json: { starts: server.starts, projects: [project], unreadable: 0 } }),
  );
  const items = (d: Pick<SaveRequest, "playbook" | "automations">, state: "open" | "saved"): ChangeItem[] => [
    ...d.automations.map((a) => {
      const ref = a.op === "create" ? a.key : a.id;
      const name = a.op === "remove" ? ON.name : (a.config as unknown as { name: string }).name;
      return {
        kind: "automation" as const, op: a.op, ref, name, state, why: "", forced_off: false,
        id: a.op === "create" ? (state === "saved" ? "a9" : null) : a.id,
        enabled: a.op === "change",
        widened: ask && a.op === "change" ? ["runs more often"] : [],
        ask: ask && a.op === "change",
        lines: ["Every day at 03:00 (UTC)"],
      };
    }),
    ...(d.playbook
      ? [{
          kind: "playbook" as const, op: "change" as const, ref: "team-flow", id: "team-flow", name: "Team flow", state, why: "",
          enabled: false, widened: [], ask: false, forced_off: false,
          flows: [{ id: "main", title: "Main flow", op: "change" as const, added: [], changed: ["Build it"], removed: [] }],
        }]
      : []),
  ];
  const rest = (d: Pick<SaveRequest, "playbook">) => ({
    held: held && d.playbook ? [{ id: "a1", name: ON.name, project_id: "p1" }] : [],
    projects: [{ ...project, ready: !(held && d.playbook) }],
  });
  await page.route("**/api/flows/changes/review", (r) => {
    server.reviews += 1;
    const d = r.request().postDataJSON() as SaveRequest;
    return r.fulfill({ json: { digest: `d${server.reviews}`, items: items(d, "open"), ...rest(d) } });
  });
  await page.route("**/api/flows/changes", (r) => {
    const d = r.request().postDataJSON() as SaveRequest;
    server.saves.push(d);
    if (server.drop) {
      server.drop = false;
      return r.abort();
    }
    for (const a of d.automations) {
      if (a.op === "remove") server.starts = server.starts.filter((s) => s.id !== a.id);
      if (a.op === "create")
        server.starts = [...server.starts, { ...ON, id: "a9", name: (a.config as unknown as { name: string }).name, enabled: false, state: "off" }];
    }
    return r.fulfill({ json: { saved: true, items: items(d, "saved"), ...rest(d) } });
  });
  await page.goto(playbookEditPath("team-flow"));
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  return { server, calls };
}
const starts = (page: Page) => page.locator(".react-flow__node-start");
const panel = (page: Page) => page.getByTestId("start-panel");
/** With the keyboard. A node that is not measured yet is hidden and takes no focus. */
async function openStart(page: Page) {
  const start = starts(page).first();
  await expect(start).toBeVisible();
  await start.press("Enter");
}
/** The dialog's; on a phone the panel has one of its own. */
const backToCanvas = (page: Page) =>
  page.locator("dialog,[role=dialog]").getByRole("button", { name: "Back to the canvas", exact: true }).click();
const save = (page: Page) => page.getByRole("button", { name: "Save playbook", exact: true }).click();

test("a start is added, reviewed and saved switched off", async ({ page }) => {
  const { server, calls } = await open(page);
  await expect(starts(page)).toHaveCount(1);
  await addPart(page, "On a schedule");
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByLabel("Name", { exact: true })).toHaveValue("Main flow");
  await expect(panel(page).getByTestId("play-team-row")).toHaveText(["o1.build: fixer v2"]);
  await panel(page).getByLabel("Name", { exact: true }).fill("Morning run");
  expect(server.saves).toHaveLength(0);

  await save(page);
  const review = page.getByTestId("changes-review");
  await expect(review.getByTestId("change-item")).toHaveCount(1);
  await expect(review).toContainText("Start: Morning run");
  await expect(review).toContainText("Off until you turn it on");
  await page.getByRole("button", { name: "Save 1 change", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "The new start is off until you turn it on." })).toBeVisible();
  await expect(review).toHaveCount(0);
  expect(server.saves).toHaveLength(1);
  expect(server.saves[0]).toMatchObject({ playbook: null, digest: "d1", answers: {} });
  expect(server.saves[0].automations).toMatchObject([{ op: "create", config: { name: "Morning run" } }]);
  // Nothing went the playbook's own way.
  expect(calls).toHaveLength(0);
});

test("removing a start is undone like any other change, and saved only after the review", async ({ page, isMobile }) => {
  const { server } = await open(page);
  if (isMobile) {
    await page.getByRole("button", { name: "List", exact: true }).click();
    await page.getByTestId("start-list").getByRole("button", { name: "Remove", exact: true }).click();
    await expect(page.getByTestId("start-list")).toHaveCount(0);
  } else {
    await expect(starts(page).first()).toBeVisible();
    await starts(page).first().press("Delete");
    await expect(starts(page)).toHaveCount(0);
  }
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  if (isMobile) await expect(page.getByTestId("start-list")).toBeVisible();
  else await expect(starts(page)).toHaveCount(1);
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await save(page);
  await expect(page.getByTestId("changes-review")).toContainText("It is deleted.");
  expect(server.saves).toHaveLength(0);
  await page.getByRole("button", { name: "Save 1 change", exact: true }).click();
  await expect(page.getByTestId("changes-review")).toHaveCount(0);
  expect(server.saves[0].automations).toEqual([{ op: "remove", id: "a1", revision: 1 }]);
});

test("a running start that would be allowed more waits for the answer", async ({ page }) => {
  const { server } = await open(page, { ask: true });
  await openStart(page);
  await panel(page).getByLabel("Name", { exact: true }).fill("Every hour");
  await save(page);
  const confirm = page.getByRole("button", { name: "Save 1 change", exact: true });
  await expect(page.getByTestId("changes-review")).toContainText("runs more often");
  await expect(confirm).toBeDisabled();
  await page.getByLabel("Save it switched off", { exact: true }).check();
  await confirm.click();
  await expect(page.getByTestId("changes-review")).toHaveCount(0);
  expect(server.saves[0].answers).toEqual({ a1: "off" });
});

test("changed steps name the starts that wait, and lead to the project", async ({ page }) => {
  await open(page, { held: true });
  await selectStep(page, "Build");
  await page.getByLabel("Step title", { exact: true }).fill("Build it");
  await save(page);
  await expect(page.getByTestId("changes-held")).toContainText("Shop still has the old steps.");
  await expect(page.getByTestId("changes-held")).toContainText("“Every night”");
  await page.getByRole("button", { name: "Save 1 change", exact: true }).click();
  await expect(page.getByTestId("changes-update").getByRole("link", { name: "Open Shop", exact: true })).toBeVisible();
});

test("a save without an answer is finished with the very same request", async ({ page }) => {
  const { server } = await open(page);
  await addPart(page, "On a schedule");
  await expect(panel(page).getByTestId("play-team-row")).toHaveCount(1);
  server.drop = true;
  await save(page);
  await page.getByRole("button", { name: "Save 1 change", exact: true }).click();
  const lost = page.getByTestId("changes-unanswered");
  await expect(lost).toBeVisible();
  // Going back does not forget it: what is changed meanwhile stays, and the save is finished first.
  await backToCanvas(page);
  await expect(page.getByText("The last save got no answer yet.")).toBeVisible();
  await panel(page).getByLabel("Name", { exact: true }).fill("Renamed since");
  await save(page);
  await expect(lost).toBeVisible();
  await page.getByRole("button", { name: "Finish the save", exact: true }).click();
  await expect(lost).toHaveCount(0);
  expect(server.saves).toHaveLength(2);
  expect(server.saves[1]).toEqual(server.saves[0]);
  // One start was made; the new name is a change of it.
  await expect(panel(page).getByLabel("Name", { exact: true })).toHaveValue("Renamed since");
  await save(page);
  await page.getByRole("button", { name: "Save 1 change", exact: true }).click();
  await expect(page.getByTestId("changes-review")).toHaveCount(0);
  expect(server.saves[2].automations).toMatchObject([{ op: "change", id: "a9", config: { name: "Renamed since" } }]);
});

test("a change of HQ's waits for a save without an answer, and keeps what was edited since (#3047)", async ({ page }) => {
  const { server } = await open(page);
  const card = "c".repeat(32);
  const flow = (title: string) => ({
    format: 5,
    title: "Main flow",
    steps: [{ id: "build", title, actor: { kind: "operator" }, checklist: [{ key: "built", title: "Built", probe: "supervisor_judged" }] }],
  });
  await page.route(`**/api/ask/proposals/${card}/content?canvas=true`, (r) =>
    r.fulfill({
      json: {
        kind: "canvas", id: "team-flow", new: false, revision: "a".repeat(64), files: {}, readme: "Original README",
        documents: {
          "playbook.toml": { format: 5, identity: { id: "team-flow", name: "Team flow", publisher: "Team", version: "1.0.0", domain: "development" }, flows: { default: "main" } },
          "flows/main.toml": flow("Build by HQ"),
        },
      },
    }),
  );
  await addPart(page, "On a schedule");
  await expect(panel(page).getByTestId("play-team-row")).toHaveCount(1);
  server.drop = true;
  await save(page);
  await page.getByRole("button", { name: "Save 1 change", exact: true }).click();
  await backToCanvas(page);
  await panel(page).getByLabel("Name", { exact: true }).fill("Renamed since");
  const show = () =>
    page.evaluate((to) => {
      window.history.pushState(null, "", to);
      window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    }, `${playbookEditPath("team-flow")}?from=${card}`);
  const lost = page.getByTestId("changes-unanswered");
  await show();
  await expect(lost).toContainText("HQ’s change comes onto the canvas after that.");
  // Going back leaves the card where it is.
  await backToCanvas(page);
  await expect(page.getByTestId("hq-bar")).toHaveCount(0);
  await expect(panel(page).getByLabel("Name", { exact: true })).toHaveValue("Renamed since");
  await show();
  await page.getByRole("button", { name: "Finish the save", exact: true }).click();
  // The very same request; the later name is an unsaved change, so HQ's version is a choice.
  await page.getByRole("button", { name: "Use HQ’s version", exact: true }).click();
  expect(server.saves).toHaveLength(2);
  expect(server.saves[1]).toEqual(server.saves[0]);
  await expect(page.getByTestId("hq-bar")).toContainText("Changed: Build by HQ");
  await expect(starts(page).filter({ hasText: "Renamed since" })).toHaveCount(1);
});

test("a new start removed before its save is finished stays removed", async ({ page }) => {
  const { server } = await open(page, { starts: [] });
  await addPart(page, "On a schedule");
  await expect(panel(page).getByTestId("play-team-row")).toHaveCount(1);
  server.drop = true;
  await save(page);
  await page.getByRole("button", { name: "Save 1 change", exact: true }).click();
  await backToCanvas(page);
  // Undo does not go back before what was sent; removing does the same and is kept.
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
  await panel(page).getByRole("button", { name: "Remove this start", exact: true }).click();
  // Nothing is edited any more, but the save is not settled: leaving asks.
  await page.getByRole("link", { name: "All playbooks" }).click();
  const leave = page.getByRole("dialog", { name: "Leave this playbook?" });
  await leave.getByRole("button", { name: "Cancel", exact: true }).click();
  await save(page);
  await page.getByRole("button", { name: "Finish the save", exact: true }).click();
  await expect(page.getByTestId("changes-unanswered")).toHaveCount(0);
  await expect(starts(page)).toHaveCount(0);
  // Finishing deletes nothing: the removal is reviewed like any other change.
  expect(server.saves).toHaveLength(2);
  await save(page);
  await expect(page.getByTestId("changes-review")).toContainText("It is deleted.");
  await page.getByRole("button", { name: "Save 1 change", exact: true }).click();
  await expect(page.getByTestId("changes-review")).toHaveCount(0);
  expect(server.saves[2].automations).toEqual([{ op: "remove", id: "a9", revision: 1 }]);
});

test("a change set back before its save is finished is a change again", async ({ page }) => {
  const { server } = await open(page);
  await openStart(page);
  const name = panel(page).getByLabel("Name", { exact: true });
  await name.fill("Every hour");
  server.drop = true;
  await save(page);
  await page.getByRole("button", { name: "Save 1 change", exact: true }).click();
  await backToCanvas(page);
  await name.fill(ON.name);
  await save(page);
  await page.getByRole("button", { name: "Finish the save", exact: true }).click();
  await expect(page.getByTestId("changes-unanswered")).toHaveCount(0);
  await expect(name).toHaveValue(ON.name);
  await save(page);
  await page.getByRole("button", { name: "Save 1 change", exact: true }).click();
  await expect(page.getByTestId("changes-review")).toHaveCount(0);
  expect(server.saves[2].automations).toMatchObject([{ op: "change", id: "a1", config: { name: ON.name } }]);
});

test("the draft waits while something is settled on another page", async ({ page }) => {
  await open(page);
  await selectStep(page, "Build");
  await page.getByLabel("Step title", { exact: true }).fill("Build it");
  await page.getByRole("button", { name: "Back to flowchart" }).click();
  await openStart(page);
  await panel(page).getByRole("button", { name: "See its runs", exact: true }).click();
  await expect(page.getByTestId("playbook-editor")).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole("status").filter({ hasText: "Your unsaved changes are back." })).toBeVisible();
  await expect(page.locator('.react-flow__node[data-id="build"]')).toContainText("Build it");
  await expect(panel(page)).toBeVisible();
});

test("the panel and the review fit, with controls a finger can hit", async ({ page }) => {
  await open(page);
  await addPart(page, "On a schedule");
  await expect(panel(page).getByTestId("play-team-row")).toHaveCount(1);
  const clipped = () =>
    page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(await clipped()).toBeLessThanOrEqual(0);
  const inside = await panel(page).evaluate((el) => {
    const right = el.getBoundingClientRect().right;
    return [...el.querySelectorAll("input,select,button")]
      .filter((c) => c.getClientRects().length && c.getBoundingClientRect().right > right + 1)
      .map((c) => c.outerHTML.slice(0, 80));
  });
  expect(inside).toEqual([]);
  await save(page);
  for (const name of ["Save 1 change", "Back to the canvas"]) {
    const box = (await page.locator("dialog,[role=dialog]").getByRole("button", { name, exact: true }).boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
  expect(await clipped()).toBeLessThanOrEqual(0);
});

test("HQ's starts come onto the canvas as one change, and a new one is saved off (#3047)", async ({ page, isMobile }) => {
  const { server } = await open(page);
  const card = "c".repeat(32);
  const MORNING = { kind: "schedule", cadence: { kind: "weekly", days: ["mon", "tue"], time: "07:00" }, tz: "UTC" };
  await page.route(`**/api/ask/proposals/${card}/content?canvas=true`, async (r) => {
    const pb = (await page.evaluate(() => fetch("/api/playbooks/team-flow").then((x) => x.json()))) as Json;
    await r.fulfill({
      json: {
        kind: "canvas", id: "team-flow", new: false, revision: pb.revision, canvas: null, outside: false,
        files: pb.files, documents: pb.documents, readme: pb.readme,
        starts: [
          { op: "add", ref: "k1", flow: "main", name: "Weekday mornings", trigger: MORNING },
          { op: "add", ref: "k2", flow: "main", name: "New issue", trigger: { kind: "webhook", webhook_id: "" } },
          { op: "change", ref: "a1", flow: "main", name: ON.name, revision: 1, new_name: "Nightly" },
        ],
      },
    });
  });
  await page.goto(`${playbookEditPath("team-flow")}?from=${card}`);
  const bar = page.getByTestId("hq-bar");
  await expect(bar).toContainText("New: start “Weekday mornings”, start “New issue”");
  await expect(bar).toContainText("Changed: start “Nightly”");
  if (isMobile) await page.getByRole("button", { name: "List", exact: true }).click();
  const shown = isMobile ? page.getByTestId("start-list") : page.locator(".react-flow__nodes");
  await expect(shown.getByText("New, by HQ")).toHaveCount(2);
  await expect(shown.getByText("Not finished")).toHaveCount(1);
  await page.getByRole("button", { name: "Undo all", exact: true }).click();
  await expect(shown).not.toContainText("Weekday mornings");
  await page.getByRole("button", { name: "Redo", exact: true }).click();

  await save(page);
  await page.getByRole("button", { name: "Save 2 changes", exact: true }).click();
  await expect.poll(() => server.saves.length).toBe(1);
  // The open one is not sent. The new one has its team without its panel ever being opened.
  expect(server.saves[0].automations).toMatchObject([
    { op: "create", key: "k1", config: { name: "Weekday mornings", trigger: MORNING, action: { inputs: { project_id: "p1", team: TEAM } } } },
    { op: "change", id: "a1", revision: 1, config: { name: "Nightly" } },
  ]);
});
