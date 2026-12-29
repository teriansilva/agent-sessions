import { expect, test, type Page } from "@playwright/test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PY_STACK_AVAILABLE, startStack, type Stack } from "./appmode";
import { HOOK_TIMEOUT_MS } from "./harness";
import { loadDespiteNetworkChange } from "./networkChange";

/** HQ → Projects → Playbook (#2143 P2, #1949) on the real Python stack, in a throwaway HOME: an
 *  EXISTING project (made with no playbook) gets one from its Playbook tab through the real
 *  review → confirm → bind → apply → verify, verifies again, and has it removed through the real
 *  removal plan — the files appear and go on disk, the project and its folder stay. An archived
 *  project offers no deploy action. No workflow is started. An apply and a removal interrupted on
 *  the real server are resumed after a reload by their recorded id alone (#2263). */
test.describe.configure({ mode: "serial" });
test.setTimeout(90_000);
test.skip(!PY_STACK_AVAILABLE, "needs the Python stack (uv)");
let stack: Stack;
test.beforeAll(async () => {
  test.setTimeout(HOOK_TIMEOUT_MS);
  stack = await startStack();
  const config = join(stack.home, ".config", "agent-sessions");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "prefs.json"), JSON.stringify({ onboarded: true, whats_new_seen: "0.20.0", project_roots: [stack.home] }));
});
test.afterAll(async () => {
  await stack?.stop();
});
const base = () => `http://127.0.0.1:${stack.appPort}`;

function seed(id: string) {
  const root = join(stack.home, ".config", "agent-sessions", "playbooks", id);
  mkdirSync(join(root, "template"), { recursive: true });
  mkdirSync(join(root, "flows"), { recursive: true });
  writeFileSync(
    join(root, "playbook.toml"),
    `format = 2
verify = ["materials", "variables"]
[identity]
id = "${id}"
name = "Tab setup ${id}"
publisher = "Tests"
version = "1.0.0"
domain = "operations"
[[variables]]
name = "endpoint"
type = "url"
default = "https://example.test/health"
[[materials]]
path = "RULES.md"
disposition = "managed"
template = true
[flows]
default = "main"
`,
  );
  writeFileSync(join(root, "template", "RULES.md"), "Read {{endpoint}} before working.\n");
  writeFileSync(
    join(root, "flows", "main.toml"),
    `format = 2
title = "Project setup"
[[steps]]
id = "review"
title = "Review the result"
actor = { kind = "operator" }
`,
  );
}

async function write(page: Page, path: string, data: unknown) {
  const csrf = (await (await page.request.get(`${base()}/api/config`)).json()).csrf as string;
  const r = await page.request.fetch(`${base()}${path}`, { method: "POST", data, headers: { "X-CSRF-Token": csrf, Origin: base() } });
  expect(r.status(), `POST ${path}: ${await r.text()}`).toBeLessThan(300);
  return r.json();
}

async function project(page: Page, name: string): Promise<{ id: string; folder: string }> {
  const folder = join(stack.home, name);
  mkdirSync(folder, { recursive: true });
  await page.goto(`${base()}/projects`);
  const made = await write(page, "/api/projects", { name, folders: [folder] });
  return { id: made.id, folder };
}

/** The project's Playbook tab, loaded again when another job's network change broke the load
 *  (#2926). */
async function openPlaybookTab(page: Page, pid: string) {
  await loadDespiteNetworkChange(
    page,
    () => page.goto(`${base()}/projects/${pid}?tab=playbook`),
    (timeout) => expect(page.getByLabel("Search playbooks")).toBeVisible({ timeout }),
  );
}

test("an existing project takes a playbook from its tab, verifies, and gives it back", async ({ page }) => {
  const id = "tab-journey";
  seed(id);
  const effects: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST") effects.push(new URL(r.url()).pathname);
  });
  const { id: pid, folder } = await project(page, "tab-journey-project");
  await openPlaybookTab(page, pid);
  await page.getByLabel("Search playbooks").fill(id);
  await page.getByTestId(`playbook-card-${id}`).getByRole("radio").check();
  await page.getByRole("checkbox", { name: /unsigned local playbook/ }).check();
  const reviewed = page.waitForResponse((r) => r.url().endsWith(`/api/playbooks/${id}/review`) && r.request().method() === "POST");
  await page.getByRole("button", { name: "Review playbook changes" }).click();
  const review = await reviewed;
  expect(review.status(), await review.text()).toBe(200);
  expect(review.request().postDataJSON()).toMatchObject({ project_id: pid, destination: folder });
  expect(review.request().postDataJSON()).not.toHaveProperty("create");
  // Review writes nothing.
  expect(existsSync(join(folder, "RULES.md"))).toBe(false);
  expect(effects.some((p) => /\/(bind|apply)$/.test(p))).toBe(false);

  await page.getByRole("button", { name: "Apply reviewed changes to this project" }).click();
  await expect(page.getByTestId("playbook-verify")).toContainText("Verified");
  await expect(page.getByTestId("playbook-name")).toHaveText(`Tab setup ${id}`);
  expect(readFileSync(join(folder, "RULES.md"), "utf8")).toContain("https://example.test/health");
  const order = effects.filter((p) => /\/(review|confirm|bind|apply)$/.test(p));
  expect(order).toEqual([
    `/api/playbooks/${id}/review`,
    `/api/playbooks/${id}/review/confirm`,
    `/api/projects/${pid}/playbook/bind`,
    `/api/projects/${pid}/playbook/apply`,
  ]);
  expect(effects).not.toContain("/api/projects");
  expect(effects.some((p) => /\/sessions\/new|\/missions\/.*\/start|\/probe|create-target/.test(p))).toBe(false);

  const again = page.waitForResponse((r) => r.url().endsWith(`/api/projects/${pid}/playbook/verify`));
  await page.getByRole("button", { name: "Verify again" }).click();
  expect((await again).status()).toBe(200);

  await page.getByTestId("playbook-remove").click();
  const dialog = page.getByRole("dialog", { name: "Review removal", exact: true });
  await expect(dialog).toContainText("RULES.md");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(existsSync(join(folder, "RULES.md"))).toBe(true);
  await page.getByTestId("playbook-remove").click();
  await page.getByRole("button", { name: "Remove reviewed playbook", exact: true }).click();
  await expect(page.getByTestId("playbook-done")).toHaveText("Removed. The project and its folders stay.");
  await expect(page.getByRole("radiogroup", { name: "Playbook" })).toBeVisible();
  expect(existsSync(folder)).toBe(true);
  expect(existsSync(join(folder, "RULES.md"))).toBe(false);
  const listed = await (await page.request.get(`${base()}/api/projects`)).json();
  expect(listed.projects.some((p: { id: string }) => p.id === pid)).toBe(true);
});

test("an archived project offers no deploy action", async ({ page }) => {
  seed("tab-archived");
  const { id: pid } = await project(page, "tab-archived-project");
  await write(page, `/api/projects/${pid}/archive`, {});
  await loadDespiteNetworkChange(
    page,
    () => page.goto(`${base()}/projects/${pid}?tab=playbook`),
    (timeout) => expect(page.getByTestId("playbook-archived")).toBeVisible({ timeout }),
    { timeout: 15_000 },
  );
  await expect(page.getByRole("radiogroup", { name: "Playbook" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Apply reviewed/ })).toHaveCount(0);
});

/** Reload, then tap Resume the moment it shows, while the page's first `/api/config` read (the one
 *  that hands the SPA its CSRF token) is still out. The tab's own status read can land first, so an
 *  operator can tap that early; CI did, at random, and the resume went out with no token and was
 *  refused "bad csrf". Holding that read until the tap makes the race happen every run. */
async function reloadAndResumeBeforeConfig(page: Page) {
  let release = () => {};
  // A reload that another job's network change broke is done again (#2926), holding a fresh read.
  await loadDespiteNetworkChange(
    page,
    async () => {
      release(); // the read a broken load held goes; that page is gone
      await page.unroute("**/api/config");
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(
        "**/api/config",
        async (route) => {
          await held;
          await route.continue().catch(() => {}); // its page may have been reloaded meanwhile
        },
        { times: 1 },
      );
      await page.reload();
    },
    (timeout) => expect(page.getByTestId("playbook-resume")).toBeVisible({ timeout }),
  );
  await page.getByTestId("playbook-resume").click();
  release();
}

/** A read-only `docs/` makes the real server fail mid-operation: RULES.md is done, docs/playbook.md
 *  is not, and the journal records the operation as interrupted. Root ignores the mode, so skip. */
test("an apply and a removal interrupted on the real server resume after a reload, by id alone", async ({ page }) => {
  test.skip(process.getuid?.() === 0, "a read-only folder doesn't stop root");
  const id = "tab-resume";
  seed(id);
  const { id: pid, folder } = await project(page, "tab-resume-project");
  const docs = join(folder, "docs");
  mkdirSync(docs);
  const resumes: unknown[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/playbook\/(apply|remove)$/.test(new URL(r.url()).pathname)) {
      const body = r.postDataJSON() as Record<string, unknown>;
      if (Object.keys(body).length === 1) resumes.push(body);
    }
  });
  try {
    chmodSync(docs, 0o555);
    await openPlaybookTab(page, pid);
    await page.getByLabel("Search playbooks").fill(id);
    await page.getByTestId(`playbook-card-${id}`).getByRole("radio").check();
    await page.getByRole("checkbox", { name: /unsigned local playbook/ }).check();
    await page.getByRole("button", { name: "Review playbook changes" }).click();
    await page.getByRole("button", { name: "Apply reviewed changes to this project" }).click();
    // The failed create was journaled before it failed, so the server reports it `unknown`.
    await expect(page.getByTestId("playbook-interrupted")).toContainText("The apply was interrupted");
    await expect(page.getByTestId("playbook-interrupted")).toContainText("docs/playbook.md");
    expect(existsSync(join(folder, "RULES.md"))).toBe(true);
    expect(existsSync(join(docs, "playbook.md"))).toBe(false);
    chmodSync(docs, 0o755);

    // A fresh page holds none of the original request.
    await reloadAndResumeBeforeConfig(page);
    await expect(page.getByTestId("playbook-verify")).toContainText("Verified");
    expect(existsSync(join(docs, "playbook.md"))).toBe(true);
    expect(resumes).toHaveLength(1);

    chmodSync(docs, 0o555);
    await page.getByTestId("playbook-remove").click();
    await page.getByRole("button", { name: "Remove reviewed playbook", exact: true }).click();
    await expect(page.getByTestId("playbook-interrupted")).toContainText("The removal was interrupted");
    chmodSync(docs, 0o755);
    await reloadAndResumeBeforeConfig(page);
    await expect(page.getByTestId("playbook-done")).toHaveText("Removed. The project and its folders stay.");
    expect(existsSync(join(folder, "RULES.md"))).toBe(false);
    expect(existsSync(join(docs, "playbook.md"))).toBe(false);
    expect(resumes).toHaveLength(2);
    expect(resumes.every((b) => Object.keys(b as object).join() === "operation_id")).toBe(true);
  } finally {
    chmodSync(docs, 0o755);
  }
});
