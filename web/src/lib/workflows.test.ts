import { describe, expect, it } from "vitest";

import {
  answersBody,
  forgetRequestId,
  formatSchedule,
  heldRequestId,
  initialAnswers,
  missingAnswers,
  newRequestId,
  parseSchedule,
  resultLine,
  runState,
  scheduleLine,
  statusWord,
} from "./workflows";
import type { Workflow, WorkflowDefinition } from "../types/workflows";

const DEFN: Pick<WorkflowDefinition, "questions"> = {
  questions: [
    { name: "targets", type: "lines", label: "What should I watch?", required: true },
    { name: "when", type: "schedule", label: "How often?", required: false, default: "daily 08:00" },
    { name: "note", type: "text", label: "Anything else?", required: false },
  ],
};

function wf(over: Partial<Workflow> = {}): Workflow {
  return {
    id: "02cdbcc4017e08eb",
    definition_id: "watch-a-price",
    title: "Watch a price",
    state: "ready",
    status: "on",
    error: "",
    engine: "claude-api",
    project_id: "p-1",
    automation_id: "a-1",
    folder: "/home/u/projects/watch-a-price-02cdbcc4",
    trigger: { kind: "schedule", cadence: { kind: "daily", time: "08:00" }, tz: "UTC" },
    paused_reason: "",
    next_run_at: null,
    first_run: "",
    latest: null,
    drift: null,
    limits: { max_runs_per_day: 24, pause_after_failures: 3, max_run_minutes: 30 },
    created_at: 0,
    ...over,
  };
}

describe("a schedule answer", () => {
  it.each(["hourly", "daily 08:00", "weekly fri 18:30"])("round-trips %s", (raw) => {
    expect(formatSchedule(parseSchedule(raw))).toBe(raw);
  });

  it("falls back to every day at 08:00 for anything it can't read", () => {
    for (const raw of [undefined, "", "*/5 * * * *", "weekly someday 08:00", "daily 25:00"])
      expect(formatSchedule(parseSchedule(raw))).toBe("daily 08:00");
  });

  it("keeps the time when the frequency changes and comes back", () => {
    const weekly = parseSchedule("weekly wed 07:15");
    expect(formatSchedule({ ...weekly, every: "daily" })).toBe("daily 07:15");
  });
});

describe("the form's answers", () => {
  it("starts from each question's default and sends lists as lists, empty optionals not at all", () => {
    const start = initialAnswers(DEFN);
    expect(start).toEqual({ targets: "", when: "daily 08:00", note: "" });
    expect(missingAnswers(DEFN, start).map((q) => q.name)).toEqual(["targets"]);
    const filled = { ...start, targets: " a \n\n b\n" };
    expect(missingAnswers(DEFN, filled)).toEqual([]);
    expect(answersBody(DEFN, filled)).toEqual({ targets: ["a", "b"], when: "daily 08:00" });
  });

  it("starts a change from the saved answers", () => {
    expect(initialAnswers(DEFN, { targets: ["a", "b"], when: "hourly" })).toEqual({
      targets: "a\nb",
      when: "hourly",
      note: "",
    });
  });

  it("makes a request id the server accepts, different each time", () => {
    const a = newRequestId();
    expect(a).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(newRequestId()).not.toBe(a);
  });
});

describe("a row's words", () => {
  const NOW = new Date(2026, 11, 14, 12, 0).getTime() / 1000;

  it("says the schedule, the last run and the next one", () => {
    const at = new Date(2026, 11, 14, 10, 42).getTime() / 1000;
    const next = new Date(2026, 11, 15, 8, 0).getTime() / 1000;
    const w = wf({
      next_run_at: next,
      latest: { run_id: "r", at, result_class: "ok", reason: "", session_key: "claude-api:x", result: null },
    });
    expect(scheduleLine(w, NOW)).toBe("Daily 08:00 · last run 10:42 today · next 08:00 tomorrow");
  });

  it("puts the result first, and never hides an unfinished setup, a drift or an uncertain first run", () => {
    expect(resultLine(wf())).toBe("No run yet.");
    expect(resultLine(wf({ first_run: "uncertain" }))).toMatch(/may have started/);
    expect(resultLine(wf({ state: "partial", error: "the folder already exists" }))).toBe(
      "the folder already exists",
    );
    const drift = { part: "schedule", detail: "Its schedule was edited in Workflows → Automations.", missing: false, confirm: false };
    expect(resultLine(wf({ drift }))).toBe(drift.detail);
    expect(resultLine(wf({ drift: { ...drift, confirm: true } }))).toMatch(/paused until you confirm/);
    const latest = { run_id: "r", at: 1, reason: "agent refused", session_key: null, result: null };
    expect(resultLine(wf({ latest: { ...latest, result_class: "failed" } }))).toBe(
      "The last run failed: agent refused",
    );
    expect(
      resultLine(wf({ latest: { ...latest, result_class: "ok", result: { kind: "report", text: "3 prices, 1 drop" } } })),
    ).toBe("3 prices, 1 drop");
  });

  it("says what the latest run is doing: at work, waiting on you, refused, or stopped", () => {
    const latest = { run_id: "r", at: 1, result_class: "ok", reason: "session started and briefed", session_key: "claude-api:x", result: null };
    // Its outcome is "ok" from the moment it was briefed: only `open` says it is still at work.
    expect(resultLine(wf({ latest: { ...latest, open: true } }))).toBe("A run is in progress.");
    expect(runState(wf({ latest: { ...latest, open: true, request: "asked", request_at: 5 } }))).toBe("asked");
    expect(resultLine(wf({ latest: { ...latest, open: true, request: "asked" } }))).toBe(
      "A run asked to use a tool and waits for your answer.",
    );
    expect(resultLine(wf({ latest: { ...latest, request: "refused", request_wait_minutes: 10 } }))).toBe(
      "A tool request got no answer for 10 minutes and was refused, so the last run ended without a result.",
    );
    expect(resultLine(wf({ latest: { ...latest, stopped: "stopped after 30 minutes" } }))).toBe(
      "The last run was stopped after 30 minutes, before it finished.",
    );
    // A confirmed stop is final, though its session is listed open until the close sweep settles
    // it and a request it once waited on is still on record.
    const stopped = { ...latest, open: true, request: "asked" as const, stopped: "stopped after 30 minutes" };
    expect(runState(wf({ latest: stopped }))).toBe("stopped");
    expect(resultLine(wf({ latest: stopped }))).toBe("The last run was stopped after 30 minutes, before it finished.");
    // Its agent stopped with an error (a usage limit): said with the agent's own line, and
    // final even while the session is still listed open.
    const failed = { ...latest, open: true, agent_error: "You've hit your weekly limit" };
    expect(runState(wf({ latest: failed }))).toBe("failed");
    expect(resultLine(wf({ latest: failed }))).toBe(
      "The last run made no report: its agent stopped with an error. It said: “You've hit your weekly limit”",
    );
    expect(resultLine(wf({ latest: { ...latest, agent_error: "" } }))).toBe(
      "The last run made no report: its agent stopped with an error.",
    );
    expect(runState(wf({ latest: { ...latest, agent_error: null } }))).toBeNull();
    // A run that published its result is that result, whatever it asked for on the way.
    const done = { ...latest, request: "refused" as const, result: { kind: "report" as const, text: "3 prices" } };
    expect(resultLine(wf({ latest: done }))).toBe("3 prices");
    expect(runState(wf({ latest: done }))).toBeNull();
    expect(resultLine(wf({ latest }))).toBe("The last run finished without a report.");
  });

  it("has a word for every status and survives one it does not know", () => {
    expect(statusWord("needs_confirm")).toEqual({ word: "Needs your confirmation", tone: "degraded" });
    expect(statusWord("later-thing")).toEqual({ word: "later-thing", tone: "idle" });
  });
});

describe("an install id held for a form its host can unmount (#2624)", () => {
  it("is the same id on every mount for one place and workflow, until the install answers", () => {
    window.sessionStorage.clear();
    const first = heldRequestId("first-run", "watch-a-price");
    expect(first).toMatch(/^wf-[0-9a-f]{24}$/);
    expect(heldRequestId("first-run", "watch-a-price")).toBe(first);
    // Another workflow, or the same one somewhere else, is another operation.
    expect(heldRequestId("first-run", "keep-a-report")).not.toBe(first);
    expect(heldRequestId("project:/home/u/x", "watch-a-price")).not.toBe(first);
    forgetRequestId("first-run", "watch-a-price");
    expect(heldRequestId("first-run", "watch-a-price")).not.toBe(first);
  });

  it("never hands back a stored value the server would refuse", () => {
    window.sessionStorage.clear();
    window.sessionStorage.setItem("bl-workflow-setup:first-run:x", "<script>");
    expect(heldRequestId("first-run", "x")).toMatch(/^wf-[0-9a-f]{24}$/);
  });
});
