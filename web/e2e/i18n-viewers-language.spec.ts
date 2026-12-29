import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { expect, test, type Page, type Request, type Route } from "@playwright/test";
import { findOverflow } from "./i18nSweep";

// #2614 L1: the public viewers speak the VISITOR's language, in a real browser, mobile and desktop.
//
// `share.html` (/p/<token>), `reply.html` (/r/<id>) and `artifact.html` (/artifacts/p/<id>/) read
// the language from `navigator.languages` only (src/lib/i18n/viewer.ts), which Playwright's
// `locale` sets. English renders at once; a German browser fetches the German public catalogs from
// `/assets/i18n/de/<ns>-<hash>.json` (the built files `vite preview` serves from dist/), without
// credentials or a referrer, lays them over English and marks `<html lang="de">`. The operator's
// stored language (`tr-ui-language` in this origin's localStorage) and the admin cookie never
// choose it, and the unlock (the token leaving the address bar) never waits for a catalog.
//
// The server is mocked as e2e/share-viewer-phases.spec.ts, e2e/reply-share.spec.ts and
// e2e/public-artifact.spec.ts mock it; every operator route answers a loud 599.

/** Where the built catalogs are served (`catalogPlugin.LANGUAGE_CHUNK_DIR`). */
const CATALOGS = "**/assets/i18n/**";
const CATALOG_PATH = /^\/assets\/i18n\/([a-z]{2}(?:-[A-Z]{2})?)\/([A-Za-z]+)-[0-9a-f]{10}\.json$/;
const PUBLIC_NAMESPACES = JSON.parse(
  readFileSync(resolve(process.cwd(), "src/lib/i18n/publicNamespaces.json"), "utf8"),
) as string[];
/** The operator app's device cache of its language (`languageStore.ts`), on this same origin. */
const OPERATOR_LANGUAGE_KEY = "tr-ui-language";
/** The admin session cookie (`auth._SESSION_COOKIE`), path `/`. */
const ADMIN_COOKIE = "agent_sessions";
/** Where the viewer moves the address bar once the token is traded (`publicApi.VIEWER_PATH`). */
const VIEWER_PATH_RE = /\/p\/$/;

const TOKEN = "tok" + "x".repeat(40);
const CSRF = "visitor-csrf";
const TITLE = "Fix the auth redirect loop";
const PASSWORD = "correct horse";

/** Every request this page makes for a language catalog, in order. */
function catalogRequests(page: Page): Request[] {
  const seen: Request[] = [];
  page.on("request", (req) => {
    if (new URL(req.url()).pathname.startsWith("/assets/i18n/")) seen.push(req);
  });
  return seen;
}

async function noOverflow(page: Page, root: string): Promise<void> {
  expect(await findOverflow(page, root)).toEqual([]);
}

// ---------------------------------------------------------------------------------------------
// The share viewer's server: unlock (optionally behind a password), the share, its snapshot, the
// name step. One link per page.

interface Link {
  mode: "view" | "send";
  password?: string;
}

function snapshot(mode: Link["mode"]) {
  return {
    link: "L1",
    revision: 3,
    event_cursor: 3,
    state: "idle",
    active_turn: null,
    model: "gpt-5-codex",
    turns: [
      {
        turn_id: "t1",
        state: "completed",
        delivery: null,
        text: "Login bounces between /login and / after the cookie refresh. Find out why.",
        text_truncated: false,
        reply: "The refresh middleware re-issues the cookie with `Path=/api`, so the SPA shell never sees it.",
        reply_ts: 1_800_000_000,
        reply_truncated: false,
        attachments: [],
        tools: [{ name: "read", outcome: "ok", summary: "src/auth/middleware.py · 212 lines" }],
        tools_truncated: false,
        author: null,
        mine: false,
      },
    ],
    omitted_turns: 0,
    pending_requests: [],
    read_only: false,
    images: true,
    can_send: mode === "send",
    mission_held: false,
    background: false,
  };
}

async function openShare(page: Page, link: Link): Promise<{ names: string[] }> {
  let unlocked = false;
  let name: string | null = null;
  const names: string[] = [];
  const view = () => ({
    link: "L1",
    kind: "api",
    mode: link.mode,
    title: TITLE,
    expires_at: null,
    name,
    name_required: link.mode === "send" && !name,
  });
  // The page the server answers at /p/<token> and /p/ (`routes/shares.share_viewer`).
  await page.route(/\/p\/[A-Za-z0-9_-]*$/, async (r) => {
    const response = await r.fetch({ url: new URL("/share.html", r.request().url()).toString() });
    await r.fulfill({ response });
  });
  await page.route("**/api/**", (r) => r.fulfill({ status: 599, json: { detail: "operator route from the viewer" } }));
  await page.route(/\/api\/public\/.*/, (r: Route) => {
    const req = r.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/public/unlock") {
      const body = req.postDataJSON() as { token?: string; password?: string };
      if (body.token !== TOKEN) return r.fulfill({ status: 404, json: { detail: "link unavailable" } });
      if (link.password && body.password !== link.password) {
        return r.fulfill({
          status: 401,
          json: body.password ? { password_required: true, tries_left: 4 } : { password_required: true },
        });
      }
      unlocked = true;
      return r.fulfill({ json: { share: view(), csrf: CSRF } });
    }
    if (!unlocked) return r.fulfill({ status: 401, json: { detail: "unlock this link first" } });
    if (path === "/api/public/share") return r.fulfill({ json: { share: view(), csrf: CSRF } });
    if (path === "/api/public/session") return r.fulfill({ json: snapshot(link.mode) });
    if (path === "/api/public/events") return r.fulfill({ json: { link: "L1", revision: 3, next_cursor: 3, events: [] } });
    if (path === "/api/public/name") {
      if (req.headers()["x-csrf-token"] !== CSRF) return r.fulfill({ status: 403, json: { detail: "bad csrf" } });
      name = (req.postDataJSON() as { name: string }).name;
      names.push(name);
      return r.fulfill({ json: { share: view() } });
    }
    return r.fulfill({ status: 404, json: {} });
  });
  await page.goto(`/p/${TOKEN}`);
  return { names };
}

// ---------------------------------------------------------------------------------------------
// The reply viewer's server: the real sealed envelopes the Python side writes.

const FX = JSON.parse(readFileSync(resolve(process.cwd(), "src/reply/fixtures/envelopes.json"), "utf8")) as {
  cases: { name: string; envelope: { id: string }; key: string; password?: string }[];
};
const PLAIN = FX.cases.find((c) => !c.password)!;
const LOCKED = FX.cases.find((c) => c.password)!;

async function openReply(page: Page, c: (typeof FX.cases)[number]): Promise<void> {
  await page.route(/\/r\/[A-Za-z0-9_-]*$/, async (r) => {
    const response = await r.fetch({ url: new URL("/reply.html", r.request().url()).toString() });
    await r.fulfill({ response });
  });
  await page.route("**/api/**", (r) => r.fulfill({ status: 599, json: { detail: "a route the viewer must not call" } }));
  await page.route(/\/api\/public\/reply\/[A-Za-z0-9_-]+$/, (r) => r.fulfill({ json: c.envelope }));
  await page.goto(`/r/${c.envelope.id}#k=${c.key}`);
}

// ---------------------------------------------------------------------------------------------
// The artifact viewer's server: `artifact.html` at /artifacts/p/<id>/, its `~meta` and `~/`.

const ARTIFACT_ID = "Ar7fQ2xAAAAAAAAAAAAAAA";
const ARTIFACT = `/artifacts/p/${ARTIFACT_ID}/`;

async function openArtifact(page: Page, meta: "live" | "gone"): Promise<void> {
  await page.route("**/api/**", (r) => r.fulfill({ status: 599, json: { detail: "a route the viewer must not call" } }));
  await page.route((u) => u.pathname === ARTIFACT, async (r) => {
    const response = await r.fetch({ url: new URL("/artifact.html", r.request().url()).toString() });
    await r.fulfill({ response });
  });
  await page.route((u) => u.pathname === `${ARTIFACT}~meta`, (r) =>
    meta === "live"
      ? r.fulfill({ json: { title: "Q4 latency report", kind: "site", updated_at: Date.now() / 1000 - 7200 } })
      : r.fulfill({ status: 404, json: { detail: "Not Found" } }),
  );
  await page.route((u) => u.pathname === `${ARTIFACT}~/`, (r) =>
    r.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><h1 id=h>Q4 latency report</h1>" }),
  );
  await page.goto(ARTIFACT);
}

// ---------------------------------------------------------------------------------------------

test.describe("a German browser", () => {
  test.use({ locale: "de-DE" });

  test("share viewer, a view link: German, lang=de, nothing cut", async ({ page }) => {
    await openShare(page, { mode: "view" });
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await expect(page.getByTestId("share-transcript")).toContainText("Find out why.");
    await expect(page.getByTestId("share-view-only")).toContainText("Du kannst diese Unterhaltung verfolgen");
    await expect(page.locator("header").first()).toContainText("NUR ANSEHEN"); // publicPage.format.viewOnly
    await expect(page.getByText("INAKTIV", { exact: true })).toBeVisible(); // shareViewer.api.idle
    await noOverflow(page, "[data-testid=share-viewer]");
  });

  test("share viewer, a send link through the name step: German, lang=de, nothing cut", async ({ page }) => {
    const { names } = await openShare(page, { mode: "send" });
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    const guest = page.getByTestId("share-guest-bar");
    await expect(guest).toContainText("Du schaust als Gast zu");
    await expect(page.locator("header").first()).toContainText("KANN NACHRICHTEN SENDEN");
    await noOverflow(page, "[data-testid=share-viewer]");

    await page.getByRole("button", { name: "Beitreten und schreiben" }).click();
    const nameForm = page.getByTestId("share-name-form");
    await expect(nameForm).toContainText("Wer schreibt?");
    await expect(nameForm).toContainText("keine bestätigte Identität");
    await noOverflow(page, "[data-testid=share-name-form-dialog]");
    await nameForm.getByLabel("Dein Name").fill("Alex");
    await nameForm.getByRole("button", { name: "Weiter" }).click();

    const composer = page.getByTestId("share-composer");
    await expect(composer.getByLabel("Nachricht an den Agenten")).toBeFocused();
    await expect(composer).toContainText("Du sendest als Alex");
    await expect(composer.getByRole("button", { name: "Senden", exact: true })).toBeVisible();
    expect(names).toEqual(["Alex"]);
    await noOverflow(page, "[data-testid=share-viewer]");
  });

  test("reply viewer: the open reply in German, lang=de, nothing cut", async ({ page }) => {
    await openReply(page, PLAIN);
    const viewer = page.getByTestId("reply-viewer");
    await expect(page.getByTestId("reply-open")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await expect(viewer).toContainText("Geteilte Antwort"); // replyViewer.title
    await expect(viewer).toContainText("NUR LESEN"); // replyViewer.chip.readOnly
    await expect(page.getByTestId("reply-tools-hidden")).toHaveText("4 Befehle & Tools verborgen");
    await noOverflow(page, "[data-testid=reply-viewer]");
  });

  test("reply viewer: a password link asks in German", async ({ page }) => {
    await openReply(page, LOCKED);
    const gate = page.getByTestId("reply-password-gate");
    await expect(gate).toContainText("Jemand hat eine Antwort mit dir geteilt");
    await expect(gate.getByLabel("Passwort")).toBeVisible();
    await expect(gate.getByRole("button", { name: "Antwort öffnen" })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await noOverflow(page, "[data-testid=reply-viewer]");
  });

  test("artifact viewer: the header in German, lang=de, nothing cut", async ({ page }) => {
    await openArtifact(page, "live");
    const bar = page.getByTestId("public-bar");
    await expect(bar).toContainText("Q4 latency report");
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await expect(bar).toContainText("WEBSITE"); // artifactViewer.chip.site
    await expect(page.getByRole("button", { name: "Kopfzeile einklappen" })).toBeVisible(); // publicPage.bar.collapse
    await expect(page.frameLocator("[data-testid=artifact-frame]").locator("#h")).toHaveText("Q4 latency report");
    await noOverflow(page, "[data-testid=artifact-viewer]");
  });

  test("artifact viewer: a revoked link says so in German", async ({ page }) => {
    await openArtifact(page, "gone");
    const gone = page.getByTestId("artifact-unavailable");
    await expect(gone).toContainText("Dieser Link funktioniert nicht mehr");
    await expect(gone).toContainText("Link nicht verfügbar");
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await noOverflow(page, "[data-testid=artifact-viewer]");
  });

  test("catalog requests: public namespaces only, no cookie, no referrer, even with cookies on the origin", async ({
    page,
    baseURL,
  }) => {
    await page.context().addCookies([
      { name: ADMIN_COOKIE, value: "operator-session-value", url: baseURL!, httpOnly: true, sameSite: "Lax" },
      { name: "visitor_pref", value: "kept-on-origin", url: baseURL!, sameSite: "Lax" },
    ]);
    const assets: Request[] = [];
    page.on("request", (req) => {
      if (new URL(req.url()).pathname.startsWith("/assets/")) assets.push(req);
    });
    await openShare(page, { mode: "send" });
    await expect(page.getByTestId("share-guest-bar")).toContainText("Du schaust als Gast zu");
    await expect(page.locator("html")).toHaveAttribute("lang", "de");

    const catalogs = assets.filter((r) => new URL(r.url()).pathname.startsWith("/assets/i18n/"));
    const loaded: string[] = [];
    for (const req of catalogs) {
      const m = CATALOG_PATH.exec(new URL(req.url()).pathname);
      expect(m, req.url()).not.toBeNull();
      const [, lang, ns] = m!;
      expect(lang).toBe("de");
      expect(PUBLIC_NAMESPACES).toContain(ns);
      loaded.push(ns);
      const headers = await req.allHeaders();
      expect(headers["cookie"], req.url()).toBeUndefined();
      expect(headers["referer"], req.url()).toBeUndefined();
    }
    // What share.html's entry asks for, each once.
    expect(loaded.sort()).toEqual(["publicPage", "shareViewer"]);

    // The control: the page's own same-origin assets DO carry the origin's cookies, so the absence
    // above is the catalog fetch's `credentials: "omit"`, not a cookie the browser never had.
    const code = assets.filter((r) => !new URL(r.url()).pathname.startsWith("/assets/i18n/"));
    expect(code.length).toBeGreaterThan(0);
    const withCookie = await Promise.all(code.map(async (r) => (await r.allHeaders())["cookie"] ?? ""));
    expect(withCookie.some((c) => c.includes(`${ADMIN_COOKIE}=`))).toBe(true);
  });

  test("a password link: the German gate, and the token leaves the address bar after unlock", async ({ page }) => {
    await openShare(page, { mode: "view", password: PASSWORD });
    const gate = page.getByTestId("share-password-gate");
    await expect(gate.getByRole("button", { name: "Sitzung öffnen" })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await expect(page).toHaveURL(new RegExp(`/p/${TOKEN}$`));
    await noOverflow(page, "[data-testid=share-viewer]");
    await gate.getByLabel("Passwort").fill(PASSWORD);
    await gate.getByRole("button", { name: "Sitzung öffnen" }).click();
    await expect(page.getByTestId("share-transcript")).toContainText("Find out why.");
    await expect(page).toHaveURL(VIEWER_PATH_RE);
    await expect(page.getByTestId("share-view-only")).toContainText("Du kannst diese Unterhaltung verfolgen");
  });

  test("the unlock never waits for a catalog: the token leaves while German is still loading", async ({ page }) => {
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    await page.route(CATALOGS, async (r) => {
      await held;
      await r.continue();
    });
    const catalogs = catalogRequests(page);
    await openShare(page, { mode: "view" });
    // Open, in English, with the token gone, while every German catalog is still held.
    await expect(page.getByTestId("share-transcript")).toContainText("Find out why.");
    await expect(page).toHaveURL(VIEWER_PATH_RE);
    await expect(page.getByTestId("share-view-only")).toContainText("You can watch this conversation");
    expect(catalogs.length).toBeGreaterThan(0);
    release();
    await expect(page.getByTestId("share-view-only")).toContainText("Du kannst diese Unterhaltung verfolgen");
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await expect(page).toHaveURL(VIEWER_PATH_RE);
  });
});

test.describe("an English browser where the operator's app stored German", () => {
  test.use({ locale: "en-US" });

  test("the share viewer stays English and fetches no catalog", async ({ page, baseURL }) => {
    await page.addInitScript((key) => localStorage.setItem(key, "de"), OPERATOR_LANGUAGE_KEY);
    await page.context().addCookies([
      { name: ADMIN_COOKIE, value: "operator-session-value", url: baseURL!, httpOnly: true, sameSite: "Lax" },
    ]);
    const catalogs = catalogRequests(page);
    await openShare(page, { mode: "view" });
    await expect(page.getByTestId("share-transcript")).toContainText("Find out why.");
    await expect(page.getByTestId("share-view-only")).toContainText("You can watch this conversation");
    await expect(page.locator("header").first()).toContainText("VIEW ONLY");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    // The operator's choice really is on this origin: the viewer just doesn't read it.
    expect(await page.evaluate((key) => localStorage.getItem(key), OPERATOR_LANGUAGE_KEY)).toBe("de");
    // A catalog would have been asked for at boot, before the unlock the transcript waited on.
    expect(catalogs.map((r) => r.url())).toEqual([]);
  });
});
