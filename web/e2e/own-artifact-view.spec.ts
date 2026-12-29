import { expect, test, type Browser, type Route, type TestInfo } from "@playwright/test";
import { TOUCH_FLOOR } from "./touchTarget";

// #2270: the operator's own artifact view wears the BattleLab header, in a real browser.
//
// Signed in, opening `/artifacts/<id>/` in a tab 303s to `/artifacts/o/<view token>/`: the built
// `artifact-own.html`. The artifact's read is `~meta` under the same token (no cookie),
// and it frames the artifact from `/artifacts/v/<token>/`. The server half (the redirect only for
// a top-level page load, the token checks) is pinned by tests/test_artifacts.py; this spec proves
// the page, and the browser fact the redirect rests on: a tab says `Sec-Fetch-Dest: document`,
// while a frame and an <img> of the same link do not, so they keep getting the artifact itself.

const TOKEN = "eyJhIjoiNTQ0OS01NTkyLTIxMDctNDM3MiJ9.Zz-_9.s1g";
const O = `/artifacts/o/${TOKEN}/`;
const V = `/artifacts/v/${TOKEN}/`;
const BACK = "/library/artifacts/5449-5592-2107-4372";

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Report</title></head>
<body style="margin:0;padding:24px;font:16px system-ui"><h1 id="h">Weekly build report</h1></body></html>`;

const ID = "5449-5592-2107-4372";
const PUBLIC = "/artifacts/p/Ar7fQ2xAAAAAAAAAAAAAAA/";
const NOW = Math.floor(Date.now() / 1000);

/** The artifact's API as the server answers it, holding one share. */
function artifactApi() {
  const calls: { method: string; csrf: string | undefined; body: unknown }[] = [];
  let shared = false;
  const row = () => ({
    id: ID,
    title: "Weekly build report",
    why: "builds",
    kind: "site",
    entry: "index.html",
    url: `/artifacts/${ID}/`,
    visibility: shared ? "public" : "private",
    public_url: shared ? PUBLIC : null,
    public_since: shared ? NOW : null,
    revision: 1,
    created_at: NOW,
    updated_at: NOW,
    origin: { session_key: "claude-api:x", engine: "claude-api", cwd: "/srv/app", project_id: null, mission_id: null },
    files: [{ path: "index.html", size: 9000, type: "text/html" }],
    revisions: [{ n: 1, created_at: NOW, bytes: 9000, files: 1 }],
  });
  return {
    calls,
    async handle(r: Route) {
      const req = r.request();
      const path = new URL(req.url()).pathname;
      if (path === "/api/config") return r.fulfill({ json: { csrf: "csrf-1", auth_mode: "password", engines: [] } });
      if (path === `/api/artifacts/${ID}`) return r.fulfill({ json: row() });
      if (path === `/api/artifacts/${ID}/share`) {
        calls.push({ method: req.method(), csrf: req.headers()["x-csrf-token"], body: req.postDataJSON() });
        shared = req.method() === "POST";
        return r.fulfill({ json: row() });
      }
      return r.fulfill({ status: 599, json: { detail: `unexpected ${path}` } });
    },
  };
}

async function operator(
  browser: Browser,
  testInfo: TestInfo,
  meta: "live" | "expired" = "live",
  /** The API of a signed-in browser; without it every `/api` call answers "not signed in". */
  signedIn?: ReturnType<typeof artifactApi>,
) {
  const use = testInfo.project.use;
  const ctx = await browser.newContext({
    viewport: use.viewport,
    userAgent: use.userAgent,
    deviceScaleFactor: use.deviceScaleFactor,
    isMobile: use.isMobile,
    hasTouch: use.hasTouch,
    baseURL: use.baseURL,
  });
  const metaCookies: string[] = [];
  await ctx.route("**/api/**", (r) =>
    signedIn ? signedIn.handle(r) : r.fulfill({ status: 401, json: { detail: "unauthorized" } }),
  );
  await ctx.route((u) => u.pathname === O, async (r) => {
    const response = await r.fetch({ url: new URL("/artifact-own.html", r.request().url()).toString() });
    await r.fulfill({ response });
  });
  await ctx.route((u) => u.pathname === `${O}~meta`, async (r) => {
    metaCookies.push((await r.request().allHeaders())["cookie"] ?? "");
    return meta === "live"
      ? r.fulfill({
          // The server always answers header:true here; the page must not depend on it.
          json: {
            title: "Weekly build report",
            kind: "site",
            updated_at: Date.now() / 1000 - 3600,
            header: true,
            back: BACK,
          },
        })
      : r.fulfill({ status: 404, contentType: "text/plain", body: "this view link has expired; open the artifact again\n" });
  });
  await ctx.route((u) => u.pathname === V, (r) => r.fulfill({ status: 200, contentType: "text/html", body: PAGE }));
  await ctx.addCookies([{ name: "as_session", value: "operator-cookie", url: use.baseURL!, sameSite: "Lax" }]);
  return { ctx, page: await ctx.newPage(), metaCookies };
}

test("Open lands on the artifact under the BattleLab header, which collapses", async ({ browser }, testInfo) => {
  const { ctx, page, metaCookies } = await operator(browser, testInfo);
  await page.goto(O);
  const bar = page.getByTestId("public-bar");
  await expect(bar).toHaveAttribute("data-collapsed", "false");
  await expect(bar).toContainText("Weekly build report");
  await expect(bar).toContainText("SITE");
  await expect(page).toHaveTitle("Weekly build report · BattleLab");
  await expect(page.getByTestId("artifact-frame")).toHaveAttribute("src", V);
  await expect(page.frameLocator("[data-testid=artifact-frame]").locator("#h")).toHaveText("Weekly build report");
  // The read is cookie-less: the view token in its path is the credential.
  expect(metaCookies).toEqual([""]);

  const frame = page.getByTestId("artifact-frame");
  expect((await frame.boundingBox())!.y).toBeGreaterThan(40);
  await page.getByRole("button", { name: "Collapse the header" }).click();
  await expect(bar).toHaveAttribute("data-collapsed", "true");
  await expect.poll(async () => (await frame.boundingBox())!.y).toBe(0);
  await ctx.close();
});

test("Back returns to the artifact's details, from the open bar and from the collapsed tab", async ({ browser }, testInfo) => {
  const { ctx, page } = await operator(browser, testInfo);
  const mobile = testInfo.project.name === "mobile";
  await page.goto(O);
  const back = page.getByTestId("public-bar-back");
  await expect(back).toBeVisible();
  await expect(back).toHaveText("Back");
  // Full screen: the header collapses to its tab, and Back is still there, an icon alone.
  await page.getByRole("button", { name: "Collapse the header" }).click();
  await expect(page.getByTestId("public-bar")).toHaveAttribute("data-collapsed", "true");
  await expect(back).toBeVisible();
  await expect(back).toHaveAccessibleName("Back to the artifact details");
  if (mobile) {
    const box = (await back.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(TOUCH_FLOOR);
    expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }
  // It navigates this tab to the app's details page (whatever the stubbed app then draws there).
  await back.click();
  await expect.poll(() => new URL(page.url()).pathname).toBe(BACK);
  await ctx.close();
});

test("Share in the header makes the public link, shows it, and revokes it", async ({ browser }, testInfo) => {
  const server = artifactApi();
  const { ctx, page } = await operator(browser, testInfo, "live", server);
  await page.goto(O);
  const share = page.getByTestId("artifact-share");
  await expect(share).toHaveText("Share");
  const box = (await share.boundingBox())!;
  if (testInfo.project.name === "mobile") expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  // The artifact page's own dialog, over the artifact: nothing is shared before the check.
  await share.click();
  const dialog = page.getByTestId("artifact-share-dialog");
  await expect(dialog).toContainText("Share “Weekly build report” publicly?");
  const confirm = page.getByTestId("artifact-share-confirm");
  await expect(confirm).toBeDisabled();
  expect(server.calls).toEqual([]);
  await page.getByTestId("artifact-share-checked").check();
  await confirm.click();

  const link = page.getByTestId("artifact-link-dialog");
  await expect(link.getByTestId("artifact-public-url")).toHaveText(new URL(PUBLIC, page.url()).toString());
  expect(server.calls).toEqual([{ method: "POST", csrf: "csrf-1", body: { expires_at: null, header: true } }]);
  await page.keyboard.press("Escape");
  await expect(link).toHaveCount(0);
  await expect(share).toHaveText("Shared");
  await expect(share).toBeFocused();
  // Still the artifact, in the same tab, never reloaded away.
  await expect(page.frameLocator("[data-testid=artifact-frame]").locator("#h")).toHaveText("Weekly build report");

  await share.click();
  await link.getByTestId("artifact-revoke").click();
  await page.getByTestId("artifact-revoke-confirm").click();
  await expect(share).toHaveText("Share");
  expect(server.calls.map((c) => c.method)).toEqual(["POST", "DELETE"]);
  await ctx.close();
});

test("someone holding the view link but not signed in sees the artifact, no Share, no sign-in page", async ({ browser }, testInfo) => {
  const { ctx, page } = await operator(browser, testInfo);
  const refused = page.waitForResponse((r) => r.url().endsWith("/api/config"));
  await page.goto(O);
  expect((await refused).status()).toBe(401);
  await expect(page.frameLocator("[data-testid=artifact-frame]").locator("#h")).toHaveText("Weekly build report");
  await expect(page.getByTestId("artifact-share")).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe(O);
  await ctx.close();
});

test("an expired view says to open it again, under the header", async ({ browser }, testInfo) => {
  const { ctx, page } = await operator(browser, testInfo, "expired");
  await page.goto(O);
  await expect(page.getByTestId("artifact-unavailable")).toContainText("This view has expired");
  await expect(page.getByTestId("public-bar")).toBeVisible();
  await expect(page.getByTestId("artifact-frame")).toHaveCount(0);
  await ctx.close();
});

test("a tab says Sec-Fetch-Dest: document; a frame and an <img> of the same link do not", async ({ browser }, testInfo) => {
  // The server opens the viewer only for `document`; this is the browser half of that contract.
  // A context with NO routes: once any route is registered Playwright intercepts every request,
  // and an intercepted request never shows the Sec-Fetch-* headers the browser adds afterwards.
  // The preview server answers the link however it likes; only what the browser sent matters.
  const base = testInfo.project.use.baseURL!;
  const ctx = await browser.newContext({ baseURL: base });
  const page = await ctx.newPage();
  const LINK = new URL("/artifacts/5449-5592-2107-4372/", base).toString();
  const seen: string[] = [];
  ctx.on("requestfinished", async (req) => {
    if (req.url() !== LINK) return;
    seen.push((await req.allHeaders())["sec-fetch-dest"] ?? "none");
  });
  await page.goto("/");
  await page.setContent(`<iframe src="${LINK}"></iframe><img src="${LINK}">`);
  await expect.poll(() => [...seen].sort()).toEqual(["iframe", "image"]);
  await page.goto(LINK);
  await expect.poll(() => seen.length).toBe(3);
  expect(seen[2]).toBe("document");
  await ctx.close();
});
