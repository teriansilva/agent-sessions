import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { PY_STACK_AVAILABLE } from "./appmode";
import { HOOK_TIMEOUT_MS } from "./harness";
import { PASSWORD, USER, startApp, type App } from "./servedPages";

// #2614 L0: the UI language against the REAL app. The pages before sign-in and the app label
// themselves with the language in force (`<html lang>`); an instance at `auto` has the operator's
// signed-in app report what its browser resolved (the language unattended work uses), once; an
// explicit choice reports nothing; and the app keeps the instance's choice as its device cache.
// German ships (beta), so the German browser here resolves to German at `auto`, while an explicit
// `en` keeps it English. Named appmode-* so the appmode-e2e workflow runs it.

test.skip(!PY_STACK_AVAILABLE, "needs uv + the Python app");
test.describe.configure({ mode: "serial", timeout: 180_000 });

function seedPrefs(home: string, prefs: Record<string, unknown>): void {
  mkdirSync(join(home, ".config", "agent-sessions"), { recursive: true });
  writeFileSync(join(home, ".config", "agent-sessions", "prefs.json"), JSON.stringify(prefs));
}

async function signIn(page: Page, app: App): Promise<void> {
  await page.goto(`${app.base}/login`);
  // By field, not label: at `auto` a de-DE browser gets the sign-in page in German (#2614 L2).
  const form = page.locator('form:has(input[name="username"])');
  await form.locator('input[name="username"]').fill(USER);
  await form.locator('input[name="password"]').fill(PASSWORD);
  await form.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await expect(page.getByTestId("operator-menu")).toBeVisible();
}

const config = (page: Page) =>
  page.evaluate(
    async () =>
      (await (await fetch("/api/config")).json()) as {
        ui_language: string;
        ui_language_effective: string | null;
      },
  );

for (const seeded of ["auto", "en"] as const) {
  // What a de-DE browser gets: its own language at `auto`, the explicit choice otherwise.
  const expected = seeded === "auto" ? "de" : "en";
  test.describe(`an instance at ui_language=${seeded}`, () => {
    let app: App;
    test.use({ locale: "de-DE" });
    test.beforeAll(async () => {
      test.info().setTimeout(HOOK_TIMEOUT_MS);
      app = await startApp({
        env: (home) => (seedPrefs(home, { onboarded: true, ui_language: seeded }), {}),
      });
    });
    test.afterAll(async () => {
      await app?.stop();
    });

    test("labels its pages, and reports the browser's language only when automatic", async ({
      page,
    }) => {
      await page.goto(`${app.base}/login`);
      await expect(page.locator("html")).toHaveAttribute("lang", expected);
      await signIn(page, app);
      await expect(page.locator("html")).toHaveAttribute("lang", expected);
      await expect(page.evaluate(() => localStorage.getItem("tr-ui-language"))).resolves.toBe(seeded);
      if (seeded === "auto") {
        await expect.poll(async () => (await config(page)).ui_language_effective).toBe(expected);
      } else {
        await page.waitForLoadState("networkidle");
        expect(await config(page)).toMatchObject({ ui_language: "en", ui_language_effective: null });
      }
      // A reload reports nothing new: the server already has it.
      const reports: string[] = [];
      page.on("request", (r) => {
        if (r.url().endsWith("/api/prefs") && (r.postData() ?? "").includes("ui_language")) {
          reports.push(r.postData() ?? "");
        }
      });
      await page.reload();
      await expect(page.getByTestId("operator-menu")).toBeVisible();
      await page.waitForLoadState("networkidle");
      expect(reports).toEqual([]);
    });
  });
}

test.describe("the pseudo-locale switch the language sweep uses", () => {
  let app: App;
  test.beforeAll(async () => {
    test.info().setTimeout(HOOK_TIMEOUT_MS);
    app = await startApp({ env: (home) => (seedPrefs(home, { onboarded: true, ui_language: "en" }), {}) });
  });
  test.afterAll(async () => {
    await app?.stop();
  });

  test("boots the app in en-XA and keeps it there after the instance's language arrives", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("tr-pseudo-locale", "en-XA"));
    await signIn(page, app);
    await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
    await page.waitForLoadState("networkidle");
    await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
  });
});
