import { describe, expect, it } from "vitest";
import { changedFields, repinnedAction, usersByVersion } from "./specialistVersions";
import type { AutomationAction } from "../types/automations";
import type { SpecialistUsage, SpecialistVersion } from "../types/specialists";

const v = (n: number, o: Partial<SpecialistVersion> = {}): SpecialistVersion => ({
  version: n,
  title: "Reviewer",
  summary: "Reviews.",
  skills: [],
  engine: "claude-api",
  model: "m1",
  effort: "high",
  capacity: 2,
  created_at: 1,
  ...o,
});

const usage = (over: Partial<SpecialistUsage["groups"]> = {}): SpecialistUsage => ({
  specialist: "rev",
  current_version: 3,
  archived: false,
  groups: { missions: { rows: [] }, automations: { rows: [] }, sessions: { rows: [] }, ...over },
});

describe("changedFields", () => {
  it("names what changed from one version to the next, in field order", () => {
    const before = v(1);
    const after = v(2, { model: "m2", capacity: 3, skills: [{ id: "s", revision: "r" }] });
    expect(changedFields(before, after)).toEqual(["model", "skills", "capacity"]);
    expect(changedFields(before, v(2))).toEqual([]);
  });
});

describe("usersByVersion", () => {
  it("counts every pin, an automation once per version it pins", () => {
    const u = usage({
      missions: { rows: [{ version: 2 }, { version: 2 }] as never },
      automations: { rows: [{ version: 1, versions: [1, 3] }] as never },
      sessions: { rows: [{ version: 3 }] as never },
    });
    expect(Object.fromEntries(usersByVersion(u)!)).toEqual({ 1: 1, 2: 2, 3: 2 });
  });

  it("is unknown, never zero, when a group or a record could not be read", () => {
    expect(usersByVersion(null)).toBeNull();
    expect(usersByVersion(usage({ automations: { rows: [], unavailable: "locked" } }))).toBeNull();
    expect(usersByVersion(usage({ missions: { rows: [], skipped: 1 } }))).toBeNull();
  });
});

describe("repinnedAction", () => {
  const cur = v(3, { engine: "codex-api" });

  it("moves a Start a session pin to the current version and its agent", () => {
    const a = {
      kind: "start_session",
      engine: "claude-api",
      specialist: { specialist_id: "rev", version: 2 },
    } as unknown as AutomationAction;
    expect(repinnedAction(a, "rev", cur)).toMatchObject({
      engine: "codex-api",
      specialist: { specialist_id: "rev", version: 3 },
    });
    expect(repinnedAction(a, "other", cur)).toBeNull();
  });

  it("moves only this specialist's steps of a playbook run's team", () => {
    const a = {
      kind: "plugin",
      plugin: "run_playbook",
      inputs: { project_id: "p", team: { "o1.a": { id: "rev", version: 1 }, "o1.b": { id: "x", version: 4 } } },
    } as unknown as AutomationAction;
    const out = repinnedAction(a, "rev", cur) as unknown as { inputs: Record<string, unknown> };
    expect(out.inputs).toEqual({
      project_id: "p",
      team: { "o1.a": { id: "rev", version: 3 }, "o1.b": { id: "x", version: 4 } },
    });
    expect(repinnedAction(null, "rev", cur)).toBeNull();
  });
});
