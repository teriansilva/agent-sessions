import { expect, test } from "@playwright/test";
import { NEW_SESSION_PATH } from "../src/lib/routes";
import { mockNightjarShell } from "./nightjarShell";

test("the sidebar still refreshes after eleven pages (#2752)", async ({ page }, testInfo) => {
  await page.clock.install();
  await mockNightjarShell(page);
  const sessions = Array.from({ length: 250 }, (_, i) => ({
    id: `claude:s${i}`, engine: "claude", uuid: `s${i}`, short_uuid: `s${i}`,
    cwd: "/work", project: { kind: "folder", id: "/work", name: "/work" },
    last_mtime: 1700000000 - i, title: `Session ${i}`, first_user_message: "",
    sticky: false, archived: false,
  }));
  const reads: [number, number, string | null][] = [];
  await page.route(/\/api\/sessions(\?.*)?$/, (r) => {
    const params = new URL(r.request().url()).searchParams;
    const limit = Number(params.get("limit"));
    const offset = Number(params.get("offset"));
    reads.push([offset, limit, params.get("snapshot")]);
    if (limit > 200) return r.fulfill({ status: 422, json: { detail: "limit exceeds 200" } });
    return r.fulfill({
      json: {
        sessions: sessions.slice(offset, offset + limit),
        total: sessions.length,
        next_offset: offset + limit < sessions.length ? offset + limit : null,
        facets: { projects: [], engines: ["claude"] },
        ...(params.has("snapshot") ? { snapshot: "walk" } : {}),
      },
    });
  });
  await page.goto(NEW_SESSION_PATH);
  if (testInfo.project.name === "mobile") await page.locator("header .navToggle").click();
  const sidebar = page.locator("aside.sidebar");
  const rows = sidebar.locator('.sidebarBody a[href^="/s/"]');
  await expect(rows).toHaveCount(20);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  for (let depth = 40; depth <= 220; depth += 20) {
    await sidebar.getByRole("button", { name: "Load more" }).click();
    await expect(rows).toHaveCount(depth);
  }

  reads.length = 0;
  sessions.unshift({ ...sessions[0], id: "claude:recent", uuid: "recent", title: "New question" });
  await page.clock.fastForward(15_000);
  await expect.poll(() => reads.length).toBeGreaterThan(0);
  expect(reads[0]).toEqual([0, 200, "new"]);
  await expect(rows.first()).toContainText("New question");
  await expect(rows).toHaveCount(220);
  expect(reads).toEqual([[0, 200, "new"], [200, 20, "walk"]]);
  await sidebar.getByRole("button", { name: "Load more" }).click();
  await expect(rows).toHaveCount(240);
  expect(reads.at(-1)).toEqual([220, 20, null]);
});
