/** Used by's updates write only over what the row showed (#2670 review 10445). */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import type { Automation } from "../../types/automations";
import type { SpecialistUsage, SpecialistVersion, UsageAutomation, UsageMission } from "../../types/specialists";
import { SpecialistUsedBy } from "./SpecialistUsedBy";

vi.mock("../../lib/api", async (orig) => {
  const real = await orig<typeof import("../../lib/api")>();
  return {
    ...real,
    api: {
      ...real.api,
      missionTeamChoices: vi.fn(),
      missionTeamOp: vi.fn(),
      automation: vi.fn(),
      patchAutomation: vi.fn(),
      specialistVersion: vi.fn(),
    },
  };
});

const mocked = vi.mocked(api);

const version = (n: number, engine: string): SpecialistVersion =>
  ({ version: n, engine, model: `m${n}`, effort: null, capacity: 1, skills: [], title: "Reviewer", summary: "", created_at: 0 }) as unknown as SpecialistVersion;

const step = (s: string, revision: number): UsageMission => ({
  kind: "mission",
  id: "m1",
  label: "Release",
  step: s,
  step_title: s,
  role: "assigned",
  version: 2,
  current: false,
  state: "draft",
  plan_revision: revision,
  approved: false,
  approved_revision: null,
  override: false,
  update: { available: true, reason: "" },
});

const auto = (revision: number): UsageAutomation => ({
  kind: "automation",
  id: "a1",
  label: "Nightly review",
  version: 2,
  versions: [2],
  current: false,
  where: ["start_session"],
  pins: [{ where: "start_session", version: 2 }],
  state: "off",
  revision,
  update: { available: true, reason: "" },
});

const usage = (missions: UsageMission[], automations: UsageAutomation[] = []): SpecialistUsage => ({
  specialist: "reviewer",
  current_version: 4,
  archived: false,
  groups: { missions: { rows: missions }, automations: { rows: automations }, sessions: { rows: [] } },
});

const choices = (revision: number) =>
  ({
    revision,
    candidates: {
      listing: `sha256:${String(revision).repeat(32).slice(0, 32)}`,
      choices: [{ index: 1, specialist: { id: "reviewer", version: 4 }, ok: true, reasons: [] }],
    },
  }) as unknown as Awaited<ReturnType<typeof api.missionTeamChoices>>;

function show(u: SpecialistUsage, versions: SpecialistVersion[] = [version(3, "claude")]) {
  render(
    <MemoryRouter>
      <SpecialistUsedBy sid="reviewer" usage={u} loadError="" versions={versions} onChanged={() => {}} />
    </MemoryRouter>,
  );
}

beforeEach(() => vi.clearAllMocks());

test("a step reassigned after the list was read is not written over: the update stops and says so", async () => {
  // Read at plan revision 4; the Team panel has since moved the plan to revision 5.
  mocked.missionTeamChoices.mockResolvedValue(choices(5));
  show(usage([step("review", 4)]));
  await userEvent.click(screen.getByTestId("used-by-update"));
  expect(await screen.findByText(/It changed since this list was read/)).toBeTruthy();
  expect(mocked.missionTeamOp).not.toHaveBeenCalled();
});

test("Update all does several steps of one mission, following only the revisions it made itself", async () => {
  mocked.missionTeamChoices.mockResolvedValueOnce(choices(4)).mockResolvedValueOnce(choices(5));
  mocked.missionTeamOp.mockResolvedValueOnce({ revision: 5, replayed: false }).mockResolvedValueOnce({ revision: 6, replayed: false });
  show(usage([step("review", 4), step("check", 4)]));
  await userEvent.click(screen.getByTestId("used-by-update-all"));
  await waitFor(() => expect(mocked.missionTeamOp).toHaveBeenCalledTimes(2));
  expect(mocked.missionTeamOp.mock.calls.map((c) => c[1].expected_revision)).toEqual([4, 5]);
});

test("Update all stops at a step whose plan someone else changed between its own updates", async () => {
  mocked.missionTeamChoices.mockResolvedValueOnce(choices(4)).mockResolvedValueOnce(choices(6));
  mocked.missionTeamOp.mockResolvedValueOnce({ revision: 5, replayed: false });
  show(usage([step("review", 4), step("check", 4)]));
  await userEvent.click(screen.getByTestId("used-by-update-all"));
  expect(await screen.findByText(/It changed since this list was read/)).toBeTruthy();
  expect(mocked.missionTeamOp).toHaveBeenCalledTimes(1);
});

test("an automation moves to exactly the version its button names, on that version's agent, even when the page's versions are older", async () => {
  // The page read v3 as current; the usage read says v4 (saved since in another window).
  mocked.specialistVersion.mockResolvedValue(version(4, "codex"));
  mocked.automation.mockResolvedValue({
    id: "a1",
    name: "Nightly review",
    revision: 7,
    action: { kind: "start_session", engine: "claude", specialist: { specialist_id: "reviewer", version: 2 } },
  } as unknown as Automation);
  mocked.patchAutomation.mockResolvedValue({} as Awaited<ReturnType<typeof api.patchAutomation>>);
  show(usage([], [auto(7)]));
  expect(screen.getByTestId("used-by-update").textContent).toContain("v4");
  await userEvent.click(screen.getByTestId("used-by-update"));
  await waitFor(() => expect(mocked.patchAutomation).toHaveBeenCalledTimes(1));
  expect(mocked.specialistVersion).toHaveBeenCalledWith("reviewer", 4);
  const sent = mocked.patchAutomation.mock.calls[0][1] as { revision: number; action: Record<string, unknown> };
  expect(sent.revision).toBe(7);
  expect(sent.action.specialist).toEqual({ specialist_id: "reviewer", version: 4 });
  expect(sent.action.engine).toBe("codex");
});

test("an automation edited after the list was read is not written over", async () => {
  mocked.specialistVersion.mockResolvedValue(version(4, "codex"));
  mocked.automation.mockResolvedValue({
    id: "a1",
    name: "Nightly review",
    revision: 8,
    action: { kind: "start_session", engine: "claude", specialist: { specialist_id: "reviewer", version: 2 } },
  } as unknown as Automation);
  show(usage([], [auto(7)]));
  await userEvent.click(screen.getByTestId("used-by-update"));
  expect(await screen.findByText(/It changed since this list was read/)).toBeTruthy();
  expect(mocked.patchAutomation).not.toHaveBeenCalled();
});
