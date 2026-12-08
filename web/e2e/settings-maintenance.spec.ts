import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { settingsPath } from "../src/routes/settingsTabs";
import { mockRoster } from "./roster";
import { TOUCH_FLOOR } from "./touchTarget";

// #993 increment 1: Settings → Maintenance gains "Archive old missions" and "Prune". The network
// is mocked so the page renders without a backend; every assertion is on what a real browser
// lays out and dispatches — dry-run counts, the confirm naming its side effects, the result
// lines, the empty / error / busy states, recovery once a job ends, a category that could not be
// measured, and the ≥44 px hit area of every new action button.

// #1042: the schedule as a fresh install reports it — off, never run.
const SCHEDULE_OFF = {
  enabled: false,
  interval_hours: 24,
  categories: ["stale_sockets"],
  compact: false,
  mission_archive_days: null,
  session_archive_days: null,
  consented_at: null,
  consent_valid: false,
  last_run: null,
  error: null,
  loop_enabled: true,
  effective_enabled: false,
  next_due: null,
  scheduler_error: null,
};
const PRUNE_INFO = {
  categories: {
    stale_sockets: { items: 159, bytes: 38912 },
    archived_scrollback: { items: 312, bytes: 188743680 },
    native_worker_state: { items: 204, bytes: 1782579 },
  },
  runner: null,
  schedule: SCHEDULE_OFF,
};
const COMPACT_INFO = {
  compact: {
    available: true,
    db_bytes: 12 * 1024 ** 3,
    wal_bytes: 0,
    reclaimable_bytes: 3 * 1024 ** 3,
    holders: { pids: [], unknown: false },
    blockers: [] as { code: string; detail: string }[],
    disk: {
      shared_filesystem: true,
      database_required: 36 * 1024 ** 3,
      database_free: 246 * 1024 ** 3,
      temp_required: 0,
      temp_free: 246 * 1024 ** 3,
    },
  },
  job: null,
  runner: null,
};
const MISSIONS_INFO = {
  eligible: 9,
  sessions: 23,
  live_sessions: 5,
  unresolved: ["m-unresolved"],
  runner: null,
};

async function baseMocks(page: Page) {
  await page.route("**/api/maintenance/compact**", (r) => r.fulfill({ json: COMPACT_INFO }));
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        new_session_engines: [],
        terminal_backend: "ws",
        auth_mode: "none",
        overview_expanded: [],
        projects_hidden: [],
        onboarded: true,
      },
    }),
  );
  await page.route(/\/api\/folders(\?.*)?$/, (r) => r.fulfill({ json: { folders: [] } }));
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/engines", (r) => r.fulfill({ json: { engines: [] } }));
  await page.route("**/api/projects**", (r) => r.fulfill({ json: { projects: [] } }));
  await page.route("**/api/sessions**", (r) =>
    r.fulfill({
      json: { sessions: [], next_offset: null, total: 0, facets: { projects: [], engines: [] } },
    }),
  );
  await page.route("**/api/scrollback", (r) => r.fulfill({ json: { bytes: 0, files: 0 } }));
}

type Handler = (route: Route) => Promise<void> | void;

async function maintenanceMocks(
  page: Page,
  opts: {
    pruneGet?: Handler;
    prunePost?: Handler;
    missionsGet?: Handler;
    missionsPost?: Handler;
  } = {},
) {
  await page.route("**/api/maintenance/prune", async (route) => {
    const post = route.request().method() === "POST";
    const h = post ? opts.prunePost : opts.pruneGet;
    if (h) return h(route);
    return route.fulfill({ json: PRUNE_INFO });
  });
  await page.route(/\/api\/missions\/archive-older(\?.*)?$/, async (route) => {
    const post = route.request().method() === "POST";
    const h = post ? opts.missionsPost : opts.missionsGet;
    if (h) return h(route);
    return route.fulfill({ json: MISSIONS_INFO });
  });
}

const card = (page: Page, heading: string) =>
  page.locator("section", { has: page.getByRole("heading", { name: heading, exact: true }) });

async function expectHitArea(scope: Page | Locator, name: RegExp) {
  const box = await scope.getByRole("button", { name }).boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
}

test.beforeEach(async ({ page }) => {
  await baseMocks(page);
});

test("dry-run counts render and both confirms name their side effects (#993)", async ({
  page,
}) => {
  let prunedWith: unknown = null;
  let archivedWith: unknown = null;
  await maintenanceMocks(page, {
    prunePost: async (route) => {
      prunedWith = route.request().postDataJSON();
      await route.fulfill({
        json: {
          removed: 157,
          bytes_freed: 38400,
          skipped: [
            { category: "stale_sockets", reason: "a live session holds its lock", count: 2 },
          ],
          failed: [
            {
              category: "archived_scrollback",
              item: "claude:abc",
              reason: "PermissionError: Permission denied",
            },
          ],
          failed_total: 1,
        },
      });
    },
    missionsPost: async (route) => {
      archivedWith = route.request().postDataJSON();
      await route.fulfill({
        json: {
          archived: 8,
          sessions_archived: 22,
          terminals_stopped: 5,
          skipped: [
            { mission_id: "m-unresolved", reason: "mission m-unresolved has an unresolved turn" },
          ],
          failed: [{ mission_id: "m-2", session_key: "claude:abc", reason: "background agent" }],
        },
      });
    },
  });
  await mockRoster(page); // the manifest-generated roster (#853 P4)
  await page.goto(settingsPath("maintenance"));
  const prune = card(page, "Prune");

  await expect(page.getByTestId("prune-count-stale_sockets")).toHaveText("159 · 38 KB");
  await expect(page.getByTestId("prune-count-archived_scrollback")).toHaveText("312 · 180 MB");
  await expectHitArea(prune, /prune selected \(1\)/i);
  await prune.getByRole("button", { name: /prune selected \(1\)/i }).click();
  await expect(page.getByText(/permanently remove 159 items/i)).toBeVisible();
  await expect(page.getByText(/session history is not touched/i)).toBeVisible();
  await expectHitArea(prune, /confirm prune/i);
  await prune.getByRole("button", { name: /confirm prune/i }).click();
  await expect(page.getByText(/removed 157 items/i)).toBeVisible();
  await expect(
    page.getByText(/skipped 2 \(stale terminal sockets\): a live session holds its lock/i),
  ).toBeVisible();
  await expect(page.getByText(/couldn’t remove claude:abc/i)).toBeVisible();
  expect(prunedWith).toEqual({ categories: ["stale_sockets"] });

  const missions = card(page, "Archive old missions");
  await expectHitArea(missions, /archive old missions \(9\)/i);
  await missions.getByRole("button", { name: /archive old missions \(9\)/i }).click();
  await expect(
    missions.getByText(/5 live terminals will be stopped; transcripts are kept/i),
  ).toBeVisible();
  await expect(
    missions.getByText(/1 mission with an unresolved turn will be skipped/i),
  ).toBeVisible();
  await expectHitArea(missions, /confirm mission archive/i);
  await missions.getByRole("button", { name: /confirm mission archive/i }).click();
  await expect(
    missions.getByText(/archived 8 missions and 22 of their sessions; stopped 5 live terminals/i),
  ).toBeVisible();
  await expect(missions.getByText(/skipped mission m-unresolved/i)).toBeVisible();
  await expect(missions.getByText(/session claude:abc was not archived/i)).toBeVisible();
  expect(archivedWith).toEqual({ older_than_days: 30 });
});

test("empty states disable the actions (#993)", async ({ page }) => {
  await maintenanceMocks(page, {
    pruneGet: (route) =>
      route.fulfill({
        json: {
          categories: {
            stale_sockets: { items: 0, bytes: 0 },
            archived_scrollback: { items: 0, bytes: 0 },
            native_worker_state: { items: 0, bytes: 0 },
          },
          runner: null,
        },
      }),
    missionsGet: (route) =>
      route.fulfill({
        json: { eligible: 0, sessions: 0, live_sessions: 0, unresolved: [], runner: null },
      }),
  });
  await mockRoster(page); // the manifest-generated roster (#853 P4)
  await page.goto(settingsPath("maintenance"));
  await expect(page.getByText("Nothing to prune right now.")).toBeVisible();
  await expect(page.getByRole("button", { name: /prune selected/i })).toBeDisabled();
  await expect(page.getByText(/no finished missions older than 30 days/i)).toBeVisible();
  await expect(page.getByRole("button", { name: /archive old missions \(0\)/i })).toBeDisabled();
});

test("a failed dry run shows an error with Retry, and nothing runs (#993)", async ({ page }) => {
  let pruneCalls = 0;
  await maintenanceMocks(page, {
    pruneGet: (route) => {
      pruneCalls += 1;
      return pruneCalls === 1
        ? route.fulfill({ status: 500, json: { detail: "boom" } })
        : route.fulfill({ json: PRUNE_INFO });
    },
    missionsGet: (route) => route.fulfill({ status: 500, json: { detail: "boom" } }),
  });
  await mockRoster(page); // the manifest-generated roster (#853 P4)
  await page.goto(settingsPath("maintenance"));
  await expect(page.getByText(/couldn’t measure the caches \(dry run failed\)/i)).toBeVisible();
  await expect(page.getByText(/couldn’t count missions \(dry run failed\)/i)).toBeVisible();
  const prune = card(page, "Prune");
  const refresh = prune.getByRole("button", { name: "Refresh the cache measurements" });
  const box = await refresh.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  await refresh.click();
  await expect(page.getByTestId("prune-count-stale_sockets")).toHaveText("159 · 38 KB");
});

test("a busy runner refuses with retry copy rather than queueing (#993)", async ({ page }) => {
  await maintenanceMocks(page, {
    prunePost: (route) =>
      route.fulfill({
        status: 409,
        json: {
          detail:
            "Another maintenance job is running — unavailable; retry when maintenance finishes.",
          busy: { job: "missions", started_at: 1 },
        },
      }),
    missionsGet: (route) =>
      route.fulfill({ json: { ...MISSIONS_INFO, runner: { job: "prune", started_at: 1 } } }),
  });
  await mockRoster(page); // the manifest-generated roster (#853 P4)
  await page.goto(settingsPath("maintenance"));
  const missions = card(page, "Archive old missions");
  await expect(
    missions.getByText(
      /a maintenance job is running \(prune\) — unavailable; retry when maintenance finishes/i,
    ),
  ).toBeVisible();
  await expect(
    missions.getByRole("button", { name: /archive old missions \(9\)/i }),
  ).toBeDisabled();

  const prune = card(page, "Prune");
  await prune.getByRole("button", { name: /prune selected \(1\)/i }).click();
  await prune.getByRole("button", { name: /confirm prune/i }).click();
  await expect(
    prune.getByText(
      /a maintenance job is running \(missions\) — unavailable; retry when maintenance finishes/i,
    ),
  ).toBeVisible();
});

test("the cards recover on their own once the running job ends (#993)", async ({ page }) => {
  // The first dry run sees another job; the next one does not. Nothing is remounted — the card
  // polls while busy and re-enables itself.
  let pruneCalls = 0;
  let missionCalls = 0;
  await maintenanceMocks(page, {
    pruneGet: (route) => {
      pruneCalls += 1;
      return route.fulfill({
        json:
          pruneCalls === 1 ? { ...PRUNE_INFO, runner: { job: "missions", started_at: 1 } } : PRUNE_INFO,
      });
    },
    missionsGet: (route) => {
      missionCalls += 1;
      return route.fulfill({
        json:
          missionCalls === 1
            ? { ...MISSIONS_INFO, runner: { job: "prune", started_at: 1 } }
            : MISSIONS_INFO,
      });
    },
  });
  await mockRoster(page); // the manifest-generated roster (#853 P4)
  await page.goto(settingsPath("maintenance"));
  const prune = card(page, "Prune");
  const missions = card(page, "Archive old missions");
  await expect(prune.getByRole("button", { name: /prune selected/i })).toBeDisabled();
  // No reload, no navigation: the poll clears the busy state and both actions come back.
  await expect(prune.getByRole("button", { name: /prune selected \(1\)/i })).toBeEnabled({
    timeout: 15_000,
  });
  await expect(
    missions.getByRole("button", { name: /archive old missions \(9\)/i }),
  ).toBeEnabled({ timeout: 15_000 });
});

test("a category that could not be measured is never submitted as zero (#993)", async ({
  page,
}) => {
  let prunedWith: unknown = null;
  await maintenanceMocks(page, {
    pruneGet: (route) =>
      route.fulfill({
        json: {
          categories: {
            stale_sockets: { items: 0, bytes: 0, error: "OSError" },
            archived_scrollback: { items: 312, bytes: 188743680 },
          },
          runner: null,
        },
      }),
    prunePost: async (route) => {
      prunedWith = route.request().postDataJSON();
      await route.fulfill({
        json: {
          removed: 312,
          bytes_freed: 188743680,
          skipped: [],
          failed: [],
          failed_total: 0,
        },
      });
    },
  });
  await mockRoster(page); // the manifest-generated roster (#853 P4)
  await page.goto(settingsPath("maintenance"));
  const prune = card(page, "Prune");
  await expect(page.getByTestId("prune-count-stale_sockets")).toHaveText("couldn’t measure");
  await expect(prune.getByRole("button", { name: /prune selected/i })).toBeDisabled();
  await expect(prune.getByText(/couldn’t be measured.*deselect it or refresh/i)).toBeVisible();

  await prune.getByRole("checkbox", { name: /stale terminal sockets/i }).click();
  await prune.getByRole("checkbox", { name: /archived sessions’ scrollback/i }).click();
  await prune.getByRole("button", { name: /prune selected \(1\)/i }).click();
  await prune.getByRole("button", { name: /confirm prune/i }).click();
  await expect(page.getByText(/removed 312 items/i)).toBeVisible();
  expect(prunedWith).toEqual({ categories: ["archived_scrollback"] });
});

// #2415 Phase 1: "Ended agent worker records" — one more cache row, every check server-side.
test("the ended agent worker records row: labelled, keyboard-operable, ≥44 px, reflows (#2415)", async ({
  page,
}) => {
  let prunedWith: unknown = null;
  await maintenanceMocks(page, {
    prunePost: async (route) => {
      prunedWith = route.request().postDataJSON();
      await route.fulfill({
        json: {
          removed: 201,
          bytes_freed: 1700000,
          skipped: [
            {
              category: "native_worker_state",
              reason: "systemd could not be asked about its worker, so it was kept",
              count: 2,
            },
          ],
          failed: [
            {
              category: "native_worker_state",
              item: "0f4e8c1a-3c1b-4f1e-9d47-2a8b0c6d5e71",
              reason: "partly removed (512 bytes freed): extra: PermissionError: Permission denied",
            },
          ],
          failed_total: 1,
        },
      });
    },
  });
  await mockRoster(page);
  await page.goto(settingsPath("maintenance"));
  const prune = card(page, "Prune");
  await expect(page.getByTestId("prune-count-native_worker_state")).toHaveText("204 · 1.7 MB");

  // Labelled: the checkbox is found by its visible name, and it starts unselected.
  const box = prune.getByRole("checkbox", { name: /ended agent worker records/i });
  await expect(box).not.toBeChecked();
  await expect(prune.getByText(/conversations and their history stay/i)).toBeVisible();

  // The whole label is the hit area, at least 44 px tall.
  const label = box.locator("xpath=ancestor::label[1]");
  const lb = await label.boundingBox();
  expect(lb).not.toBeNull();
  expect(lb!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);

  // Keyboard: focus and Space toggle it, with a visible focus target.
  await box.focus();
  await expect(box).toBeFocused();
  await page.keyboard.press("Space");
  await expect(box).toBeChecked();
  await expect(prune.getByRole("button", { name: /prune selected \(2\)/i })).toBeEnabled();

  // Reflow: the row fits the viewport on the phone, the page never scrolls sideways.
  const vw = page.viewportSize()!.width;
  const rb = await box.locator("xpath=ancestor::li[1]").boundingBox();
  expect(rb!.x).toBeGreaterThanOrEqual(0);
  expect(rb!.x + rb!.width).toBeLessThanOrEqual(vw + 0.5);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  await prune.getByRole("button", { name: /prune selected \(2\)/i }).click();
  await expect(prune.getByText(/permanently remove 363 items/i)).toBeVisible();
  await expect(prune.getByText(/ended agent worker records\. session history/i)).toBeVisible();
  await prune.getByRole("button", { name: /confirm prune/i }).click();
  await expect(prune.getByText(/removed 201 items/i)).toBeVisible();
  await expect(
    prune.getByText(
      /skipped 2 \(ended agent worker records\): systemd could not be asked about its worker/i,
    ),
  ).toBeVisible();
  await expect(
    prune.getByText(/couldn’t remove 0f4e8c1a.*\(ended agent worker records\): partly removed/i),
  ).toBeVisible();
  expect(prunedWith).toEqual({ categories: ["stale_sockets", "native_worker_state"] });
});

test("ended agent worker records that could not be measured block the prune (#2415)", async ({
  page,
}) => {
  await maintenanceMocks(page, {
    pruneGet: (route) =>
      route.fulfill({
        json: {
          categories: {
            ...PRUNE_INFO.categories,
            native_worker_state: { items: 0, bytes: 0, error: "DiscoveryIncomplete" },
          },
          runner: null,
        },
      }),
  });
  await mockRoster(page);
  await page.goto(settingsPath("maintenance"));
  const prune = card(page, "Prune");
  await expect(page.getByTestId("prune-count-native_worker_state")).toHaveText("couldn’t measure");
  await prune.getByRole("checkbox", { name: /ended agent worker records/i }).check();
  await expect(prune.getByRole("button", { name: /prune selected/i })).toBeDisabled();
  await expect(
    prune.getByText(/ended agent worker records couldn’t be measured.*deselect it or refresh/i),
  ).toBeVisible();
  await expectHitArea(prune, /refresh the cache measurements/i);
});

test("a busy runner keeps the ended agent worker records row from pruning (#2415)", async ({
  page,
}) => {
  await maintenanceMocks(page, {
    pruneGet: (route) =>
      route.fulfill({ json: { ...PRUNE_INFO, runner: { job: "prune", started_at: 1 } } }),
  });
  await mockRoster(page);
  await page.goto(settingsPath("maintenance"));
  const prune = card(page, "Prune");
  await prune.getByRole("checkbox", { name: /ended agent worker records/i }).check();
  await expect(prune.getByRole("button", { name: /prune selected \(2\)/i })).toBeDisabled();
  await expect(prune.getByText(/a maintenance job is running \(prune\)/i)).toBeVisible();
});

for (const theme of ["dark", "light"]) {
  test(`OpenCode compaction confirmation, polling and checkpoint outcome (${theme})`, async ({
    page,
  }, testInfo) => {
    await maintenanceMocks(page);
    let posted = 0;
    let polls = 0;
    const job = {
      id: "compact-browser-job",
      state: "vacuum",
      started_at: 1_790_000_000,
      finished_at: null,
      result: null,
    };
    await page.route("**/api/maintenance/compact**", (r) => {
      if (r.request().method() === "POST") {
        posted += 1;
        expect(r.request().postDataJSON()).toEqual({ confirm: true });
        return r.fulfill({
          status: 202,
          json: { job, runner: { job: "opencode_compact", started_at: 1 } },
        });
      }
      if (!posted) return r.fulfill({ json: COMPACT_INFO });
      expect(new URL(r.request().url()).searchParams.get("job_id")).toBe(
        job.id,
      );
      polls += 1;
      return r.fulfill({
        json:
          polls < 2
            ? {
                ...COMPACT_INFO,
                job,
                runner: { job: "opencode_compact", started_at: 1 },
              }
            : {
                ...COMPACT_INFO,
                job: {
                  ...job,
                  state: "done",
                  finished_at: 1_790_000_030,
                  result: {
                    vacuum: "done",
                    checkpoint: "deferred",
                    checkpoint_result: [1, 20, 10],
                    bytes_freed: 3 * 1024 ** 3,
                    blockers: [],
                  },
                },
              },
      });
    });
    await mockRoster(page); // the manifest-generated roster (#853 P4)
    await page.goto(settingsPath("maintenance"));
    await page.evaluate(
      (t) => document.documentElement.setAttribute("data-theme", t),
      theme,
    );
    const database = page.locator('[aria-label="OpenCode database"]');
    await expect(
      database.getByRole("button", { name: "Compact database" }),
    ).toBeEnabled();
    await expectHitArea(database, /Compact database/);
    await expectHitArea(database, /Refresh the database status/);
    await database.scrollIntoViewIfNeeded();
    const box = await database.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    await page.screenshot({
      path: testInfo.outputPath(`compact-ready-${theme}.png`),
      fullPage: true,
    });
    await database.getByRole("button", { name: "Compact database" }).click();
    expect(posted).toBe(0);
    await expect(
      database.getByText(
        /launches from BattleLab will be unavailable until it finishes/,
      ),
    ).toBeVisible();
    await expectHitArea(database, /Confirm compaction/);
    await expectHitArea(database, /^Cancel$/);
    await database.getByRole("button", { name: "Confirm compaction" }).scrollIntoViewIfNeeded();
    await page.screenshot({
      path: testInfo.outputPath(`compact-confirm-${theme}.png`),
      fullPage: true,
    });
    await database.getByRole("button", { name: "Confirm compaction" }).click();
    await expect(
      database.getByRole("button", { name: "Compacting…", exact: true }),
    ).toBeDisabled();
    await expect(
      database.getByText(/Compaction completed.*3\.0 GB reclaimed/),
    ).toBeVisible();
    await expect(
      database.getByText(
        /WAL checkpoint deferred.*later successful truncating checkpoint/,
      ),
    ).toBeVisible();
    expect(posted).toBe(1);
    await page.screenshot({
      path: testInfo.outputPath(`compact-done-${theme}.png`),
      fullPage: true,
    });
  });
}

test("a pre-submission refresh cannot reconcile a lost compaction response", async ({
  page,
}) => {
  await maintenanceMocks(page);
  let gets = 0;
  let posts = 0;
  let releaseStatus!: () => void;
  const heldStatus = new Promise<void>((resolve) => {
    releaseStatus = resolve;
  });
  await page.route("**/api/maintenance/compact**", async (route) => {
    if (route.request().method() === "POST") {
      posts += 1;
      return route.abort("failed");
    }
    gets += 1;
    const requestNumber = gets;
    if (requestNumber === 2) await heldStatus;
    return route.fulfill({
      json: requestNumber <= 2 ? COMPACT_INFO : {
        ...COMPACT_INFO,
        job: {
          id: "reconciled-job",
          state: "done",
          started_at: 1,
          finished_at: 2,
          result: {
            vacuum: "done", checkpoint: "done", bytes_freed: 1024, blockers: [],
          },
        },
      },
    });
  });
  await mockRoster(page); // the manifest-generated roster (#853 P4)
  await page.goto(settingsPath("maintenance"));
  const database = page.locator('[aria-label="OpenCode database"]');
  const start = database.getByRole("button", {
    name: "Compact database", exact: true,
  });
  await expect(start).toBeEnabled();
  const refresh = database.getByRole("button", { name: "Refresh the database status" });
  await refresh.click();
  await expect.poll(() => gets).toBe(2);
  await start.click();
  await database.getByRole("button", { name: "Confirm compaction" }).click();
  const warning = database.getByText(/Couldn’t confirm whether compaction started/);
  await expect(warning).toBeVisible();
  await expect(start).toBeDisabled();

  const oldResponse = page.waitForResponse(
    (r) => r.url().includes("/api/maintenance/compact") && r.request().method() === "GET",
  );
  releaseStatus();
  await (await oldResponse).finished();
  // Let the response handler and React paint before checking that its stale snapshot lost.
  await page.evaluate(() =>
    new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    ),
  );
  await expect(warning).toBeVisible();
  await expect(start).toBeDisabled();
  expect(posts).toBe(1);
  await refresh.click();
  await expect(database.getByText(/Compaction completed/)).toBeVisible();
  await expect(warning).not.toBeVisible();
  await expect(start).toBeEnabled();
  expect(posts).toBe(1);
});

test("compaction presents every blocker and recovers after refresh", async ({
  page,
}, testInfo) => {
  await maintenanceMocks(page);
  let blocked = true;
  await page.route("**/api/maintenance/compact**", (r) =>
    r.fulfill({
      json: blocked
        ? {
            ...COMPACT_INFO,
            compact: {
              ...COMPACT_INFO.compact,
              available: false,
              holders: { pids: [17], unknown: true },
              disk: { ...COMPACT_INFO.compact.disk, database_free: 0, temp_free: 0 },
              blockers: [
                { code: "held", detail: "A process holds the database." },
                {
                  code: "holders_unknown",
                  detail:
                    "Some processes could not be inspected; idle state is unknown.",
                },
                {
                  code: "database_space",
                  detail:
                    "There is not enough free space on the database filesystem.",
                },
              ],
            },
          }
        : COMPACT_INFO,
    }),
  );
  await mockRoster(page); // the manifest-generated roster (#853 P4)
  await page.goto(settingsPath("maintenance"));
  const database = page.locator('[aria-label="OpenCode database"]');
  await expect(
    database.getByText("A process holds the database."),
  ).toBeVisible();
  await expect(
    database.getByText(/Some processes could not be inspected/),
  ).toBeVisible();
  await expect(database.getByText(/not enough free space/)).toBeVisible();
  await expect(
    database.getByRole("button", { name: "Compact database" }),
  ).toBeDisabled();
  await database.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath("compact-blockers.png"),
    fullPage: true,
  });
  blocked = false;
  await database
    .getByRole("button", { name: "Refresh the database status" })
    .click();
  await expect(
    database.getByRole("button", { name: "Compact database" }),
  ).toBeEnabled();
});

// ---- #1042: the opt-in schedule -------------------------------------------------------------

test("turning the schedule on: keyboard, ≥44 px, the full scope in the consent, reflow (#1042)", async ({
  page,
}) => {
  let savedWith: Record<string, unknown> | null = null;
  await maintenanceMocks(page);
  await page.route("**/api/maintenance/prune/schedule", async (route) => {
    savedWith = route.request().postDataJSON();
    const now = Date.now() / 1000;
    await route.fulfill({
      json: {
        schedule: {
          ...SCHEDULE_OFF,
          ...(savedWith as object),
          consented_at: now,
          consent_valid: true,
          effective_enabled: true,
          next_due: now + 24 * 3600,
        },
        runner: null,
      },
    });
  });
  await mockRoster(page);
  await page.goto(settingsPath("maintenance"));
  const prune = card(page, "Prune");
  const group = prune.getByRole("group", { name: "Run automatically" });
  await expect(group.getByRole("button", { name: "Off" })).toHaveAttribute("aria-pressed", "true");
  await expect(prune.getByTestId("schedule-meta")).toContainText(/never/i);

  // Every control is a ≥44 px target: the OFF/ON pair and each option's whole label.
  await expectHitArea(group, /^off$/i);
  await expectHitArea(group, /^on$/i);
  const options = prune.getByRole("list", { name: "What the schedule runs" });
  for (const name of [/^ended worker records$/i, /compact the opencode database/i]) {
    const lb = await options
      .getByRole("checkbox", { name })
      .locator("xpath=ancestor::label[1]")
      .boundingBox();
    expect(lb!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }

  for (const name of ["Run the schedule every N hours", "Scheduled mission archival age in days"]) {
    const ib = await prune.getByRole("spinbutton", { name }).boundingBox();
    expect(ib!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  }

  // Keyboard only: tick an option with Space, then turn it on with Enter.
  const workers = options.getByRole("checkbox", { name: /^ended worker records$/i });
  await workers.focus();
  await page.keyboard.press("Space");
  await expect(workers).toBeChecked();
  await group.getByRole("button", { name: "On" }).focus();
  await page.keyboard.press("Enter");

  const consent = prune.getByRole("group", { name: /turn on the schedule\?/i });
  await expect(consent).toBeVisible();
  await expect(consent.getByRole("listitem")).toHaveText([
    "remove stale terminal sockets;",
    "remove ended agent worker records (worker proved stopped, named by no session);",
  ]);
  await expect(consent).toContainText("Every 24 hours");
  expect(savedWith).toBeNull(); // nothing is saved until the consent is confirmed
  await expectHitArea(consent, /turn on schedule/i);

  // Reflow: the consent fits the viewport on the phone; the page never scrolls sideways.
  const vw = page.viewportSize()!.width;
  const cb = await consent.boundingBox();
  expect(cb!.x).toBeGreaterThanOrEqual(0);
  expect(cb!.x + cb!.width).toBeLessThanOrEqual(vw + 0.5);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  await consent.getByRole("button", { name: /turn on schedule/i }).click();
  await expect(prune.getByText("Schedule saved.")).toBeVisible();
  await expect(group.getByRole("button", { name: "On" })).toHaveAttribute("aria-pressed", "true");
  await expect(prune.getByTestId("schedule-meta")).toContainText(/next \/\/ in 24 h/i);
  expect(savedWith).toEqual({
    enabled: true,
    interval_hours: 24,
    categories: ["stale_sockets", "native_worker_state"],
    compact: false,
    mission_archive_days: null,
    session_archive_days: null,
    consent: true,
  });
});

test("a scheduled run holds the runner: manual prune is unavailable and says why (#1042)", async ({
  page,
}) => {
  const started = Date.now() / 1000 - 60;
  await maintenanceMocks(page, {
    pruneGet: (route) =>
      route.fulfill({
        json: {
          ...PRUNE_INFO,
          runner: { job: "schedule", started_at: started },
          schedule: {
            ...SCHEDULE_OFF,
            enabled: true,
            consent_valid: true,
            effective_enabled: true,
            next_due: started + 24 * 3600,
            last_run: {
              id: "r1",
              state: "running",
              started_at: started,
              finished_at: null,
              scope: { ...SCHEDULE_OFF, enabled: true },
              steps: {
                caches: { state: "running" },
                missions: { state: "not_selected" },
                compact: { state: "not_selected" },
              },
            },
          },
        },
      }),
  });
  await mockRoster(page);
  await page.goto(settingsPath("maintenance"));
  const prune = card(page, "Prune");
  await expect(prune.getByRole("button", { name: /prune selected/i })).toBeDisabled();
  await expect(prune.getByText(/a maintenance job is running \(the schedule\)/i)).toBeVisible();
  await expect(prune.getByText(/running since/i)).toBeVisible();
  await expect(prune.getByTestId("schedule-meta")).toContainText(/after this run/i);
});

test("an interrupted run and the server kill switch are said plainly (#1042)", async ({ page }) => {
  const started = Date.now() / 1000 - 7200;
  await maintenanceMocks(page, {
    pruneGet: (route) =>
      route.fulfill({
        json: {
          ...PRUNE_INFO,
          schedule: {
            ...SCHEDULE_OFF,
            enabled: true,
            compact: true,
            consent_valid: true,
            loop_enabled: false,
            last_run: {
              id: "r2",
              state: "interrupted",
              started_at: started,
              finished_at: started + 30,
              scope: { ...SCHEDULE_OFF, enabled: true, compact: true },
              steps: {
                caches: {
                  state: "done",
                  result: { removed: 12, bytes_freed: 1024, skipped: [], failed: [], failed_total: 0 },
                },
                missions: { state: "not_selected" },
                compact: { state: "not_started" },
              },
            },
          },
        },
      }),
  });
  await mockRoster(page);
  await page.goto(settingsPath("maintenance"));
  const prune = card(page, "Prune");
  await expect(prune.getByText(/AGENT_SESSIONS_PRUNE_LOOP=0/)).toBeVisible();
  await expect(prune.getByText("Removed 12 items (1.0 KB freed).")).toBeVisible();
  await expect(prune.getByText("Compaction did not start.")).toBeVisible();
  await expect(prune.getByText(/nothing was rolled back/i)).toBeVisible();
  await expect(prune.getByTestId("schedule-meta")).toContainText(/interrupted/i);
  await expect(prune.getByTestId("schedule-meta")).toContainText(/next \/\/ —/i);
});

test("an open, idle card finds a scheduled run, follows it, and keeps VACUUM and checkpoint apart (#1042)", async ({
  page,
}) => {
  await page.clock.install();
  const now = Date.now() / 1000;
  const on = {
    ...SCHEDULE_OFF,
    enabled: true,
    compact: true,
    categories: [],
    consented_at: now - 86400,
    consent_valid: true,
    effective_enabled: true,
  };
  const run = (state: string, compact: Record<string, unknown>) => ({
    id: "r7",
    state,
    started_at: now + 20,
    finished_at: state === "running" ? null : now + 40,
    scope: { ...on },
    steps: {
      caches: { state: "not_selected" },
      missions: { state: "not_selected" },
      compact,
    },
  });
  const finished = {
    ...on,
    next_due: now + 86400,
    last_run: run("done", {
      state: "done",
      result: { state: "done", vacuum: "done", checkpoint: "failed", bytes_freed: null },
    }),
  };
  let fullReads = 0;
  let ended = false;
  await maintenanceMocks(page, {
    pruneGet: (route) => {
      fullReads += 1;
      const schedule = ended ? finished : { ...on, next_due: now - 5 };
      return route.fulfill({ json: { ...PRUNE_INFO, schedule } });
    },
  });
  let lightReads = 0;
  await page.route("**/api/maintenance/prune/schedule", (route) => {
    lightReads += 1;
    if (lightReads === 1)
      return route.fulfill({
        json: {
          schedule: { ...on, next_due: now + 86400, last_run: run("running", { state: "running" }) },
          runner: { job: "schedule", started_at: now + 20 },
        },
      });
    ended = true;
    return route.fulfill({ json: { schedule: finished, runner: null } });
  });
  await mockRoster(page);
  await page.goto(settingsPath("maintenance"));
  const prune = card(page, "Prune");
  const meta = prune.getByTestId("schedule-meta");
  await expect(meta).toContainText(/last run \/\/ never/i);
  await expect(meta).toContainText(/next \/\/ due now/i);

  await page.clock.fastForward(30_000); // the idle refresh discovers the run
  await expect(meta).toContainText(/· running/);
  await expect(prune.getByText(/a maintenance job is running \(the schedule\)/i)).toBeVisible();
  const before = fullReads;

  await page.clock.fastForward(3_000); // the busy refresh sees it end
  await expect(meta).toContainText(/· done/);
  expect(ended).toBe(true);
  const lastRun = meta.locator("xpath=following-sibling::ul[1]");
  await expect(
    lastRun.getByText("Compaction completed. Reclaimed space could not be measured."),
  ).toBeVisible();
  await expect(lastRun.getByText(/^WAL checkpoint failed\. Compaction remains complete/)).toBeVisible();
  await expect(lastRun.getByText(/Compacted the database/)).toHaveCount(0);
  await expect(prune.getByText(/a maintenance job is running/i)).toHaveCount(0);
  // The measurements are re-read once the job that changed them ended.
  await expect.poll(() => fullReads).toBeGreaterThan(before);
});

// ---- #2415 Phase 2: scheduled archival of idle sessions -------------------------------------

test("archive idle sessions: labelled, keyboard, ≥44 px, dry run, consent line, reflow (#2415)", async ({
  page,
}) => {
  let savedWith: Record<string, unknown> | null = null;
  await maintenanceMocks(page);
  await page.route(/\/api\/maintenance\/prune\?session_archive_days=\d+$/, (route) =>
    route.fulfill({
      json: {
        ...PRUNE_INFO,
        sessions: {
          days: Number(new URL(route.request().url()).searchParams.get("session_archive_days")),
          eligible: 95,
          running_skipped: 33,
          unknown_skipped: 2,
          mission_skipped: 4,
        },
      },
    }),
  );
  await page.route("**/api/maintenance/prune/schedule", async (route) => {
    savedWith = route.request().postDataJSON();
    await route.fulfill({
      json: {
        schedule: { ...SCHEDULE_OFF, ...(savedWith as object), consent_valid: true },
        runner: null,
      },
    });
  });
  await mockRoster(page);
  await page.goto(settingsPath("maintenance"));
  const prune = card(page, "Prune");
  const box = prune.getByRole("checkbox", { name: "Also archive sessions idle for" });
  await expect(box).not.toBeChecked();
  const lb = await box.locator("xpath=ancestor::label[1]").boundingBox();
  expect(lb!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);

  // Keyboard: Space ticks it; the dry run counts it, naming the running and unknown skips.
  await box.focus();
  await page.keyboard.press("Space");
  await expect(box).toBeChecked();
  await expect(prune.getByTestId("schedule-sessions-dry-run")).toHaveText(
    "Dry run // 95 eligible · 33 running, skipped · 2 unknown, skipped · 4 in missions, skipped",
  );
  await expect(prune.getByText(/only sessions with nothing running/i)).toBeVisible();
  const days = prune.getByRole("spinbutton", { name: "Scheduled idle-session archival age in days" });
  await expect(days).toHaveValue("30");
  const db = await days.boundingBox();
  expect(db!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);

  // Reflow on the phone: the option row and its dry run fit; nothing scrolls sideways.
  const vw = page.viewportSize()!.width;
  const rb = await box.locator("xpath=ancestor::li[1]").boundingBox();
  expect(rb!.x + rb!.width).toBeLessThanOrEqual(vw + 0.5);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  await prune.getByRole("group", { name: "Run automatically" }).getByRole("button", { name: "On" }).click();
  const consent = prune.getByRole("group", { name: /turn on the schedule\?/i });
  await expect(consent).toContainText(
    /archive sessions idle for 30 days that have nothing running .* skipped, never stopped/i,
  );
  await consent.getByRole("button", { name: /turn on schedule/i }).click();
  await expect(prune.getByText("Schedule saved.")).toBeVisible();
  expect(savedWith).toMatchObject({ enabled: true, session_archive_days: 30, consent: true });
});

test("archive idle sessions: a dry run that failed and a run that could not archive say so (#2415)", async ({
  page,
}) => {
  const started = Date.now() / 1000 - 3600;
  await maintenanceMocks(page, {
    pruneGet: (route) =>
      route.fulfill({
        json: {
          ...PRUNE_INFO,
          sessions: { days: 30, error: "OSError" },
          schedule: {
            ...SCHEDULE_OFF,
            enabled: true,
            categories: [],
            session_archive_days: 30,
            consent_valid: true,
            effective_enabled: true,
            next_due: started + 24 * 3600,
            last_run: {
              id: "r5",
              state: "failed",
              started_at: started,
              finished_at: started + 40,
              scope: { ...SCHEDULE_OFF, enabled: true, categories: [], session_archive_days: 30 },
              steps: {
                caches: { state: "not_selected" },
                missions: { state: "not_selected" },
                sessions: {
                  state: "failed",
                  result: {
                    archived: 12,
                    skipped: [
                      {
                        code: "unknown",
                        reason: "whether anything of it runs could not be established",
                        count: 2,
                      },
                    ],
                    failed: [{ session_key: "claude:x", reason: "it could not be archived" }],
                  },
                },
                compact: { state: "not_selected" },
              },
            },
          },
        },
      }),
  });
  await mockRoster(page);
  await page.goto(settingsPath("maintenance"));
  const prune = card(page, "Prune");
  await expect(prune.getByTestId("schedule-sessions-dry-run")).toHaveText(
    "Dry run // couldn’t count the sessions",
  );
  await expect(prune.getByText("Archived 12 idle sessions.")).toBeVisible();
  await expect(
    prune.getByText("Skipped 2 sessions: whether anything of it runs could not be established."),
  ).toBeVisible();
  await expect(prune.getByText("1 session could not be archived.")).toBeVisible();
  await expect(prune.getByTestId("schedule-meta")).toContainText(/failed/i);
});
