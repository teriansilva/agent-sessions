import { describe, expect, it } from "vitest";

import { bodyFromForm } from "../../lib/automations";
import type { AskCanvasStart } from "../../types/api";
import type { Automation } from "../../types/automations";
import type { FlowNode } from "../../types/flowNodes";
import type { FlowStarts } from "../../types/flowChanges";
import { canvasDigest, canvasText, putStarts, type StartsNow } from "./hqStarts";
import { newStart, startsOf, type StartEdits } from "./startEdits";

const DAILY = { kind: "schedule" as const, cadence: { kind: "daily" as const, time: "07:00" }, tz: "UTC" };
const HOOK = { kind: "webhook" as const, webhook_id: "w1", when: [{ path: "action", op: "is" as const, value: "opened" }] };
const saved = (id: string, trigger: Automation["trigger"] = DAILY): Automation =>
  ({
    id,
    name: `Start ${id}`,
    revision: 3,
    trigger,
    action: {
      kind: "plugin",
      plugin: "run_playbook",
      inputs: { project_id: "p1", flow_id: "main", team: { build: { specialist_id: "s1", version: 1 } }, start: "approval", per_item: 1, close: "operator" },
    },
    policy: { concurrency: "skip", max_concurrent: 2, max_runs_per_day: 7, pause_after_failures: 3, expires_at: null },
  }) as unknown as Automation;
const read = (...all: Automation[]): FlowStarts => ({
  starts: all.map((a) => ({
    id: a.id, name: a.name, flow_id: "main", project_id: "p1", revision: a.revision, enabled: true,
    state: "on" as never, reapproval_reason: "", trigger: a.trigger!,
  })),
  projects: [{ id: "p1", name: "Shop", ready: true, reason: null }],
  unreadable: 0,
});
const now = (all: Automation[], edits: StartEdits = {}): StartsNow => ({
  edits,
  read: read(...all),
  automations: Object.fromEntries(all.map((a) => [a.id, a])),
  teams: { p1: { main: { build: { id: "s9", version: 2 } } } },
  tz: "UTC",
});
const row = (r: Partial<AskCanvasStart>): AskCanvasStart => ({ op: "add", ref: "k1", flow: "main", name: "Mornings", ...r });

describe("the starts HQ drafts", () => {
  it("adds one in the only project there is, and leaves an unnamed webhook open", () => {
    const out = putStarts([row({ trigger: DAILY }), row({ ref: "k2", name: "An issue", trigger: { kind: "webhook", webhook_id: "" } })], now([]));
    expect(out.list.map((c) => `${c.kind} ${c.what} ${c.name}`)).toEqual(["new start Mornings", "new start An issue"]);
    expect(out.edits.k1).toMatchObject({ op: "create", flow: "main", form: { projectId: "p1", playFlow: "main", time: "07:00", playTeam: { build: { id: "s9", version: 2 } } } });
    const shown = startsOf(read(), out.edits, "main", null, out.marks);
    expect(shown.map((s) => [s.name, s.hq, !!s.problem])).toContainEqual(["An issue", "new", true]);
  });

  it("changes only what HQ named", () => {
    const a = saved("a1", HOOK);
    const out = putStarts([row({ op: "change", ref: "a1", name: a.name, revision: 3, new_name: "Renamed" })], now([a]));
    const edit = out.edits.a1;
    expect(edit).toMatchObject({ op: "change", revision: 3 });
    if (edit.op !== "change") throw new Error();
    const body = bodyFromForm(edit.form);
    expect(body).toMatchObject({ name: "Renamed", trigger: HOOK, policy: { max_runs_per_day: 7 } });
    expect(body.action).toMatchObject({ inputs: { team: { build: { specialist_id: "s1" } } } });
    expect(out.marks).toEqual({ a1: "changed" });
  });

  it("keeps a webhook's conditions unless another kind of start takes its place", () => {
    const a = saved("a1", HOOK);
    const to = (trigger: AskCanvasStart["trigger"]) => {
      const e = putStarts([row({ op: "change", ref: "a1", revision: 3, trigger })], now([a])).edits.a1;
      return e?.op === "change" ? bodyFromForm(e.form).trigger : null;
    };
    expect(to({ kind: "webhook", webhook_id: "w2" })).toEqual({ ...HOOK, webhook_id: "w2" });
    expect(to({ kind: "webhook", webhook_id: "" })).toBeNull(); // nothing changes
    expect(to(DAILY)).toEqual(DAILY);
  });

  it("goes over what the operator edited, and takes a removed one away", () => {
    const [a, b] = [saved("a1"), saved("b1")];
    const first = putStarts([row({ op: "change", ref: "a1", revision: 3, new_name: "Mine" })], now([a, b])).edits;
    const out = putStarts(
      [row({ op: "change", ref: "a1", revision: 3, trigger: { kind: "manual" } }), row({ op: "remove", ref: "b1", revision: 3, name: b.name })],
      now([a, b], first),
    );
    expect(out.edits.a1).toMatchObject({ op: "change", form: { name: "Mine", triggerKind: "manual" } });
    expect(out.edits.b1).toEqual({ op: "remove", revision: 3, flow: "main", name: "Start b1" });
    const fresh = putStarts([row({ trigger: DAILY })], now([]));
    expect(putStarts([row({ op: "remove" })], { ...now([]), edits: fresh.edits }).edits).toEqual({});
  });

  it("changes nothing twice, and names what is gone", () => {
    const a = { ...saved("a1"), name: "Mornings" };
    expect(putStarts([row({ trigger: DAILY })], now([a])).list).toEqual([]); // saved meanwhile
    const once = putStarts([row({ trigger: DAILY })], now([]));
    expect(putStarts([row({ trigger: DAILY })], { ...now([]), edits: once.edits }).list).toEqual([]);
    const out = putStarts([row({ op: "change", ref: "gone", name: "Old one", revision: 1, new_name: "x" })], now([]));
    expect([out.lost, out.list, out.edits]).toEqual([["Old one"], [], {}]);
  });
});

describe("the canvas as a message carries it", () => {
  const part = { type: "start:schedule", source: "start", op: "schedule" } as unknown as FlowNode;
  const a = newStart(part, "A", "main", "UTC", []);
  const at = (files: Record<string, string>, starts: StartEdits) => canvasText({ id: "x", revision: "r", files, starts });

  it("is one text for one canvas, in whatever order it was edited", () => {
    const one = at({ b: "2", a: "1" }, { k2: a, k1: a });
    expect(at({ a: "1", b: "2" }, { k1: a, k2: a })).toBe(one);
    expect(canvasDigest(at({ a: "1", b: "3" }, { k1: a, k2: a }))).not.toBe(canvasDigest(one));
    expect(JSON.parse(one).starts[0]).toMatchObject({ op: "create", ref: "k1", name: "A", config: { name: "A" } });
    expect(JSON.parse(one).starts[0].needs).toBeTruthy();
  });

  it("says no start of a playbook that was never saved", () => {
    expect(JSON.parse(canvasText({ id: "x", revision: null, files: {}, starts: { k: a } })).starts).toEqual([]);
  });
});
