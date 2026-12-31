/** Settings → AI → HQ connectors, a Matrix connector's "People who can talk to HQ" (#2991), in a
 *  real browser on desktop and a phone, against a small fake that answers as the server does. */
import { expect, test, type Page } from "@playwright/test";

import { settingsPath } from "../src/routes/settingsTabs";
import { mockShell } from "./callFixture";
import { TOUCH_FLOOR } from "./touchTarget";

const MX = { id: "matrix", label: "Matrix", publisher: "battlelab", version: "1", category: "messenger", adapter: "matrix-cs", origin_mode: "operator", fixed_origin: null, auth: { kind: "token-header", scopes: ["access-token"] }, capabilities: { read: [], send: ["message"] }, setup: "Sign in the bot." }; // prettier-ignore
const INST = { id: "c_111111111111", manifest_id: "matrix", origin: "https://matrix.example.org", status: "ready", token_set: true, account: null, generation: 2, tested_generation: 2, tested: { login: "@hq:example.org", repos: 0, at: 1 }, last_test: { generation: 2, ok: true, code: null, at: 1 }, enabled: { read: false }, recipients_bound: true, recipients_chosen_for: "@hq:example.org", recipients: [], send: true, send_off: null, created_at: 1 }; // prettier-ignore

type Person = { id: string; name: string; picked: boolean; guardrails: string };
const person = (name: string): Person => ({
  id: `@${name.toLowerCase()}:example.org`,
  name,
  picked: false,
  guardrails: "",
});
const room = (id: string, label: string, people: Person[], more: Record<string, unknown> = {}) => ({
  id,
  label,
  unavailable: null as string | null,
  enabled: false,
  holds: false,
  why_not: null as string | null,
  guardrails: "",
  people,
  more_people: 0,
  recent: [] as unknown[],
  ...more,
});
type Body = {
  room: string;
  enabled: boolean;
  guardrails: string;
  people: { id: string; guardrails: string }[];
};

async function mock(page: Page, rooms = [
  room("!crew:example.org", "Release crew", ["Jordan", "Sam", "Robin"].map(person)),
  room("!sec:example.org", "Secret", [], { unavailable: "encrypted, and the bot needs a session of its own for that: sign the bot in" }),
], size = 30) {
  await mockShell(page);
  const srv = { posts: [] as Body[], fail: "" };
  await page.route(/\/api\/connectors(\/.*)?(\?.*)?$/, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (!path.endsWith("/hq-rooms"))
      return route.fulfill({ json: { catalog: [MX], instances: [INST], disclosure: "" } });
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as Body;
      srv.posts.push(body);
      if (srv.fail) return route.fulfill({ status: 409, json: { detail: srv.fail } });
      const r = rooms.find((x) => x.id === body.room)!;
      Object.assign(r, { enabled: body.enabled, holds: body.enabled, why_not: null, guardrails: body.guardrails });
      for (const p of r.people) {
        const got = body.people.find((x) => x.id === p.id);
        Object.assign(p, { picked: !!got, guardrails: got?.guardrails ?? "" });
      }
      return route.fulfill({ json: { room: r } });
    }
    // As the server pages: the first page opens with every room that is on; a room that is off
    // stands on its own page.
    const at = Number(new URL(route.request().url()).searchParams.get("offset") ?? 0);
    const some = rooms.slice(at, at + size);
    const on = at ? [] : rooms.filter((r) => r.enabled && !some.includes(r));
    return route.fulfill({
      json: { rooms: [...on, ...some], next_offset: at + size < rooms.length ? at + size : null },
    });
  });
  await page.goto(settingsPath("ai-hq-connectors"));
  const s = page.getByTestId("connector-hq-rooms");
  await expect(s.getByTestId("connector-hq-room").first()).toBeVisible();
  return { srv, s };
}

test("a room and its people are picked, with guardrails for each, and saved", async ({ page }, info) => {
  const { srv, s } = await mock(page);
  const crew = s.getByTestId("connector-hq-room").first();
  await expect(crew.getByRole("checkbox")).toHaveCount(1); // off: nobody is offered yet
  await crew.getByRole("checkbox", { name: /Release crew/ }).check();
  const save = crew.getByRole("button", { name: "Save room" });
  await expect(save).toBeDisabled(); // nobody is picked by default
  await crew.getByRole("checkbox", { name: /Jordan/ }).check();
  await crew.getByLabel(/^Guardrails for this room/).fill("Only the webshop.");
  await crew.getByLabel(/^Guardrails for Jordan/).fill("No deploys.");
  const box = await crew.getByTestId("connector-hq-person").first().locator("label").first().boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await s.screenshot({ path: info.outputPath("rooms.png") });
  await save.click();
  await expect(save).toBeHidden();
  expect(srv.posts).toEqual([
    {
      room: "!crew:example.org",
      enabled: true,
      guardrails: "Only the webshop.",
      people: [{ id: "@jordan:example.org", guardrails: "No deploys." }],
      generation: 2,
    },
  ]);
  await expect(crew.getByLabel(/^Guardrails for Jordan/)).toHaveValue("No deploys.");
});

test("a refused save keeps what was typed and says why", async ({ page }) => {
  const { srv, s } = await mock(page);
  srv.fail = "@jordan:example.org isn't in that room now.";
  const crew = s.getByTestId("connector-hq-room").first();
  await crew.getByRole("checkbox", { name: /Release crew/ }).check();
  await crew.getByRole("checkbox", { name: /Jordan/ }).check();
  await crew.getByLabel(/^Guardrails for Jordan/).fill("No deploys.");
  await crew.getByRole("button", { name: "Save room" }).click();
  await expect(crew.getByRole("alert")).toHaveText(srv.fail);
  await expect(crew.getByLabel(/^Guardrails for Jordan/)).toHaveValue("No deploys.");
});

test("an encrypted room can't be picked; one that stopped holding is confirmed by saving", async ({ page }) => {
  const jordan = { ...person("Jordan"), picked: true };
  const { srv, s } = await mock(page, [
    room("!crew:example.org", "Release crew", [jordan], { enabled: true, why_not: "your password changed" }),
    room("!sec:example.org", "Secret", [], { unavailable: "encrypted, and the bot needs a session of its own for that: sign the bot in" }),
  ]);
  const [crew, secret] = [s.getByTestId("connector-hq-room").first(), s.getByTestId("connector-hq-room").last()];
  await expect(secret.getByRole("checkbox")).toBeDisabled();
  await expect(crew.getByRole("note")).toContainText("your password changed");
  await crew.getByRole("button", { name: "Save room" }).click();
  await expect(crew.getByRole("note")).toBeHidden();
  await crew.getByRole("checkbox", { name: /Release crew/ }).uncheck();
  await crew.getByRole("button", { name: "Save room" }).click();
  await expect.poll(() => srv.posts.map((p) => p.enabled)).toEqual([true, false]);
});

test("a room beyond the first page is switched off and on again, and shows it", async ({ page }) => {
  const jordan = { ...person("Jordan"), picked: true };
  const { srv, s } = await mock(
    page,
    [
      room("!a:example.org", "First", [person("Sam")]),
      room("!z:example.org", "Last", [jordan], { enabled: true, holds: true }),
    ],
    1,
  );
  const last = s.getByTestId("connector-hq-room").filter({ hasText: "Last" });
  const box = last.getByRole("checkbox", { name: /Last/ });
  const save = last.getByRole("button", { name: "Save room" });
  await expect(box).toBeChecked();
  await box.uncheck();
  await save.click();
  await expect(save).toBeHidden();
  await expect(box).not.toBeChecked();
  await box.check();
  await last.getByRole("checkbox", { name: /Jordan/ }).check();
  await save.click();
  await expect(save).toBeHidden();
  await expect(box).toBeChecked();
  expect(srv.posts.map((p) => p.enabled)).toEqual([false, true]);
});
