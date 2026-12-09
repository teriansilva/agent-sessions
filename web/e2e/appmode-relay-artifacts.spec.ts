import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { connect, PY_STACK_AVAILABLE, SESSION_UUID, startStack, type Stack } from "./appmode";
import { vhost } from "./connectVhost";

/** Artifacts on a relay-only box (#2508), over the REAL path: the public connect build served by
 *  the landing vhost's rules, the real relay, agent and app, with the app bound to loopback.
 *
 *  - The operator's link is the artifact's page under the connect page, not `127.0.0.1`; opened
 *    fresh, it passes the connect gate and lands on that page.
 *  - The preview shows the artifact WITH its stylesheet, image and script (red before: the frame
 *    asked the connect host for `/connect/artifacts/<id>/` and got the connect page itself,
 *    unstyled), and still runs in an opaque origin: no cookie, no reach into the box.
 *  - A Markdown file renders, its renderer folded in.
 *  - Open-in-a-new-tab is gone (a new tab cannot reach the box); a hint says how to share. */
test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);
test.skip(!PY_STACK_AVAILABLE, "needs the Python stack (uv) — see .forgejo/workflows/appmode-e2e.yml");

const MEDIA = join(process.cwd(), "e2e", "fixtures", "media");
const SESSION = `claude:${SESSION_UUID}`;
const MD_TEXT = readFileSync(join(process.cwd(), "e2e", "fixtures", "artifact-md", "report.md"), "utf8");

let stack: Stack;
let site: Awaited<ReturnType<typeof vhost>>;
let id = "";
let mdId = "";

function seed(path: string, title: string): string {
  const out = execFileSync(
    "uv",
    ["run", "python", "tests/appmode/seed_artifacts.py", stack.repo, SESSION, path, title],
    { cwd: resolve(process.cwd(), ".."), env: stack.env, encoding: "utf8" },
  );
  return (JSON.parse(out.trim().split("\n").pop()!) as { id: string }).id;
}

test.beforeAll(async () => {
  test.setTimeout(420_000); // the connect build plus the stack
  site = await vhost();
  stack = await startStack({ appEnv: { AGENT_SESSIONS_CONNECT_URL: `${site.origin}/connect` } });
  const dir = join(stack.repo, "site");
  mkdirSync(join(dir, "img"), { recursive: true });
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8"><title>Probe</title>
<link rel="stylesheet" href="style.css"></head>
<body><h1 id="h">Probe site</h1><img id="dot" src="img/dot.png" alt="dot">
<script src="app.js"></script></body></html>`,
  );
  writeFileSync(join(dir, "style.css"), "h1 { color: rgb(1, 2, 3); }\n");
  writeFileSync(join(dir, "img", "dot.png"), readFileSync(join(MEDIA, "dot.png")));
  writeFileSync(
    join(dir, "app.js"),
    `document.body.dataset.ran = "1";
try { document.body.dataset.cookie = "read:" + document.cookie; }
catch (e) { document.body.dataset.cookie = "blocked"; }
fetch("/api/config", { credentials: "include" })
  .then((r) => r.text())
  .then((t) => { document.body.dataset.api = "read:" + t.slice(0, 40); })
  .catch(() => { document.body.dataset.api = "blocked"; });
`,
  );
  id = seed("site", "Probe site");
  writeFileSync(join(stack.repo, "report.md"), MD_TEXT);
  mdId = seed("report.md", "Operating model");
});

test.afterAll(async () => {
  await stack?.stop();
  await site?.close();
});

const link = (artifactId: string) => `${site.origin}/connect/library/artifacts/${artifactId}`;

async function openThroughRelay(page: Page, artifactId: string) {
  // The link as an agent hands it out, opened in a fresh browser: the connect gate, then the page.
  await connect(page, stack, link(artifactId));
  await expect.poll(() => new URL(page.url()).pathname, { timeout: 30_000 }).toBe(
    `/connect/library/artifacts/${artifactId}`,
  );
  await expect(page.getByTestId("artifact-detail")).toBeVisible({ timeout: 30_000 });
}

test("the operator's link opens through the connect page, and the preview has its styles", async ({ page }) => {
  await openThroughRelay(page, id);
  // The address the page shows and copies is that same link, never loopback.
  await expect(page.locator('[aria-label="Preview"] [title]').first()).toHaveAttribute("title", link(id));
  await expect(page.getByText("127.0.0.1:" + stack.appPort)).toHaveCount(0);

  const preview = page.getByTestId("artifact-preview");
  await expect(preview).toHaveAttribute("data-preview", "relay", { timeout: 30_000 });
  const sandbox = (await preview.getAttribute("sandbox")) ?? "";
  expect(sandbox.split(/\s+/)).toContain("allow-scripts");
  expect(sandbox).not.toContain("allow-same-origin");

  const frame = page.frameLocator("[data-testid=artifact-preview]");
  await expect(frame.locator("#h")).toHaveText("Probe site");
  await expect(frame.locator("#h")).toHaveCSS("color", "rgb(1, 2, 3)");
  await expect.poll(() => frame.locator("#dot").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  const body = frame.locator("body");
  await expect(body).toHaveAttribute("data-ran", "1");
  await expect(body).toHaveAttribute("data-cookie", "blocked");
  await expect(body).toHaveAttribute("data-api", "blocked", { timeout: 15_000 });

  // No new tab to a box it cannot reach; the hint says what works instead.
  await expect(page.getByRole("link", { name: "Open in a new tab" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /^Open$/ })).toHaveCount(0);
  await expect(page.getByTestId("artifact-relay-hint")).toContainText("Share publicly");
});

test("a Markdown artifact renders in the relay preview", async ({ page }) => {
  await openThroughRelay(page, mdId);
  const frame = page.frameLocator("[data-testid=artifact-preview]");
  await expect(frame.locator("body")).toHaveAttribute("data-md", "rendered", { timeout: 30_000 });
  await expect(frame.locator("#md-doc").getByRole("heading", { level: 1 })).toHaveText(
    "Operating model — concept map",
  );
});
