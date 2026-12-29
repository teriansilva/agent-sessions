import { expect, test, type Page } from "@playwright/test";
import { mockRoster } from "./roster";
import { agentPicker } from "./newSessionForm";
import { NEW_SESSION_PATH } from "../src/lib/routes";

// #2849: Library skills on the New session form, in a real browser on the desktop project and on
// the mobile one at the smallest supported phone width (320 px). The backend is mocked; the
// terminal socket is intercepted, so the spec asserts the URL the client actually opens.

test.beforeEach(async ({ page }, testInfo) => {
  if (testInfo.project.name === "mobile") await page.setViewportSize({ width: 320, height: 780 });
});

const LONG = "a-skill-whose-name-is-as-long-as-the-library-allows-it-to-be-aaa";
const IDS = ["file-a-receipt", LONG, ...Array.from({ length: 9 }, (_, i) => `skill-${i}`)];

async function open(page: Page, skills = IDS): Promise<URL[]> {
  const sockets: URL[] = [];
  await page.route("**/api/config", (r) =>
    r.fulfill({
      json: {
        csrf: "x",
        new_session_engines: ["claude", "codex", "gemini"],
        terminal_backend: "ws",
        auth_mode: "none",
        default_project: "/home/u/proj",
      },
    }),
  );
  await page.route(/\/api\/projects(\?.*)?$/, (r) => r.fulfill({ json: { projects: [] } }));
  await page.route("**/api/prefs", (r) => r.fulfill({ json: {} }));
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "test" } }));
  await page.route("**/api/specialists", (r) =>
    r.fulfill({
      json: {
        specialists: [
          {
            id: "implementer",
            revision: 1,
            archived: false,
            grade: null,
            live: 0,
            skills_missing: [],
            skills_outdated: [],
            held: [],
            current: {
              version: 3,
              title: "Implementer",
              summary: "",
              skills: [{ id: "tdd", revision: "r1" }],
              engine: "claude",
              model: "default",
              effort: null,
              capacity: 2,
              created_at: 0,
            },
          },
        ],
        templates: [],
        max_instances: 6,
        live_total: 0,
      },
    }),
  );
  await page.route("**/api/library/skills", (r) =>
    r.fulfill({
      json: {
        skills: skills.map((id) => ({
          id,
          revision: "r",
          files: { "SKILL.md": `---\nname: ${id}\ndescription: What ${id} is for, in one sentence.\n---\n` },
          editable: true,
        })),
      },
    }),
  );
  await mockRoster(page);
  await page.routeWebSocket(/\/ws\/term\//, (ws) => {
    sockets.push(new URL(ws.url()));
  });
  await page.goto(NEW_SESSION_PATH);
  return sockets;
}

const field = (page: Page) => page.getByTestId("session-skills");
const option = (page: Page, id: string) => field(page).getByRole("checkbox", { name: new RegExp(`^${id}\\b`) });

test("chosen skills go with the launch", async ({ page }) => {
  const sockets = await open(page);
  await field(page).getByRole("button", { name: "Add skills" }).click();
  await field(page).getByRole("searchbox", { name: "Search your skills" }).fill("receipt");
  await expect(field(page).getByRole("checkbox")).toHaveCount(1);
  // A tap on the words, not only on the box.
  await field(page).getByText("What file-a-receipt is for").click();
  await field(page).getByRole("searchbox").fill("");
  await option(page, "skill-3").check();
  await expect(field(page).getByRole("status")).toHaveText("2 of 8 chosen");
  await field(page).getByRole("button", { name: "Done" }).click();
  await expect(field(page).getByRole("checkbox")).toHaveCount(0);
  await field(page).getByRole("button", { name: "Remove skill-3" }).click();

  await page.getByRole("button", { name: /start session/i }).click();
  await expect.poll(() => sockets.length).toBeGreaterThan(0);
  expect(sockets[0].searchParams.get("skills")).toBe("file-a-receipt");
  expect(sockets[0].searchParams.has("specialist")).toBe(false);
});

test("at eight the rest can't be chosen, and nothing is cut or too small to tap", async ({ page }) => {
  await open(page);
  await field(page).getByRole("button", { name: "Add skills" }).click();
  await option(page, LONG).check();
  for (let i = 0; i < 7; i++) await option(page, `skill-${i}`).check();
  await expect(option(page, "skill-8")).toBeDisabled();
  await expect(option(page, "skill-0")).toBeEnabled();
  await field(page).scrollIntoViewIfNeeded();
  const bad = await field(page).evaluate((el) => {
    const out: string[] = [];
    for (const t of el.querySelectorAll("button, label, input[type=search]")) {
      const r = t.getBoundingClientRect();
      if (r.height < 44 || (t.matches("button") && r.width < 44)) out.push(`small ${t.textContent}`);
      if (r.left < 0 || r.right > innerWidth) out.push(`outside ${t.textContent}`);
    }
    if (document.documentElement.scrollWidth > innerWidth) out.push("page scrolls sideways");
    return out;
  });
  expect(bad).toEqual([]);
  await option(page, "skill-0").uncheck();
  await expect(option(page, "skill-8")).toBeEnabled();
});

test("a specialist, or an agent that can't load skills, says why and sends none", async ({ page }) => {
  const sockets = await open(page);
  await field(page).getByRole("button", { name: "Add skills" }).click();
  await option(page, "file-a-receipt").check();
  await agentPicker(page).selectOption("gemini");
  const why = page.getByTestId("session-skills-blocked");
  await expect(why).toContainText("can’t load skills");
  await agentPicker(page).selectOption("claude");
  await expect(field(page).getByRole("button", { name: "Remove file-a-receipt" })).toBeVisible();
  await page.getByRole("combobox", { name: "Specialist" }).selectOption("implementer");
  await expect(why).toHaveText("The specialist brings its own skills.");
  await page.getByRole("button", { name: /start session/i }).click();
  await expect.poll(() => sockets.length).toBeGreaterThan(0);
  expect(sockets[0].searchParams.get("specialist")).toBe("implementer");
  expect(sockets[0].searchParams.has("skills")).toBe(false);
});

test("an empty Library shows no field", async ({ page }) => {
  await open(page, []);
  await expect(page.getByRole("button", { name: /start session/i })).toBeVisible();
  await expect(field(page)).toHaveCount(0);
});
