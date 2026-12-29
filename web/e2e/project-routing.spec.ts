/** Project → General → What HQ sends here (#2728, epic #2494 P2), in a real browser on desktop and
 *  phone, dark and light.
 *
 *  What a DOM emulator cannot prove: that the description box, its counter and Save, and a list of
 *  long learned topics each with Forget, keep 44 px targets, wrap instead of clipping or scrolling
 *  sideways on a phone, and keep AA contrast in both themes; and that Save and Forget send exactly
 *  the description and the topic's id. Network fully mocked; what the page SENT is asserted. */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { projectPath } from "../src/lib/routes";

const LONG_TOPIC =
  "Water, gas and power meter readings from the shared basement and both flats, photographed";

type Entity = Record<string, unknown> & { id: string };

function rent(over: Record<string, unknown> = {}): Entity {
  return {
    id: "p-rent",
    name: "Rental house at Example Street with a long project name",
    color: "#38bdf8",
    folders: ["/home/operator/rent"],
    default_folder: "/home/operator/rent",
    archived: false,
    created_at: 0,
    session_count: 2,
    handles: "",
    learned: [],
    ...over,
  };
}

async function mockApp(page: Page, entity: Entity) {
  const state = { project: entity, patches: [] as Record<string, unknown>[] };
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === "/api/config") {
      return json({
        csrf: "x",
        new_session_engines: [],
        terminal_backend: "ws",
        auth_mode: "none",
        default_project: "",
        agent_defaults: { default_engine: "claude", bypass: false, session_defaults: {} },
      });
    }
    if (path === `/api/projects/${state.project.id}` && req.method() === "PATCH") {
      const body = req.postDataJSON() as Record<string, unknown>;
      state.patches.push(body);
      const next: Entity = { ...state.project };
      if (typeof body.handles === "string") next.handles = body.handles;
      if (typeof body.forget_learned === "string")
        next.learned = (state.project.learned as { id: string }[]).filter((l) => l.id !== body.forget_learned);
      state.project = next;
      return json(next);
    }
    if (path === "/api/projects") return json({ projects: [state.project] });
    if (path === "/api/version") return json({ version: "test" });
    if (path === "/api/pulse/notifications") return json({ notifications: [], unread: 0, uncertain: 0, settled: [] });
    if (path.startsWith("/api/sessions")) return json({ sessions: [], next_offset: null, total: 0, facets: { projects: [], engines: [] } });
    if (path.startsWith("/api/folders")) return json({ folders: [] });
    if (path === "/api/engines") return json({ engines: [], problems: [] });
    return json({});
  });
  return state;
}

/** Every control in the section holds 44 px; nothing passes the right edge or is cut. */
async function targetsAndOverflow(page: Page, section: Locator) {
  const report = await section.evaluate((scope) => {
    const small: string[] = [];
    for (const el of scope.querySelectorAll<HTMLElement>("button, textarea")) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (r.height < 43.99 || r.width < 43.99) small.push(`${el.tagName} ${(el.textContent || "").trim()}`);
    }
    const clipped: string[] = [];
    for (const el of scope.querySelectorAll<HTMLElement>("li, p, b, span, h2, h3")) {
      const r = el.getBoundingClientRect();
      if (r.width && r.right > document.documentElement.clientWidth + 0.5) clipped.push(el.textContent || el.tagName);
      if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== "visible")
        clipped.push(`cut: ${el.textContent}`);
    }
    const doc = document.scrollingElement!;
    return { small, clipped, overflow: doc.scrollWidth - doc.clientWidth };
  });
  expect(report.small, "controls under 44px").toEqual([]);
  expect(report.clipped, "past the right edge or cut").toEqual([]);
  expect(report.overflow, "the page scrolls sideways").toBeLessThanOrEqual(0);
}

/** WCAG contrast of a text element against the first opaque background behind it. */
async function contrast(el: Locator): Promise<number> {
  return el.evaluate((node) => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    const rgba = (css: string) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    };
    let bgNode: Element | null = node;
    let bg = [0, 0, 0, 0];
    while (bgNode) {
      bg = rgba(getComputedStyle(bgNode).backgroundColor);
      if (bg[3] === 255) break;
      bgNode = bgNode.parentElement;
    }
    const fg = rgba(getComputedStyle(node).color);
    const lum = ([r, g, b]: number[]) =>
      [r, g, b]
        .map((v) => v / 255)
        .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
        .reduce((acc, c, i) => acc + c * [0.2126, 0.7152, 0.0722][i], 0);
    const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  });
}

for (const scheme of ["dark", "light"] as const) {
  test(`the description saves, a learned topic is forgotten, and nothing clips (${scheme})`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), scheme);
    const state = await mockApp(
      page,
      rent({
        learned: [
          { id: "lr-0000000000aa", about: "swb contracts", at: 1_766_000_000 },
          { id: "lr-0000000000bb", about: LONG_TOPIC, at: 1_765_000_000 },
        ],
      }),
    );
    await page.goto(projectPath("p-rent"));
    const section = page.getByTestId("project-routing");
    await section.scrollIntoViewIfNeeded();
    await expect(section.getByRole("heading", { name: "What HQ sends here" })).toBeVisible();
    await expect(section.getByRole("list")).toContainText(LONG_TOPIC);
    await targetsAndOverflow(page, section);
    for (const el of [
      section.locator("li span").first(),
      section.locator("p").first(),
      section.locator("li b").first(),
    ]) {
      expect(await contrast(el), `${await el.textContent()}`).toBeGreaterThanOrEqual(4.5);
    }

    const box = section.getByLabel("What this project handles");
    await box.fill("Receipts, bank exports, meter photos and letters for the rental house.");
    await section.getByRole("button", { name: "Save" }).click();
    await expect.poll(() => state.patches.length).toBe(1);
    expect(state.patches[0]).toEqual({
      handles: "Receipts, bank exports, meter photos and letters for the rental house.",
    });
    await expect(section.getByRole("button", { name: "Save" })).toBeDisabled();

    await section.getByRole("button", { name: `Forget ${LONG_TOPIC}` }).click();
    await expect.poll(() => state.patches.length).toBe(2);
    expect(state.patches[1]).toEqual({ forget_learned: "lr-0000000000bb" });
    await expect(section.getByRole("list")).not.toContainText(LONG_TOPIC);
  });

  test(`a project that says nothing yet explains when HQ asks (${scheme})`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem("tr-theme", t), scheme);
    await mockApp(page, rent());
    await page.goto(projectPath("p-rent"));
    const empty = page.getByTestId("project-learned-empty");
    await empty.scrollIntoViewIfNeeded();
    await expect(empty).toContainText("Nothing learned yet");
    await expect(page.getByTestId("project-routing").getByRole("button", { name: "Save" })).toBeDisabled();
    await targetsAndOverflow(page, page.getByTestId("project-routing"));
    expect(await contrast(empty.locator("p").last())).toBeGreaterThanOrEqual(4.5);
  });
}
