import { devices, expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PY_STACK_AVAILABLE, startStack, type Stack } from "./appmode";
import { HOOK_TIMEOUT_MS, hermeticGitEnv } from "./harness";

/** New project → Clone a repository (#2519), against the REAL backend: a real `git clone` of a
 *  test repository on disk through the wizard, the project created on the cloned folder, the
 *  repository's own playbook found in its git objects and added to the Library, and the project's
 *  playbook screen opened with it chosen. Nothing is bound: that stays the reviewed apply.
 *
 *  The app is started through `tests/appmode/serve_local_git.py`, which lets git clone a path on
 *  disk in that test process only. Every outcome that needs a refusing or restarting server is in
 *  `new-project-clone.spec.ts` (mocked network, desktop + mobile projects). */
test.describe.configure({ mode: "serial" });
test.setTimeout(120_000);
test.skip(!PY_STACK_AVAILABLE, "needs the Python stack (uv)");

let stack: Stack;
test.beforeAll(async () => {
  test.setTimeout(HOOK_TIMEOUT_MS);
  stack = await startStack({ localGitRemotes: true });
  const config = join(stack.home, ".config", "agent-sessions");
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, "prefs.json"),
    JSON.stringify({ onboarded: true, whats_new_seen: "0.20.0", project_roots: [stack.home] }),
  );
});
test.afterAll(async () => {
  await stack?.stop();
});

function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args], {
    cwd,
    stdio: "pipe",
    env: hermeticGitEnv(),
  });
}

/** A repository on disk that carries one playbook bundle at the recommended place. */
function remote(name: string, playbook: string): string {
  const repo = join(stack.home, "remotes", `${name}.git`);
  const bundle = join(repo, ".battlelab", "playbooks", playbook);
  mkdirSync(join(bundle, "template"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), `${name}\n`);
  writeFileSync(
    join(bundle, "playbook.toml"),
    `format = 2
[identity]
id = "${playbook}"
name = "Delivery ${name}"
publisher = "Tests"
version = "1.4.0"
domain = "development"
summary = "A playbook committed in the repository."
[[materials]]
path = "RULES.md"
disposition = "managed"
`,
  );
  writeFileSync(join(bundle, "template", "RULES.md"), "Rules from the repository.\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

async function journey(page: Page, tag: string) {
  const playbook = `delivery-${tag}`;
  const source = remote(`storefront-${tag}`, playbook);
  const posts: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST") posts.push(new URL(r.url()).pathname);
  });

  await page.goto(`http://127.0.0.1:${stack.appPort}/projects/new`);
  await page.getByLabel("Project name").fill(`Storefront ${tag}`);
  await page.getByRole("radio", { name: /Clone a repository/ }).check();
  await page.getByLabel("Repository address").fill(source);
  await expect(page.getByLabel("Folder name")).toHaveValue(`storefront-${tag}`);
  await expect(page.getByTestId("np-folder-preview")).toContainText(
    "cloned when you create the project",
  );
  // One screen (#2624): Create is on it, and there is no Next.
  await expect(page.getByRole("button", { name: "Next", exact: true })).toHaveCount(0);

  // Nothing is written before Create: no folder, no request that changes anything.
  const folder = join(stack.home, `storefront-${tag}`);
  expect(existsSync(folder)).toBe(false);
  expect(posts.filter((p) => /clone|\/api\/projects$/.test(p))).toEqual([]);

  const created = page.waitForResponse(
    (r) => /\/api\/projects$/.test(r.url()) && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Clone and create project", exact: true }).click();
  const response = await created;
  expect(response.status(), await response.text()).toBe(200);
  const project = (await response.json()) as { id: string; default_folder: string };
  expect(project.default_folder).toBe(folder);

  await expect(
    page.getByRole("heading", { name: `Add a workflow to Storefront ${tag}`, exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("np-cloned")).toContainText("branch main");
  // The picker (#2624), from the REAL server: asked for the cloned folder, it answers with the
  // bundled workflows (none of them is limited to a kind of folder) and no folder refusal.
  const fit = await page.request.get(
    `http://127.0.0.1:${stack.appPort}/api/workflows/definitions?folder=${encodeURIComponent(folder)}`,
  );
  expect(fit.status(), await fit.text()).toBe(200);
  const answer = (await fit.json()) as {
    folder: string;
    definitions: { id: string; needs: { code: string }[] }[];
  };
  expect(answer.folder).toBe(folder);
  expect(answer.definitions.length).toBeGreaterThan(0);
  for (const d of answer.definitions)
    expect(d.needs.map((n) => n.code)).not.toContain("folder");
  await expect(page.getByTestId("workflow-card")).toHaveCount(answer.definitions.length);
  // A real clone: the committed files are there, and the remote in its config has no credential.
  expect(readFileSync(join(folder, "README.md"), "utf8")).toBe(`storefront-${tag}\n`);
  expect(readFileSync(join(folder, ".git", "config"), "utf8")).toContain(source);

  const card = page.getByTestId("np-repo-playbooks");
  await expect(card).toContainText("Playbook found in the repository");
  await expect(card).toContainText(`Delivery storefront-${tag} · version 1.4.0`);
  await expect(card).toContainText(`.battlelab/playbooks/${playbook}`);
  // clone → project → discover → import, each once, in that order.
  expect(
    posts.filter((p) => /\/api\/playbooks\/(clone|discover|import-folder)$|\/api\/projects$/.test(p)),
  ).toEqual([
    "/api/playbooks/clone",
    "/api/projects",
    "/api/playbooks/discover",
    "/api/playbooks/import-folder",
  ]);
  // In the Library, and NOT bound to the project.
  const library = await page.request.get(`http://127.0.0.1:${stack.appPort}/api/playbooks`);
  const ids = ((await library.json()).playbooks as { id: string }[]).map((p) => p.id);
  expect(ids).toContain(playbook);
  expect(posts.some((p) => /\/playbook\/(bind|apply)$/.test(p))).toBe(false);
  // The playbook's managed file is in the repository's bundle only: nothing was written into the
  // project folder by finding it.
  expect(existsSync(join(folder, "RULES.md"))).toBe(false);

  await page.getByTestId("np-repo-review").click();
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}\\?tab=playbook&playbook=${playbook}$`));
  await expect(page.getByTestId(`playbook-card-${playbook}`).getByRole("radio")).toBeChecked();
  expect(posts.some((p) => /\/playbook\/(bind|apply)$/.test(p))).toBe(false);
}

test("a repository is cloned through the wizard and its playbook is offered (desktop)", async ({
  page,
}) => {
  await journey(page, "desktop");
});

test("the same journey on a phone", async ({ browser }) => {
  // The app-mode job runs the desktop project, so this opens its own phone context (touch, 412 px).
  const context = await browser.newContext({ ...devices["Pixel 7"] });
  try {
    const page = await context.newPage();
    expect(page.viewportSize()!.width).toBeLessThan(500);
    await journey(page, "phone");
  } finally {
    await context.close();
  }
});
