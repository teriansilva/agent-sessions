/** The language sweep over the file panel, which L1's third extraction moved into catalogs (#2614,
 *  #2814), on mobile 390 and desktop 1280: a terminal session's Files tab, a file open in the
 *  viewer, and the Git tab with a conflict, staged, changed and untracked files.
 *
 *  - In the `en-XA` pseudo-locale (every message bracketed, about 40 % longer) no copy reads plain
 *    English: what does is text no catalog holds. The session's data (file names, paths, the
 *    branch, the file's content) is ignored by pattern.
 *  - In `en-XA` and in German nothing is cut or spills out of its box.
 *
 *  The server is mocked; the terminal's socket is a stub that opens and stays quiet. */
import { expect, test, type Page } from "@playwright/test";

import { findOverflow, findUntranslated, usePseudoLocale } from "./i18nSweep";
import { mockNightjarShell } from "./nightjarShell";

const FAKE_WS = `
window.WebSocket = class {
  constructor(url) { this.url = url; this.readyState = 0; this.binaryType = "arraybuffer";
    setTimeout(() => { this.readyState = 1; this.onopen && this.onopen(); }, 20);
  }
  send() {} close() { this.readyState = 3; this.onclose && this.onclose({ code: 1000 }); }
};
`;

const NOW = Math.floor(Date.now() / 1000);
const UUID = "a1000000-1111-2222-3333-444444444444";
const CWD = "/home/u/invoicing";
const PROJECT = { kind: "project", id: "p-a", name: "invoicing", color: "#4aa3ff" };
const STATUS = {
  repo: CWD,
  branch: "feature/export",
  upstream: "origin/feature/export",
  ahead: 2,
  behind: 1,
  truncated: false,
  entries: [
    { path: "src/merge.py", index: "U", worktree: "U", kind: "unmerged", oid: null },
    { path: "src/files.py", index: "M", worktree: ".", kind: "staged", oid: "aaa" },
    { path: "web/src/Export.tsx", index: ".", worktree: "M", kind: "changed", oid: "bbb" },
    { path: "notes/new.md", index: "?", worktree: "?", kind: "untracked", oid: null },
  ],
};

/** What the sweep may show untranslated, and why: the session's data (its title, project, folder,
 *  file and folder names, the branch and its upstream, the open file's content) and the agent's
 *  name and badge (`cl`), from its manifest; the `esc` key cap; a row's age, from `lib/time`,
 *  which moves with the `lib` batch; a file's size ("4.0 KB"), from `fmtBytes`, a formatter the
 *  formatting PR moves. */
const DATA = [
  /^Export the invoices$/,
  /^invoicing$/,
  /^\/home\//,
  /^(~?\/)?[\w./-]*invoicing[\w./-]*$/,
  /^~?\/?(src|web|notes|README\.md|merge\.py|files\.py|Export\.tsx|new\.md)\/?$/,
  /^web\/src$/,
  /^(src|web\/src|notes)\/(merge\.py|files\.py|Export\.tsx|new\.md)$/,
  /^(origin\/)?feature\/export$/,
  /^# Invoices$|^Export them monthly\.$|^Invoices$/,
  /^Claude( Code)?$/,
  /^claude$/,
  /^cl$/,
  /^esc$/,
  /^\d+ (seconds?|mins?|minutes?|hours?|days?|weeks?|months?|years?) ago$/,
  /^[\d.]+ ?(B|KB|MB|kB|KiB)$/,
];

async function instance(page: Page, lang: "en" | "de") {
  await mockNightjarShell(page);
  await page.addInitScript(FAKE_WS);
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        auth_mode: "none",
        username: null,
        terminal_backend: "ws",
        pulse: { configured: true },
        new_session_engines: ["claude"],
        onboarded: true,
        hq_contact: "romania-woman",
        hq_contact_rev: 1,
        ui_language: lang,
      },
    }),
  );
  const session = {
    id: `claude:${UUID}`,
    engine: "claude",
    uuid: UUID,
    short_uuid: "a1",
    cwd: CWD,
    project: PROJECT,
    last_mtime: NOW - 120,
    first_user_message: "",
    title: "Export the invoices",
    sticky: false,
    archived: false,
    mission: null,
    cluster: null,
  };
  await page.route(/\/api\/sessions(\?.*)?$/, (r) =>
    r.fulfill({
      json: {
        sessions: [session],
        next_offset: null,
        total: 1,
        live_total: 0,
        facets: { projects: [{ ...PROJECT, count: 1 }], engines: [{ engine: "claude", count: 1 }] },
      },
    }),
  );
  await page.route("**/api/files/capabilities", (r) => r.fulfill({ json: { ok: true, reason: "" } }));
  await page.route("**/api/files/list**", (r) =>
    r.fulfill({
      json: {
        path: CWD,
        parent: "/home/u",
        root: "/home/u",
        total: 3,
        complete: true,
        truncated: false,
        entries: [
          { name: "src", path: `${CWD}/src`, kind: "dir", size: 4096, mtime: NOW },
          { name: "notes", path: `${CWD}/notes`, kind: "dir", size: 4096, mtime: NOW },
          { name: "README.md", path: `${CWD}/README.md`, kind: "file", size: 4096, mtime: NOW },
        ],
      },
    }),
  );
  await page.route("**/api/files/read**", (r) =>
    r.fulfill({
      json: {
        path: `${CWD}/README.md`,
        size: 34,
        binary: false,
        content: "# Invoices\n\nExport them monthly.\n",
        truncated: false,
        sha256: "0".repeat(64),
      },
    }),
  );
  await page.route("**/api/git/status**", (r) => r.fulfill({ json: STATUS }));
  await page.route("**/api/git/branches**", (r) =>
    r.fulfill({ json: { repo: CWD, current: "feature/export", local: ["feature/export", "main"], remote: ["origin/main"] } }),
  );
  await page.route("**/api/git/push-target**", (r) =>
    r.fulfill({
      json: {
        ok: true,
        reason: null,
        branch: "feature/export",
        remote: "origin",
        target: "origin/feature/export",
        expect: "x",
        candidates: ["origin"],
        set_upstream: false,
      },
    }),
  );
  await page.route("**/api/git/diff**", (r) =>
    r.fulfill({
      json: { path: "x", repo: CWD, diff: "@@ -1 +1 @@\n-a\n+b", added: 1, removed: 1, truncated: false, binary: false, too_large: false, conflict: false },
    }),
  );
}

/** The Files toggle: a chip, the overflow menu, or (≤ 800 px) the one Actions menu. By marker, so it
 *  works whatever the language. */
async function openFiles(page: Page) {
  const chip = page.locator("[data-head-action='files']");
  const collapsed = page.getByTestId("head-actions-menu");
  await expect(chip.or(collapsed).first()).toBeVisible();
  if (await chip.isVisible()) await chip.click();
  else {
    if (await collapsed.isVisible()) await collapsed.click();
    else await page.locator("button[data-head-more]").first().click();
    await page.locator("[data-head-menu-item='files']").click();
  }
  await expect(page.locator("[data-file-panel]")).toBeVisible();
}

const tab = (page: Page, index: number) => page.locator("[data-file-panel] [role='tab']").nth(index);

const SCREENS: { name: string; open: (page: Page) => Promise<void> }[] = [
  {
    name: "the Files tab",
    open: async (page) => {
      await openFiles(page);
      await expect(page.locator("[data-file-panel]").getByText("README.md")).toBeVisible();
    },
  },
  {
    name: "a file in the viewer",
    open: async (page) => {
      await openFiles(page);
      await page.locator("[data-file-panel]").getByText("README.md").click();
      await expect(page.getByText("Export them monthly.").first()).toBeVisible();
    },
  },
  {
    name: "the Git tab",
    open: async (page) => {
      await openFiles(page);
      await tab(page, 1).click();
      await expect(page.locator("[data-git-tab]")).toBeVisible();
      await expect(page.locator("[data-file-panel]")).toContainText("feature/export");
    },
  },
];

for (const screen of SCREENS) {
  test(`${screen.name}: in en-XA every message comes from a catalog and nothing is cut`, async ({ page }) => {
    await usePseudoLocale(page);
    await instance(page, "en");
    await page.goto(`/s/claude/${UUID}`);
    await expect(page.locator(".xterm")).toBeVisible();
    await screen.open(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
    await page.waitForTimeout(500);
    expect(await findUntranslated(page, "body", DATA), "plain English on screen").toEqual([]);
    expect(await findOverflow(page), "cut or spilling text").toEqual([]);
  });

  test(`${screen.name}: in German nothing is cut`, async ({ page }) => {
    await instance(page, "de");
    await page.goto(`/s/claude/${UUID}`);
    await expect(page.locator(".xterm")).toBeVisible();
    await screen.open(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await page.waitForTimeout(500);
    expect(await findOverflow(page), "cut or spilling text").toEqual([]);
  });
}
