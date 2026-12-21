import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { join, resolve } from "node:path";

import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { settingsPath } from "../src/routes/settingsTabs";
import { PY_STACK_AVAILABLE } from "./appmode";
import { HOOK_TIMEOUT_MS } from "./harness";
import { PASSWORD, USER, WIZARD_SEEN, startApp, type App } from "./servedPages";

// #2551 W1: a renamed instance phones nothing home, and shows its own name. The REAL app runs under
// a fixture brand pack (whitelabel edition), and a real browser walks the surfaces a partner's users
// see: sign-in, the app shell, Settings → About, a public share page and an artifact's viewer page.
// Every request the browser makes is recorded, redirects and CSS/SVG subresources included, and
// none may go to BattleLab's or GitHub's hosts. The gate before any partner release. Named
// appmode-* so the appmode-e2e workflow (which has the Python half) runs it.
//
// Twice (#2551 W6): under a brand that names no service, and under one that names EVERY service
// (relay, gallery, plugin feed, freshness, updates, analytics, its own manual) with each one a
// local fake that records who called. The walk then also makes the app use each service.

test.skip(!PY_STACK_AVAILABLE, "needs uv + the Python app");
test.describe.configure({ mode: "serial", timeout: 180_000 });

/** Hosts a renamed instance must never reach from the browser. */
const FORBIDDEN = /(^|\.)(superstatus\.io|battlelabos\.com|github\.com|githubusercontent\.com|buymeacoffee\.com)$/;
const NAME = "Northwind Ops";

const MARK =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#2ec4b6"/></svg>';

function writePack(home: string): string {
  const dir = join(home, "brand-pack");
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(
    join(dir, "brand.toml"),
    [
      'id = "northwind"',
      `name = "${NAME}"`,
      'tagline = "Operations, together"',
      "[links]",
      'source_url = "https://git.northwind.example/ops"',
      'support = "https://help.northwind.example/"',
      "[colors.dark]",
      'accent = "#2ec4b6"',
      "",
    ].join("\n"),
  );
  mkdirSync(join(dir, "kit"), { mode: 0o700 });
  writeFileSync(join(dir, "kit", "mark.svg"), MARK);
  return dir;
}

/** Record every request ANY page of the context makes (documents, scripts, styles, images, fonts,
 *  fetches, and each hop of a redirect), so a page opened later (the share viewer) is recorded
 *  too, and refuse the forbidden ones so a test fails rather than calls out. */
async function watch(context: BrowserContext): Promise<string[]> {
  const requests: string[] = [];
  context.on("request", (r) => requests.push(r.url()));
  await context.route(
    (u) => FORBIDDEN.test(u.hostname),
    (r) => r.abort("blockedbyclient"),
  );
  return requests;
}

const forbidden = (requests: string[]) => requests.filter((u) => FORBIDDEN.test(new URL(u).hostname));

/** The page's visible text, with the one line that may name BattleLab (the attribution) removed. */
const visibleText = (page: Page) =>
  page.evaluate(() => {
    const clone = document.body.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('[data-testid="about-based-on"]').forEach((e) => e.remove());
    clone.querySelectorAll("script, style, noscript, template").forEach((e) => e.remove());
    return clone.innerText;
  });

async function signIn(page: Page, base: string): Promise<void> {
  await page.goto(`${base}/login`);
  await expect(page).toHaveTitle(new RegExp(NAME));
  expect(await visibleText(page)).not.toContain("BattleLab");
  await page.getByLabel("Username").fill(USER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
}

test.describe("a brand that names no service", () => {
  let app: App;

  test.beforeAll(async () => {
    test.info().setTimeout(HOOK_TIMEOUT_MS);
    app = await startApp({
      env: (home) => ({ AGENT_SESSIONS_EDITION: "whitelabel", AGENT_SESSIONS_BRAND_DIR: writePack(home) }),
    });
  });
  test.afterAll(async () => {
    await app?.stop();
  });

  test("sign-in, the shell, About, a share page and an artifact page: the brand's name, no call home", async ({
    page,
  }) => {
    const requests = await watch(page.context());
    await signIn(page, app.base);

    // The shell: the brand's name in the tab and the head, its accent sheet linked.
    await expect(page).toHaveTitle(NAME);
    await expect(page.locator("link[data-brand-accent]")).toHaveCount(1);
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", /^\/brand\/[0-9a-f]+\/manifest\.webmanifest$/);

    // Settings → About: the attribution names the upstream; nothing else of BattleLab's.
    await page.goto(`${app.base}${settingsPath("about")}`);
    await expect(page.getByTestId("about-based-on")).toContainText("BattleLab");
    await expect(page.getByText("Buy me a coffee")).toHaveCount(0);

    // A public share page (the viewer answers any token the same; its unlock call decides).
    const viewer = await page.context().newPage();
    await viewer.goto(`${app.base}/p/not-a-real-token`);
    await expect(viewer).toHaveTitle(new RegExp(NAME));
    await expect(viewer.locator('meta[name="x-brand"]')).toHaveCount(1);
    await viewer.waitForLoadState("networkidle");
    expect(await visibleText(viewer)).not.toContain("BattleLab");

    // An artifact's viewer page: published through the app's own store, opened signed in.
    mkdirSync(join(app.home, "proj"), { recursive: true });
    writeFileSync(join(app.home, "proj", "report.md"), "# Quarterly report\n\nAll green.\n");
    const out = execFileSync(
      "uv",
      ["run", "python", "tests/appmode/seed_artifacts.py", join(app.home, "proj"), "claude:aaaaaaaa-0000-4000-8000-0000000000e2", "report.md", "Quarterly report"],
      { cwd: resolve(process.cwd(), ".."), env: app.env, encoding: "utf8" },
    );
    const { id } = JSON.parse(out.trim().split("\n").pop()!) as { id: string };
    await page.goto(`${app.base}/artifacts/${encodeURIComponent(id)}/`);
    await page.waitForURL(/\/artifacts\/o\//);
    await expect(page).toHaveTitle(new RegExp(NAME));
    await page.waitForLoadState("networkidle");
    expect(await visibleText(page)).not.toContain("BattleLab");

    // The whole walk, every hop: nothing to BattleLab's or GitHub's hosts.
    expect(requests.length).toBeGreaterThan(10);
    expect(forbidden(requests)).toEqual([]);
  });

  // The negative control (Hermes on #2658): the gate must SEE a forbidden request made by a page
  // opened after it was set up, not merely abort it. A share viewer asks for a GitHub image; the
  // ledger has to hold it, or the walk above could pass while that page called out.
  test("the gate records a forbidden request from a second page (the share viewer)", async ({ page }) => {
    const requests = await watch(page.context());
    const viewer = await page.context().newPage();
    await viewer.goto(`${app.base}/p/not-a-real-token`);
    const failed = viewer.waitForEvent("requestfailed", (r) => FORBIDDEN.test(new URL(r.url()).hostname));
    await viewer.evaluate(() => {
      const img = new Image();
      img.src = "https://github.com/battlelab-gate-probe.png";
      document.body.append(img);
    });
    await failed; // aborted locally: nothing left the machine
    expect(forbidden(requests)).toEqual(["https://github.com/battlelab-gate-probe.png"]);
  });
});

// ---- every service named, each one a local fake (#2551 W6) ---------------------------------------

/** A recording fake for an https:// or wss:// endpoint: it counts who connects, then hangs up. The
 *  backend's TLS handshake fails there, so each feature also takes its refusal path, which must
 *  not fall back to BattleLab's service either. */
type Fake = { port: number; hits: () => number; close: () => Promise<void> };

async function tcpFake(): Promise<Fake> {
  let hits = 0;
  const server: TcpServer = createTcpServer((socket) => {
    hits += 1;
    socket.destroy();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as { port: number };
  return { port, hits: () => hits, close: () => new Promise((ok) => server.close(() => ok())) };
}

/** The brand's GitHub repository, behind git's `insteadOf` for github.com in the app's home: every
 *  path git asks for is recorded, BattleLab's included if it ever asked. */
async function gitFake(): Promise<{ port: number; paths: string[]; close: () => Promise<void> }> {
  const paths: string[] = [];
  const server: HttpServer = createHttpServer((req, res) => {
    paths.push(req.url ?? "");
    res.writeHead(404).end();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as { port: number };
  return { port, paths, close: () => new Promise((ok) => server.close(() => ok())) };
}

/** A well-formed allowed_signers key (the loader checks its shape; nothing here is verified). */
function signerKey(seed: number): string {
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const kind = Buffer.from("ssh-ed25519");
  return `ssh-ed25519 ${Buffer.concat([u32(kind.length), kind, u32(32), Buffer.alloc(32, seed)]).toString("base64")}`;
}

test.describe("a brand that names every service, each a local fake", () => {
  let app: App;
  const fakes: Record<"relay" | "gallery" | "feed" | "fresh" | "stats", Fake> = {} as never;
  let git: Awaited<ReturnType<typeof gitFake>>;
  const docsLink = "https://help.northwind.example/manual";

  function writeFullPack(home: string): string {
    const dir = writePack(home);
    const at = (f: Fake, path: string, scheme = "https") => `${scheme}://127.0.0.1:${f.port}${path}`;
    writeFileSync(
      join(dir, "brand.toml"),
      [
        'id = "northwind"',
        `name = "${NAME}"`,
        'tagline = "Operations, together"',
        "[links]",
        'source_url = "https://git.northwind.example/ops"',
        `docs = "${docsLink}"`,
        "[colors.dark]",
        'accent = "#2ec4b6"',
        "[endpoints]",
        `relay = "${at(fakes.relay, "/relay/ws", "wss")}"`,
        `gallery = "${at(fakes.gallery, "/v1")}"`,
        `plugin_feed = "${at(fakes.feed, "/feed")}"`,
        `freshness = "${at(fakes.fresh, "/v1")}"`,
        `analytics = "${at(fakes.stats, "/api/send")}"`,
        'analytics_website_id = "0d6c1f3e-77aa-4b3c-9e21-5a8b0c4d2e11"',
        'updates_repo = "northwind-ops/deck"',
        "",
      ].join("\n"),
    );
    mkdirSync(join(dir, "trust"), { mode: 0o700 });
    const trust: Record<string, string> = {
      "feed-signers": `plugin-feed ${signerKey(1)}`,
      "freshness-signers": `freshness@northwind ${signerKey(2)}`,
      "release-signers": `release@northwind ${signerKey(3)}`,
    };
    for (const [name, line] of Object.entries(trust)) {
      writeFileSync(join(dir, "trust", name), `${line}\n`, { mode: 0o600 });
      chmodSync(join(dir, "trust", name), 0o600);
    }
    // The brand's own manual: what HQ answers from, instead of BattleLab's.
    mkdirSync(join(dir, "docs", "guide"), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "docs", "index.md"), `# ${NAME} manual\n\nWelcome aboard.\n`);
    writeFileSync(join(dir, "docs", "guide", "shifts.md"), "# Shifts\n\n## Hand over a shift\n\nPick the next lead.\n");
    // git in the app's home: github.com is the local fake, so the update check and the changelog
    // never leave the machine, and any repository git is asked for shows up in `git.paths`.
    writeFileSync(join(home, ".gitconfig"), `[url "http://127.0.0.1:${git.port}/"]\n\tinsteadOf = https://github.com/\n`);
    return dir;
  }

  test.beforeAll(async () => {
    test.info().setTimeout(HOOK_TIMEOUT_MS);
    for (const k of ["relay", "gallery", "feed", "fresh", "stats"] as const) fakes[k] = await tcpFake();
    git = await gitFake();
    app = await startApp({
      env: (home) => ({
        AGENT_SESSIONS_EDITION: "whitelabel",
        AGENT_SESSIONS_BRAND_DIR: writeFullPack(home),
        AGENT_SESSIONS_ANALYTICS: "1",
      }),
      // This walk drives Settings; "Make it yours" (#2636) is acknowledged so it doesn't cover it.
      prefs: WIZARD_SEEN,
    });
  });
  test.afterAll(async () => {
    await app?.stop();
    await Promise.all([...Object.values(fakes).map((f) => f?.close()), git?.close()]);
  });

  test("About, an update check, the gallery, the plugin feed and a usage report: only the app and the brand's fakes", async ({
    page,
  }) => {
    const requests = await watch(page.context());
    await signIn(page, app.base);

    // Settings → About → Services: every row is the brand's, the manual is the pack's.
    await page.goto(`${app.base}${settingsPath("about")}`);
    await expect(page.getByTestId("service-gallery")).toContainText(`https://127.0.0.1:${fakes.gallery.port}/v1`);
    await expect(page.getByTestId("service-plugin_feed")).toContainText(`https://127.0.0.1:${fakes.feed.port}/feed`);
    await expect(page.getByTestId("service-freshness")).toContainText(`https://127.0.0.1:${fakes.fresh.port}/v1`);
    await expect(page.getByTestId("service-relay")).toContainText(`wss://127.0.0.1:${fakes.relay.port}/relay/ws`);
    await expect(page.getByTestId("service-updates_repo")).toContainText("northwind-ops/deck releases");
    await expect(page.getByTestId("service-analytics")).toContainText(`https://127.0.0.1:${fakes.stats.port}/api/send`);
    await expect(page.getByTestId("service-manual")).toContainText(
      `From the brand pack · pages from the pack's docs/ folder: 2 · links to ${docsLink}`,
    );
    expect(await visibleText(page)).not.toMatch(/battlelabos\.com|superstatus\.io/);

    // Settings → Updates: the operator's own check, against the brand's repository.
    await page.goto(`${app.base}${settingsPath("updates")}`);
    const checked = page.waitForResponse((r) => r.url().endsWith("/api/update/check"));
    await page.getByRole("button", { name: "Check for updates" }).click();
    await checked;

    // The gallery and the plugin feed refreshed, and a usage report consented to: the app's own
    // routes, from the signed-in page, as the SPA calls them.
    await page.evaluate(async () => {
      const { csrf } = (await (await fetch("/api/config")).json()) as { csrf: string };
      const send = (url: string, body: object) =>
        fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
          body: JSON.stringify(body),
        });
      await send("/api/gallery/refresh", {});
      await send("/api/plugins/feed/refresh", {});
      await send("/api/prefs", { analytics_consent: true });
      await fetch("/api/config"); // an operator's config read starts the day's report
    });

    // The backend used each service the brand names (positive evidence the walk reached them)...
    await expect.poll(() => fakes.gallery.hits(), { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(() => fakes.feed.hits(), { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(() => fakes.stats.hits(), { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(() => git.paths.some((p) => p.startsWith("/northwind-ops/deck.git/")), { timeout: 30_000 }).toBe(true);
    // ...and git was never asked for BattleLab's repository, on success or refusal.
    expect(git.paths.filter((p) => !p.startsWith("/northwind-ops/deck.git/"))).toEqual([]);

    // The browser: every request, every hop, went to the app itself; nothing to BattleLab's hosts.
    expect(requests.length).toBeGreaterThan(10);
    expect(forbidden(requests)).toEqual([]);
    expect(requests.filter((u) => /^(https?|wss?):/.test(u) && new URL(u).origin !== app.base)).toEqual([]);
  });
});
