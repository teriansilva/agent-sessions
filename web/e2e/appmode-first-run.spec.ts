import { expect, test } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PY_STACK_AVAILABLE, startStack, type Stack } from "./appmode";
import { HOOK_TIMEOUT_MS } from "./harness";

/** First-run setup (#2624) against the REAL backend, on a home that has never been set up.
 *
 *  What this proves that the mocked `first-run-workflow.spec.ts` cannot: the server's own
 *  `GET /api/workflows/definitions` is what the last step shows, a fresh install really has no
 *  projects folder, **Create ~/BattleLab** really makes the folder and really saves
 *  `project_roots` (after which the server itself stops reporting the need), and leaving setup
 *  records `onboarded` in the prefs file so it does not come back.
 *
 *  What it does NOT prove: an install and a first run. This stack's agent is a terminal stand-in
 *  (`e2e/fake-agent.sh`); a workflow needs an API agent that can start unattended, and the stack
 *  has no stand-in for one. So the test asserts whatever the server says is missing and never
 *  presses Set up. The installer's own contract (one install per request id, a rejoin, a refusal)
 *  is pinned server-side in `tests/test_workflows.py`. */
test.describe.configure({ mode: "serial" });
test.setTimeout(120_000);
test.skip(!PY_STACK_AVAILABLE, "needs the Python stack (uv)");

let stack: Stack;
test.beforeAll(async () => {
  test.setTimeout(HOOK_TIMEOUT_MS);
  stack = await startStack();
  // What the installer leaves behind: setup not done yet, and nothing else. (Without the key
  // the server infers "already set up" from the stack's seeded session.)
  const config = join(stack.home, ".config", "agent-sessions");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "prefs.json"), JSON.stringify({ onboarded: false }));
});
test.afterAll(async () => {
  await stack?.stop();
});

interface Need {
  code: string;
}
interface Definitions {
  definitions: { id: string; title: string; needs: Need[]; mission?: unknown }[];
}

function prefsOnDisk(): Record<string, unknown> {
  const file = join(stack.home, ".config", "agent-sessions", "prefs.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
}

test("a fresh install: four steps, the server's own needs, a real projects folder, and setup stays done", async ({
  page,
}) => {
  const origin = `http://127.0.0.1:${stack.appPort}`;
  const read = async (): Promise<Definitions> => {
    const res = await page.request.get(`${origin}/api/workflows/definitions`);
    expect(res.status()).toBe(200);
    return (await res.json()) as Definitions;
  };
  // The first-run step offers only items that need nothing set up first: a mission item (a
  // deployed playbook and a team) is not one of them (#2653), so its needs are not shown here.
  const codes = (d: Definitions) =>
    [...new Set(d.definitions.filter((x) => !x.mission).flatMap((x) => x.needs.map((n) => n.code)))].sort();

  const before = await read();
  expect(before.definitions.length).toBeGreaterThan(0);
  // A fresh home has no projects folder; the server says so on its own.
  expect(codes(before)).toContain("project_root");
  expect(prefsOnDisk()).toEqual({ onboarded: false });
  expect(existsSync(join(stack.home, "BattleLab"))).toBe(false);

  await page.goto(`${origin}/`);
  const dialog = page.getByRole("dialog", { name: "Set up BattleLab" });
  const rail = dialog.getByRole("navigation", { name: "Setup steps" });
  for (const label of ["Secure", "Agents", "AI", "First workflow"]) await expect(rail).toContainText(label);
  await expect(rail).not.toContainText(/Tour|Launch|HQ contact|Connect HQ|First project|Your system/);

  // Nothing is picked for analytics, and moving on saves no decision.
  await expect(dialog.getByRole("radio", { name: "Share usage analytics" })).not.toBeChecked();
  await expect(dialog.getByRole("radio", { name: "Don’t share" })).not.toBeChecked();
  await dialog.getByRole("button", { name: /^continue/i }).click();
  await expect(dialog.getByRole("heading", { name: "Your agents" })).toBeVisible();
  await dialog.getByRole("button", { name: /^next/i }).click();
  await expect(dialog.getByRole("heading", { name: "Set up your AI" })).toBeVisible();
  await dialog.getByRole("button", { name: /i'll do this later/i }).click();
  await expect(dialog.getByTestId("setup-workflow-step")).toBeVisible();
  expect(prefsOnDisk().analytics_consent).toBeUndefined();

  // The step shows exactly what the server reported, one notice per need.
  const needs = dialog.getByTestId("setup-workflow-needs");
  await expect(needs.locator("[data-need]")).toHaveCount(codes(before).length);
  for (const code of codes(before)) await expect(needs.locator(`[data-need="${code}"]`)).toBeVisible();
  // Nothing was made by getting here.
  expect(existsSync(join(stack.home, "BattleLab"))).toBe(false);
  expect(prefsOnDisk().project_roots ?? []).toEqual([]);

  await dialog.getByTestId("setup-workflow-make-folder").click();
  await expect(needs.locator('[data-need="project_root"]')).toHaveCount(0);

  // A real folder, a real pref, and the server no longer reports the need.
  const made = join(stack.home, "BattleLab");
  expect(statSync(made).isDirectory()).toBe(true);
  expect(prefsOnDisk().project_roots).toEqual([made]);
  const after = await read();
  expect(codes(after)).not.toContain("project_root");
  // What is left on screen is what the server still reports (an API agent, on this stack).
  if (codes(after).length === 0) {
    await expect(dialog.getByTestId("workflow-card")).toHaveCount(after.definitions.filter((x) => !x.mission).length);
  } else {
    await expect(needs.locator("[data-need]")).toHaveCount(codes(after).length);
  }

  // Leaving without a workflow is allowed, is recorded, and setup does not come back.
  await dialog.getByTestId("setup-workflow-finish").click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => prefsOnDisk().onboarded).toBe(true);
  await page.reload();
  await expect(page.getByRole("navigation", { name: "Setup steps" })).toHaveCount(0);
});
