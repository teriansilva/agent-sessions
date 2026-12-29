/** The language sweep over a session shared by a paired instance, whose library copy L1 moved
 *  into catalogs (#2614): the remote pane on a Send grant with two turns and a command waiting on
 *  the owner, and the session list's "Shared with me" scope, on mobile 390 and desktop 1280 (the
 *  `federation` and `together` namespaces, beside the panes' own `peers`).
 *
 *  - In the `en-XA` pseudo-locale (every message bracketed, about 40 % longer) no copy reads plain
 *    English: what does is text no catalog holds. Data is ignored by pattern.
 *  - In `en-XA` and in German nothing is cut or spills out of its box.
 *
 *  The server is `shareFixture.ts`'s model, as `peer-together.spec.ts` drives it, read only. Not
 *  swept: the dialogs behind the pane's menu (Ask for access, Continue here, Leave) and the notes
 *  drawer, each a tap past the screen's first state. */
import { expect, test, type Page } from "@playwright/test";

import { NEW_SESSION_PATH } from "../src/lib/routes";
import { findOverflow, findUntranslated, usePseudoLocale } from "./i18nSweep";
import {
  CSRF,
  GONE,
  GRANT_A,
  RENDER_TURNS,
  openPane,
  setup,
  showShared,
  snapshot,
  type Json,
} from "./shareFixture";

const TURN = "aaaaaaaa-0000-4000-8000-000000000002";
const SUMMARY = "pytest tests/importer -q";
const OFFER = "Zm9vYmFy-_Zm9vYmFy-_Zm9vYmFy-_07";
const PENDING: Json[] = [
  { request_id: "req-7", turn_id: TURN, kind: "command", summary: SUMMARY, risk: null, choices: ["approve", "reject"], offer: OFFER },
];

async function instance(page: Page, lang: "en" | "de") {
  await setup(page, (f) => {
    f.remote[0] = { ...f.remote[0], level: "send" };
    f.pendingOf = (grant) => (grant === GRANT_A ? PENDING : null);
    f.onRead = (kind, grant) => {
      if (grant !== GRANT_A || (kind !== "snapshot" && kind !== "events")) return GONE;
      if (kind === "snapshot")
        return { json: snapshot(RENDER_TURNS, { revision: 5, event_cursor: 5, pending_requests: PENDING, owner_present: true }) };
      return { json: { link: "L".repeat(24), revision: 5, next_cursor: 5, events: [] } };
    };
  });
  // The fixture's config, in the language under test (registered last, so it wins).
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: CSRF,
        new_session_engines: ["codex-api"],
        terminal_backend: "ws",
        auth_mode: "single-user",
        default_project: "/home/u/proj",
        overview_expanded: [],
        projects_hidden: [],
        theme: "dark",
        ui_language: lang,
      },
    }),
  );
}

const escape = (s: string) => s.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const exactly = (s: string) => new RegExp(`^${escape(s)}$`);

/** What may show untranslated, and why:
 *  - the shared sessions' titles, their turns' questions and answers, attachment names and tool
 *    summaries, and the command waiting on the owner: the agents' and the operators' own words;
 *  - the paired instances' names, as their operators named them;
 *  - a date, the browser's own short format (L2). */
const DATA = [
  ...RENDER_TURNS.flatMap((t) => {
    const turn = t as { text?: string; reply?: string; attachments?: { name: string }[]; tools?: { name: string; summary: string }[] };
    return [turn.text ?? "", turn.reply ?? "", ...(turn.attachments ?? []).map((a) => a.name), ...(turn.tools ?? []).flatMap((x) => [x.name, x.summary])];
  })
    .filter(Boolean)
    .map(exactly),
  ...["Tune the render queue", "Color pipeline notes", "Field recording index", SUMMARY].map(exactly),
  /^(?:gpu-box|render-box|laptop|old-desktop)(?:'s operator)?$/,
  /^\d{1,2} [A-Z][a-z]{2}(?: \d{4})?$/,
  /^\d{1,2}:\d{2}$/,
];

interface Screen {
  name: string;
  root: string;
  open: (page: Page) => Promise<void>;
}

const SCREENS: Screen[] = [
  {
    name: "the remote pane on a Send grant with a decision waiting",
    root: '[data-testid="remote-pane"]',
    open: async (page) => {
      const pane = await openPane(page);
      await expect(pane.locator("[data-turn]")).toHaveCount(2);
      await expect(pane.getByTestId("peer-decision")).toBeVisible();
      await expect(pane.getByTestId("remote-composer")).toBeVisible();
    },
  },
  {
    name: "the session list's Shared with me",
    // The list itself: the sidebar's scope tabs above it are the session list's own sweep's.
    root: '[data-testid="shared-list"]',
    open: async (page) => {
      await page.goto(NEW_SESSION_PATH);
      await showShared(page);
      await expect(page.getByText("Tune the render queue").first()).toBeVisible();
    },
  },
];

for (const screen of SCREENS) {
  test(`${screen.name}: in en-XA every message comes from a catalog and nothing is cut`, async ({ page }) => {
    await usePseudoLocale(page);
    await instance(page, "en");
    await screen.open(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
    await page.waitForTimeout(500);
    expect(await findUntranslated(page, screen.root, DATA), "plain English on screen").toEqual([]);
    expect(await findOverflow(page, screen.root), "cut or spilling text").toEqual([]);
  });

  test(`${screen.name}: in German nothing is cut`, async ({ page }) => {
    await instance(page, "de");
    await screen.open(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await page.waitForTimeout(500);
    expect(await findOverflow(page, screen.root), "cut or spilling text").toEqual([]);
  });
}
