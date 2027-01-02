/** A playbook card of HQ's on the canvas (#3047), in a real browser, desktop and phone. */
import { expect, test, type Page } from "@playwright/test";
import { PLAYBOOK_NEW_PATH, playbookEditPath } from "../src/lib/routes";
import { NEXT, REV, setup } from "./playbookEditor";
import { noSidewaysScroll } from "./askOperationShell";
import { TOUCH_FLOOR } from "./touchTarget";

const CARD = "c".repeat(32);
const check = (key: string) => ({ key, title: key, probe: "supervisor_judged" });
const BUILD = {
  id: "build",
  title: "Build",
  actor: { kind: "agent", engine: "missing-agent", model: "missing-model" },
  checklist: [{ key: "built", title: "Built", probe: "supervisor_judged" }],
};
const DOCS = { id: "docs", title: "Check the docs", actor: { kind: "operator" }, after: ["build"], checklist: [check("docs")] };
const files = {
  "playbook.toml": "# HQ's manifest",
  "flows/main.toml": "# HQ's flow",
  "README.md": "Original README",
  "template/asset.bin": { base64: "AP+A/w==" },
};
const manifest = (id: string) => ({
  format: 2,
  identity: { id, name: "Team flow", publisher: "Team", version: "1.0.0", domain: "development" },
  flows: { default: "main" },
});
function draft(over: Record<string, unknown> = {}, id = "team-flow") {
  return {
    kind: "canvas",
    id,
    new: false,
    revision: REV,
    files,
    documents: {
      "playbook.toml": manifest(id),
      "flows/main.toml": { format: 2, title: "Main flow", steps: [{ ...BUILD, title: "Build it" }, DOCS] },
    },
    readme: "Original README",
    ...over,
  };
}

/** What the card's route answers; `hold` keeps the answer back until it is called. */
async function hq(page: Page, body: Record<string, unknown> = draft(), status = 200) {
  const server = { body, status, reads: 0, hold: null as Promise<void> | null };
  await page.route(`**/api/ask/proposals/${CARD}/content?canvas=true`, async (r) => {
    server.reads += 1;
    const { body, status } = server;
    await server.hold;
    await r.fulfill({ status, json: body });
  });
  return server;
}
const at = `${playbookEditPath("team-flow")}?from=${CARD}`;
/** The card's link, followed in the open page. */
const show = (page: Page) =>
  page.evaluate((to) => {
    window.history.pushState(null, "", to);
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
  }, at);
const bar = (page: Page) => page.getByTestId("hq-bar");
const node = (page: Page, id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
const press = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).click();
/** The operator's own field for these tests: it changes no step. */
async function readme(page: Page) {
  const field = page.getByLabel("README (Markdown)", { exact: true });
  if (!(await field.isVisible())) {
    await press(page, "Playbook details");
    await page.locator("summary", { hasText: /^README$/ }).click();
  }
  return field;
}

test("HQ's change is one change: marked, undone as one, kept and saved", async ({ page }) => {
  const { calls } = await setup(page);
  await hq(page);
  await page.goto(at);
  await expect(bar(page)).toContainText("HQ changed 2 things here");
  await expect(bar(page)).toContainText("New: Check the docs");
  await expect(bar(page)).toContainText("Changed: Build it");
  await expect(node(page, "docs")).toContainText("New, by HQ");
  await expect(node(page, "build")).toContainText("Changed by HQ");
  for (const b of await bar(page).getByRole("button").all())
    expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  await noSidewaysScroll(page);

  await press(page, "List");
  await expect(page.getByTestId("step-list")).toContainText("New, by HQ");
  await press(page, "Canvas");

  await press(page, "Undo all");
  await expect(bar(page)).toHaveCount(0);
  await expect(node(page, "docs")).toHaveCount(0);
  await expect(node(page, "build")).toContainText("Build");
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);
  await press(page, "Redo");
  await expect(bar(page)).toBeVisible();

  await press(page, "Keep");
  await expect(bar(page)).toHaveCount(0);
  await expect(node(page, "docs")).not.toContainText("New, by HQ");
  expect(calls).toHaveLength(0);
  await press(page, "Save playbook");
  await expect(page.getByText("Playbook saved.")).toBeVisible();
  expect(calls).toHaveLength(1);
  expect(calls[0].body.files["flows/main.toml"]).toMatchObject({ toml: { steps: [{ title: "Build it" }, { id: "docs" }] } });
  // What HQ left alone keeps its own text.
  expect(calls[0].body.files["playbook.toml"]).toBe("# original manifest");
});

test("a reload or Back never brings it in again", async ({ page }) => {
  await setup(page);
  const server = await hq(page);
  await page.goto(at);
  await expect(bar(page)).toBeVisible();
  expect(new URL(page.url()).search).toBe("");
  await press(page, "Undo all");
  const reads = server.reads;
  await page.reload();
  await expect(node(page, "build")).toBeVisible();
  await page.goto("/library/playbooks");
  await page.goBack();
  await expect(node(page, "build")).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
  expect(server.reads).toBe(reads);
});

test("with the keyboard alone: the bar has the focus and its buttons are next", async ({ page }) => {
  await setup(page);
  await hq(page);
  await page.goto(at);
  await expect(bar(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Undo all" })).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(bar(page)).toHaveCount(0);
  await expect(node(page, "docs")).toBeVisible();
});

test("a late answer replaces nothing that was edited meanwhile without a choice", async ({ page }) => {
  await setup(page);
  const server = await hq(page);
  let answer = () => {};
  server.hold = new Promise((done) => (answer = done));
  await page.goto(at);
  await expect(page.getByText("Getting HQ’s change…")).toBeVisible();
  await (await readme(page)).fill("Mine");
  answer();
  const choice = page.getByRole("dialog", { name: "You changed this playbook since HQ read it" });
  await expect(choice).toBeVisible();
  await choice.getByRole("button", { name: "Back to the canvas" }).click();
  await expect(bar(page)).toHaveCount(0);
  await expect(await readme(page)).toHaveValue("Mine");

  await show(page);
  await choice.getByRole("button", { name: "Use HQ’s version" }).click();
  await expect(bar(page)).toContainText("README");
  await press(page, "Undo all");
  await expect(await readme(page)).toHaveValue("Mine");
});

test("another saved version is a choice too, and files HQ changed come and go with it", async ({ page }) => {
  const { calls } = await setup(page);
  await hq(page, draft({ revision: NEXT, files: { ...files, "prompts/docs.md": "Read them" } }));
  await page.goto(at);
  const choice = page.getByRole("dialog", { name: "This playbook was saved again since HQ read it" });
  await choice.getByRole("button", { name: "Use HQ’s version" }).click();
  await expect(bar(page)).toContainText("file prompts/docs.md");
  await press(page, "Undo all");
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);
  await press(page, "Redo");
  await press(page, "Save playbook");
  await expect(page.getByText("Playbook saved.")).toBeVisible();
  expect(calls[0].body.files["prompts/docs.md"]).toBe("Read them");
});

test("a card that can't be shown says why and changes nothing", async ({ page }) => {
  await setup(page);
  const server = await hq(page, { detail: "x" }, 503);
  await page.goto(at);
  const failed = page.getByTestId("hq-failed");
  await expect(failed).toContainText("could not be read");
  server.status = 409;
  await failed.getByRole("button", { name: "Try again" }).click();
  await expect(failed).toContainText("already answered");
  await expect(failed.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await failed.getByRole("button", { name: "Close" }).click();
  await expect(failed).toHaveCount(0);
  server.status = 200;
  server.body = draft({}, "other-flow");
  await show(page);
  await expect(failed).toContainText("another playbook");
  await expect(bar(page)).toHaveCount(0);
});

test("a new playbook: a taken ID is said, and a save whose answer was lost is found again", async ({ page }) => {
  await setup(page);
  await hq(page, draft({ new: true, revision: null }, "hq-flow"));
  const posts: { files: Record<string, unknown> }[] = [];
  let there: "other" | "mine" = "other";
  await page.route(/\/api\/playbooks\/hq-flow$/, (r) =>
    r.fulfill({
      json: {
        ...draft({}, "hq-flow"),
        source: "local",
        editable: true,
        ok: true,
        name: "Team flow",
        recovery_total: 0,
        flows: [],
        requires: { binaries: [] },
        readme: there === "mine" ? "Original README" : "Somebody else's",
      },
    }),
  );
  await page.route(/\/api\/playbooks$/, (r) => {
    if (r.request().method() !== "POST") return r.fallback();
    posts.push(r.request().postDataJSON());
    if (posts.length === 2) {
      there = "mine";
      return r.abort();
    }
    return r.fulfill({ status: 409, json: { detail: "a playbook named hq-flow already exists" } });
  });
  await page.goto(`${PLAYBOOK_NEW_PATH}?from=${CARD}`);
  await expect(bar(page)).toContainText("HQ drafted this playbook");
  await expect(node(page, "docs")).toContainText("New, by HQ");
  await press(page, "Save playbook");
  await expect(page.getByRole("alert")).toContainText("already exists");
  await expect(bar(page)).toBeVisible();
  await press(page, "Save playbook");
  await expect.poll(() => posts.length).toBe(2);
  await expect(page.getByRole("button", { name: "Save playbook" })).toBeEnabled();
  await press(page, "Save playbook");
  await expect(page).toHaveURL(new RegExp(`${playbookEditPath("hq-flow")}$`));
  await expect(page.getByText("Playbook saved.")).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
  expect(posts[0].files["template/asset.bin"]).toEqual({ base64: "AP+A/w==" });
});
