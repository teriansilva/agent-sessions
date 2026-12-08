import { expect, type Page, test } from "@playwright/test";
import { mockRoster } from "./roster";
import { NEW_PROJECT_PATH } from "../src/lib/routes";
import { TOUCH_FLOOR } from "./touchTarget";

/** The New project wizard's clone mode (#2519), in a real browser on the desktop AND mobile
 *  projects, with the network mocked so every outcome can be reached: the running state, the
 *  refusals, the unknown outcome after a restart, and what Done shows for one, several or no
 *  playbook. The real clone, against the real backend, is `appmode-new-project-clone.spec.ts`.
 *
 *  What a DOM emulator cannot tell: three radio cards wrapping at 320 px, the 44 px targets of the
 *  sign-in controls, focus order through real controls, and that a typed token is in no storage. */

const TOKEN = "fictional-access-token-value";
const ROOT = "/home/u/projects";

type Op = { operation_id: string; state: string; result?: unknown; error?: unknown };

interface Mocks {
  /** Every clone POST body, in order. */
  clones: Record<string, unknown>[];
  statusAsks: string[];
  created: Record<string, unknown>[];
  discovers: number;
  imports: Record<string, unknown>[];
}

interface Opts {
  roots?: string[];
  /** What the clone POST answers: a status + body, per attempt (the last one repeats). */
  start?: { status: number; json: unknown }[];
  /** What the status route answers for an id, per ask (the last one repeats). */
  status?: ((id: string) => { status: number; json: unknown })[];
  discover?: { status: number; json: unknown }[];
  importStatus?: number;
  /** The import is saved but the disk flush failed (`durable: false`). */
  importUnflushed?: boolean;
  secrets?: { name: string; set: boolean; needs_reentry?: boolean }[];
}

const done = (id: string): Op => ({
  operation_id: id,
  state: "done",
  result: { path: `${ROOT}/storefront`, branch: "main", head: "a".repeat(40) },
});

const candidate = (dir: string, over: Record<string, unknown> = {}) => {
  const id = dir.split("/").pop()!;
  return {
    dir,
    tree: "b".repeat(40),
    examined: true,
    valid: true,
    id,
    name: id.replace(/-/g, " "),
    version: "1.4.0",
    summary: "",
    flows: 2,
    files: 9,
    inputs_required: 1,
    revision: "r1",
    library: "absent",
    ...over,
  };
};

async function mockApp(page: Page, opts: Opts = {}): Promise<Mocks> {
  const m: Mocks = { clones: [], statusAsks: [], created: [], discovers: 0, imports: [] };
  const take = <T,>(list: T[] | undefined, n: number, fallback: T): T =>
    list?.length ? list[Math.min(n, list.length - 1)] : fallback;
  await page.route("**/api/**", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/pulse/notifications**", (r) =>
    r.fulfill({ json: { notifications: [], unread: 0 } }),
  );
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        new_session_engines: ["claude"],
        terminal_backend: "ws",
        auth_mode: "none",
        overview_expanded: [],
        projects_hidden: [],
        project_names: {},
        compose_default: "collapsed",
        agent_defaults: { default_engine: "claude", bypass: true },
        project_roots: opts.roots ?? [ROOT],
      },
    }),
  );
  await mockRoster(page);
  await page.route("**/api/playbooks", (r) =>
    r.fulfill({ json: { playbooks: [], default: null, recovery_total: 0 } }),
  );
  await page.route("**/api/sessions?**", (r) =>
    r.fulfill({
      json: { sessions: [], next_offset: null, total: 0, facets: { projects: [], engines: [] } },
    }),
  );
  await page.route("**/api/variables", (r) =>
    r.fulfill({
      json: {
        variables: (opts.secrets ?? []).map((s, i) => ({
          id: `v-${i}`,
          name: s.name,
          kind: "secret",
          definition: { value_type: "text" },
          set: s.set,
          needs_reentry: !!s.needs_reentry,
          created_at: 0,
          updated_at: 0,
        })),
        collections: [],
        migration_required: false,
        limits: { variables_max: 1, value_max: 1, name_max: 1, secret_min: 1, collections_max: 1 },
      },
    }),
  );
  await page.route(/\/api\/projects(\?.*)?$/, async (r) => {
    if (r.request().method() !== "POST") return r.fulfill({ json: { projects: [] } });
    const body = r.request().postDataJSON() as Record<string, string>;
    m.created.push(body);
    return r.fulfill({
      json: {
        id: "p-new",
        name: body.name,
        color: body.color ?? "",
        folders: [body.default_folder],
        default_folder: body.default_folder,
        archived: false,
        created_at: 0,
      },
    });
  });
  await page.route(/\/api\/fs\/dirs(\?.*)?$/, (r) => {
    const path = new URL(r.request().url()).searchParams.get("path") || "/home/u";
    return r.fulfill({ json: { path, home: "/home/u", dirs: [] } });
  });
  await page.route("**/api/prefs", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/playbooks/clone", async (r) => {
    const body = r.request().postDataJSON() as Record<string, unknown>;
    const n = m.clones.push(body) - 1;
    const id = String(body.operation_id);
    const answer = take(opts.start, n, {
      status: 202,
      json: { operation_id: id, state: "running" },
    });
    await r.fulfill(answer);
  });
  await page.route(/\/api\/playbooks\/clone\/[^/]+$/, async (r) => {
    const id = decodeURIComponent(new URL(r.request().url()).pathname.split("/").pop()!);
    const n = m.statusAsks.push(id) - 1;
    const answer = take(opts.status, n, (i: string) => ({ status: 200, json: done(i) }));
    await r.fulfill(answer(id));
  });
  await page.route("**/api/playbooks/discover", async (r) => {
    const n = m.discovers++;
    await r.fulfill(
      take(opts.discover, n, {
        status: 200,
        json: { commit: "a".repeat(40), partial: false, candidates: [], more: 0, skipped: 0 },
      }),
    );
  });
  await page.route("**/api/playbooks/import-folder", async (r) => {
    const body = r.request().postDataJSON() as Record<string, string>;
    m.imports.push(body);
    if (opts.importStatus && opts.importStatus >= 400)
      return r.fulfill({ status: opts.importStatus, json: { detail: "the Library refused it" } });
    await r.fulfill({
      status: 201,
      json: {
        id: body.dir.split("/").pop(),
        revision: "r1",
        imported: true,
        ...(opts.importUnflushed
          ? { durable: false, durable_reason: "saved, but not flushed to disk" }
          : {}),
      },
    });
  });
  return m;
}

const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });
const next = (page: Page) => page.getByRole("button", { name: "Next", exact: true }).click();
const createBtn = (page: Page) =>
  page.getByRole("button", { name: "Clone and create project", exact: true });

async function toFolder(page: Page) {
  await page.goto(NEW_PROJECT_PATH);
  await page.getByLabel("Project name").fill("Storefront");
  await next(page);
  await expect(heading(page, "Where does it live?")).toBeVisible();
}

async function chooseClone(page: Page, url = "https://example.com/acme/storefront.git") {
  await toFolder(page);
  await page.getByRole("radio", { name: /Clone a repository/ }).check();
  await page.getByLabel("Repository address").fill(url);
}

async function toReview(page: Page) {
  await next(page); // colour
  await next(page); // agent
  await next(page); // review: Playbook and Inputs are passed over
  await expect(heading(page, "Review and create")).toBeVisible();
}

const one = {
  status: 200,
  json: {
    commit: "a".repeat(40),
    partial: false,
    more: 0,
    skipped: 0,
    candidates: [candidate(".battlelab/playbooks/storefront-delivery")],
  },
};

test.describe("New project: clone a repository (#2519)", () => {
  test("clone with a typed token → project → the repository's playbook, in that order", async ({
    page,
  }) => {
    const m = await mockApp(page, {
      status: [
        (id) => ({ status: 200, json: { operation_id: id, state: "running" } }),
        (id) => ({ status: 200, json: done(id) }),
      ],
      discover: [one],
    });
    await chooseClone(page);
    // The folder name comes from the address; the parent starts inside the project root.
    await expect(page.getByLabel("Folder name")).toHaveValue("storefront");
    await expect(page.getByTestId("np-folder-preview")).toContainText("cloned at the end");
    await expect(page.getByTestId("np-folder-preview")).toContainText("projects/storefront");

    // An access token is asked for before Next works.
    await page.getByRole("radio", { name: "Access token", exact: true }).check();
    await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
    await expect(page.getByTestId("np-clone-problem")).toHaveText("Enter the access token.");
    await page.getByLabel("Username (optional)").fill("acme-bot");
    await page.getByTestId("np-clone-token").fill(TOKEN);
    await expect(page.getByTestId("np-clone-token")).toHaveAttribute(
      "type",
      "password",
    );
    await toReview(page);
    // The rail has no Playbook or Inputs step in clone mode.
    await expect(page.getByText("Choose a playbook")).toHaveCount(0);
    await expect(page.getByTestId("np-review-repository")).toContainText(
      "example.com/acme/storefront",
    );
    await expect(page.getByTestId("np-review-repository")).toContainText("token typed now");
    // Nothing is written before Create.
    expect(m.clones).toHaveLength(0);
    expect(await page.locator("body").innerText()).not.toContain(TOKEN);

    await createBtn(page).click();
    await expect(heading(page, "Project created")).toBeVisible();
    expect(m.clones).toHaveLength(1);
    expect(m.clones[0]).toMatchObject({
      url: "https://example.com/acme/storefront.git",
      parent: ROOT,
      name: "storefront",
      auth: { kind: "token", username: "acme-bot", token: TOKEN },
    });
    expect(String(m.clones[0].operation_id)).toMatch(/^[0-9a-f-]{36}$/);
    expect(m.statusAsks.every((id) => id === m.clones[0].operation_id)).toBe(true);
    // The project adopts the folder the clone reported, with the still-a-folder precondition.
    expect(m.created).toHaveLength(1);
    expect(m.created[0]).toMatchObject({
      default_folder: `${ROOT}/storefront`,
      if_dir: `${ROOT}/storefront`,
    });
    await expect(page.getByTestId("np-cloned")).toHaveText(
      "Cloned example.com/acme/storefront, branch main.",
    );
    const card = page.getByTestId("np-repo-playbooks");
    await expect(card).toContainText("Playbook found in the repository");
    await expect(card).toContainText("storefront delivery · version 1.4.0");
    await expect(card).toContainText("It is not this project’s playbook yet");
    expect(m.imports).toEqual([
      {
        path: `${ROOT}/storefront`,
        commit: "a".repeat(40),
        dir: ".battlelab/playbooks/storefront-delivery",
        tree: "b".repeat(40),
      },
    ]);
    // The typed token is in no storage, URL or history state, and not on the page.
    const kept = await page.evaluate(() =>
      JSON.stringify([localStorage, sessionStorage, history.state, location.href]),
    );
    expect(kept).not.toContain(TOKEN);
    expect(await page.locator("body").innerText()).not.toContain(TOKEN);

    await page.getByTestId("np-repo-review").click();
    await expect(page).toHaveURL(/\/projects\/p-new\?tab=playbook&playbook=storefront-delivery$/);
  });

  test("a saved secret is sent by name, never by value", async ({ page }) => {
    const m = await mockApp(page, {
      secrets: [
        { name: "forge_token", set: true },
        { name: "stale_token", set: true, needs_reentry: true },
      ],
    });
    await chooseClone(page);
    await page.getByRole("radio", { name: "Access token", exact: true }).check();
    await page.getByRole("radio", { name: "A saved secret", exact: true }).check();
    await expect(page.getByTestId("np-clone-problem")).toHaveText("Pick a saved secret.");
    const select = page.getByTestId("np-clone-variable");
    await expect(select.locator("option", { hasText: "stale_token" })).toHaveAttribute("disabled", "");
    await select.selectOption("forge_token");
    await toReview(page);
    await expect(page.getByTestId("np-review-repository")).toContainText("token: forge_token");
    await createBtn(page).click();
    await expect(heading(page, "Project created")).toBeVisible();
    expect(m.clones[0].auth).toEqual({ kind: "token", variable: "forge_token" });
    await expect(page.getByTestId("np-repo-playbooks")).toContainText("No playbook found");
  });

  test("an ssh address signs in with the machine's keys and sends no sign-in", async ({ page }) => {
    const m = await mockApp(page);
    await chooseClone(page, "git@example.com:acme/storefront.git");
    await expect(page.getByRole("radio", { name: "SSH key of this machine" })).toBeChecked();
    await expect(page.getByText("Nothing to enter.")).toBeVisible();
    await toReview(page);
    await createBtn(page).click();
    await expect(heading(page, "Project created")).toBeVisible();
    expect(m.clones[0]).not.toHaveProperty("auth");
  });

  test("no project root: the card is off, with the reason and the way to set one", async ({
    page,
  }) => {
    await mockApp(page, { roots: [] });
    await toFolder(page);
    await expect(page.getByRole("radio", { name: /Clone a repository/ })).toBeDisabled();
    await expect(page.getByTestId("np-clone-off")).toContainText("project root");
    await expect(page.getByRole("link", { name: "Open Projects → Folders" })).toBeVisible();
    // The other two modes work as before.
    await expect(page.getByRole("radio", { name: /New folder/ })).toBeChecked();
  });

  test("a refused sign-in names the step that fixes it; the next attempt is a new operation", async ({
    page,
  }) => {
    const failed = (id: string) => ({
      status: 200,
      json: {
        operation_id: id,
        state: "failed",
        error: { detail: "Authentication failed for the repository", status: 409, kind: "auth" },
      },
    });
    const m = await mockApp(page, {
      status: [failed, (id) => ({ status: 200, json: done(id) })],
    });
    await chooseClone(page);
    await page.getByRole("radio", { name: "Access token", exact: true }).check();
    await page.getByTestId("np-clone-token").fill("wrong-token-value");
    await toReview(page);
    await createBtn(page).click();
    const alert = page.getByTestId("np-create-error");
    await expect(alert).toContainText("The repository refused the sign-in. Nothing was created.");
    await expect(alert).toContainText("Authentication failed");
    expect(m.created).toHaveLength(0);
    // Fix the sign-in goes to the Folder step; the corrected token goes out under a NEW id.
    await alert.getByRole("button", { name: "Fix the sign-in" }).click();
    await expect(heading(page, "Where does it live?")).toBeVisible();
    await page.getByTestId("np-clone-token").fill(TOKEN);
    await toReview(page);
    await createBtn(page).click();
    await expect(heading(page, "Project created")).toBeVisible();
    expect(m.clones).toHaveLength(2);
    expect(m.clones[1].operation_id).not.toBe(m.clones[0].operation_id);
    expect(m.created).toHaveLength(1);
  });

  for (const [kind, status, words] of [
    ["host_key", 409, "does not know example.com yet"],
    ["not_empty", 409, "already has files in it"],
    ["busy", 429, "Two clones are already running"],
  ] as const)
    test(`a definite refusal (${kind}) creates nothing and says why`, async ({ page }) => {
      const m = await mockApp(page, {
        start: [{ status, json: { detail: "the server's reason", kind } }],
      });
      await chooseClone(page);
      await toReview(page);
      await createBtn(page).click();
      await expect(page.getByTestId("np-create-error")).toContainText(words);
      expect(m.created).toHaveLength(0);
      expect(m.statusAsks).toHaveLength(0);
      await expect(createBtn(page)).toBeEnabled();
    });

  test("the server forgot the clone (a restart): unknown outcome, nothing more is created", async ({
    page,
  }) => {
    const m = await mockApp(page, {
      status: [() => ({ status: 404, json: { detail: "no clone is known under that id" } })],
    });
    await chooseClone(page);
    await toReview(page);
    await createBtn(page).click();
    const board = page.getByTestId("np-clone-unknown");
    await expect(board).toContainText("its outcome is not known");
    await expect(board).toContainText("will not clone into that folder a second time");
    expect(m.created).toHaveLength(0);
    // Create is off, and so is Back: the two exits are the board's own.
    await expect(createBtn(page)).toBeDisabled();
    await board.getByRole("button", { name: "Use it as an existing folder" }).click();
    await expect(heading(page, "Where does it live?")).toBeVisible();
    await expect(page.getByRole("radio", { name: /Existing folder/ })).toBeChecked();
    await expect(page.getByText("projects/storefront")).toBeVisible();
    expect(m.clones).toHaveLength(1);
  });

  test("a failed project create keeps the clone: the retry does not clone again", async ({
    page,
  }) => {
    const m = await mockApp(page);
    let refuse = true;
    await page.route(/\/api\/projects$/, async (r) => {
      if (r.request().method() !== "POST" || !refuse) return r.fallback();
      refuse = false;
      await r.fulfill({ status: 422, json: { detail: "name is too long" } });
    });
    await chooseClone(page);
    await toReview(page);
    await createBtn(page).click();
    const alert = page.getByTestId("np-create-error");
    await expect(alert).toContainText("name is too long");
    await expect(alert).toContainText("exists and stays where it is");
    await createBtn(page).click();
    await expect(heading(page, "Project created")).toBeVisible();
    expect(m.clones).toHaveLength(1);
  });

  test("a typed token is not asked for again when the project create is retried", async ({
    page,
  }) => {
    const m = await mockApp(page);
    let refuse = true;
    await page.route(/\/api\/projects$/, async (r) => {
      if (r.request().method() !== "POST" || !refuse) return r.fallback();
      refuse = false;
      await r.fulfill({ status: 422, json: { detail: "name is too long" } });
    });
    await chooseClone(page);
    await page.getByRole("radio", { name: "Access token", exact: true }).check();
    await page.getByTestId("np-clone-token").fill(TOKEN);
    await toReview(page);
    await createBtn(page).click();
    await expect(page.getByTestId("np-create-error")).toContainText("Trying again is safe");
    // The clone used the token and forgot it; Create still works, and does not clone again.
    await expect(createBtn(page)).toBeEnabled();
    await createBtn(page).click();
    await expect(heading(page, "Project created")).toBeVisible();
    expect(m.clones).toHaveLength(1);
  });

  test("a post the server never saw is posted again under the same id, not called a restart", async ({
    page,
  }) => {
    const m = await mockApp(page, {
      start: [
        { status: 502, json: { detail: "bad gateway" } },
        { status: 202, json: { operation_id: "x", state: "running" } },
      ],
      status: [
        () => ({ status: 404, json: { detail: "no clone is known under that id" } }),
        (id) => ({ status: 200, json: done(id) }),
      ],
    });
    await chooseClone(page);
    await toReview(page);
    await createBtn(page).click();
    await expect(heading(page, "Project created")).toBeVisible();
    expect(m.clones).toHaveLength(2);
    expect(m.clones[1].operation_id).toBe(m.clones[0].operation_id);
    await expect(page.getByTestId("np-clone-unknown")).toHaveCount(0);
  });

  test("after an unknown outcome the same folder cannot be cloned into again", async ({ page }) => {
    const m = await mockApp(page, {
      status: [() => ({ status: 404, json: { detail: "no clone is known under that id" } })],
    });
    await chooseClone(page);
    await page.getByRole("radio", { name: "Access token", exact: true }).check();
    await page.getByTestId("np-clone-token").fill(TOKEN);
    await toReview(page);
    await createBtn(page).click();
    const board = page.getByTestId("np-clone-unknown");
    await board.getByRole("button", { name: "Change the folder name" }).click();
    await expect(heading(page, "Where does it live?")).toBeVisible();
    // The token did not outlive the attempt, and the folder is refused until its name changes.
    await expect(page.getByTestId("np-clone-token")).toHaveValue("");
    await page.getByTestId("np-clone-token").fill(TOKEN);
    await expect(page.getByTestId("np-clone-problem")).toContainText("may already have run");
    await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
    await page.getByLabel("Folder name").fill("storefront-2");
    await expect(page.getByRole("button", { name: "Next", exact: true })).toBeEnabled();
    expect(m.clones).toHaveLength(1);
  });

  test("several found: none is imported until picked; a conflict and an invalid one change nothing", async ({
    page,
  }) => {
    const m = await mockApp(page, {
      discover: [
        {
          status: 200,
          json: {
            commit: "a".repeat(40),
            partial: false,
            more: 0,
            skipped: 1,
            candidates: [
              candidate(".battlelab/playbooks/storefront-delivery"),
              candidate("ops/release-train", { library: "different", library_version: "1.9.2" }),
              {
                dir: "tools/docs-flow",
                tree: "c".repeat(40),
                examined: true,
                valid: false,
                problem: "flows/publish.toml: step 3 names a role that is not declared",
              },
            ],
          },
        },
      ],
    });
    await chooseClone(page);
    await toReview(page);
    await createBtn(page).click();
    const card = page.getByTestId("np-repo-playbooks");
    await expect(card).toContainText("3 playbooks found in the repository");
    await expect(card).toContainText("not imported yet");
    await expect(card).toContainText("already has “release-train” 1.9.2 with different content");
    await expect(card).toContainText("not a valid playbook: flows/publish.toml");
    await expect(card).toContainText("1 more folder with a playbook.toml was not looked at");
    await expect(card.getByRole("link", { name: "Open mine" })).toHaveAttribute(
      "href",
      "/library/playbooks/release-train",
    );
    expect(m.imports).toHaveLength(0);
    await card.getByRole("button", { name: "Review", exact: true }).click();
    await expect(page).toHaveURL(/tab=playbook&playbook=storefront-delivery$/);
    expect(m.imports.map((b) => b.dir)).toEqual([".battlelab/playbooks/storefront-delivery"]);
  });

  test("the look for a playbook failing never clones or creates again", async ({ page }) => {
    const m = await mockApp(page, {
      discover: [{ status: 503, json: { detail: "looking for a playbook took too long" } }, one],
    });
    await chooseClone(page);
    await toReview(page);
    await createBtn(page).click();
    const card = page.getByTestId("np-repo-playbooks");
    await expect(card).toContainText("Looking for a playbook did not finish.");
    await expect(card).toContainText("The project and the folder are complete.");
    await card.getByRole("button", { name: "Look again" }).click();
    await expect(card).toContainText("Playbook found in the repository");
    expect([m.clones.length, m.created.length, m.discovers]).toEqual([1, 1, 2]);
  });

  test("an import saved but not flushed to disk says so, and can still be reviewed", async ({
    page,
  }) => {
    await mockApp(page, { discover: [one], importUnflushed: true });
    await chooseClone(page);
    await toReview(page);
    await createBtn(page).click();
    await expect(page.getByTestId("np-repo-unflushed")).toContainText(
      "the disk did not confirm the write",
    );
    await expect(page.getByTestId("np-repo-review")).toBeEnabled();
  });

  test("a refused import leaves the project complete and says so on the card", async ({ page }) => {
    const m = await mockApp(page, { discover: [one], importStatus: 409 });
    await chooseClone(page);
    await toReview(page);
    await createBtn(page).click();
    const card = page.getByTestId("np-repo-playbooks");
    await expect(card).toContainText("the Library refused it");
    await expect(heading(page, "Project created")).toBeVisible();
    expect([m.clones.length, m.created.length]).toEqual([1, 1]);
  });

  test("44 px targets, focus order and no horizontal overflow at 320 px", async ({ page }) => {
    await mockApp(page, { secrets: [{ name: "forge_token", set: true }] });
    await page.setViewportSize({ width: 320, height: 800 });
    await chooseClone(page);
    await page.getByRole("radio", { name: "Access token", exact: true }).check();
    for (const theme of ["dark", "light"]) {
      await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, `${theme}: horizontal overflow`).toBeLessThanOrEqual(0);
    }
    const controls = [
      page.locator("label", { hasText: "Clone a repository" }),
      page.locator("label", { hasText: "None (public)" }),
      page.locator("label", { hasText: "Access token" }).first(),
      page.locator("label", { hasText: "SSH key of this machine" }),
      page.locator("label", { hasText: "Type it now" }),
      page.locator("label", { hasText: "A saved secret" }),
      page.getByLabel("Repository address"),
      page.getByLabel("Username (optional)"),
      page.getByTestId("np-clone-token"),
      page.getByRole("button", { name: "Show token", exact: true }),
    ];
    for (const c of controls) {
      const box = await c.boundingBox();
      expect(box, await c.evaluate((e) => e.outerHTML.slice(0, 80))).not.toBeNull();
      expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    }
    // Focus order follows the reading order: address → sign-in → username → token source → token.
    await page.getByLabel("Repository address").focus();
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press("Tab");
      seen.push(
        await page.evaluate(() => {
          const e = document.activeElement as HTMLInputElement | null;
          return e?.name || e?.id || e?.placeholder || "";
        }),
      );
    }
    expect(seen).toEqual([
      "clone-auth",
      "leave empty for a token-only host",
      "clone-token-source",
      "np-clone-token",
    ]);
    await page.getByRole("radio", { name: "A saved secret", exact: true }).check();
    const box = await page.getByTestId("np-clone-variable").boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  });
});
