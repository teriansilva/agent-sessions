import { expect, test } from "vitest";

import { askStepLabel } from "./askStep";

test("the read-only usage, fleet and settings tools say what they are doing (#1554)", () => {
  expect(askStepLabel({ step: "tool", tool: "agent_usage" })).toBe("Reading agent usage…");
  expect(askStepLabel({ step: "tool", tool: "fleet_status" })).toBe(
    "Counting your sessions and missions…",
  );
  expect(askStepLabel({ step: "tool", tool: "read_settings" })).toBe("Reading your settings…");
  // An unknown tool still reads as a lookup.
  expect(askStepLabel({ step: "tool", tool: "something_new" })).toBe("Looking it up…");
});

test("the search says what it searched: matching sessions, or only recent ones (#2028)", () => {
  // No keyword hit: the slice is recency padding, never "150 sessions".
  expect(askStepLabel({ step: "catalog", sessions: 150, missions: 0, hits: 0 })).toBe(
    "Searching your recent sessions…",
  );
  expect(askStepLabel({ step: "catalog", sessions: 150, missions: 4, hits: 3, missionHits: 0 })).toBe(
    "Searching 3 matching sessions and your recent ones…",
  );
  // Hits above the cap fill the slice: nothing was padded.
  expect(askStepLabel({ step: "catalog", sessions: 150, missions: 0, hits: 150 })).toBe(
    "Searching 150 matching sessions…",
  );
  expect(askStepLabel({ step: "catalog", sessions: 40, missions: 2, hits: 0, missionHits: 1 })).toBe(
    "Searching 1 matching mission and your recent ones…",
  );
  // An older server's event, without `hits`, keeps the earlier wording.
  expect(askStepLabel({ step: "catalog", sessions: 150, missions: 2 })).toBe(
    "Searching 150 sessions and 2 missions…",
  );
  expect(askStepLabel({ step: "classify" })).toBe("Reading your question…");
});

test("a changed approach reads as the watcher's own strategy (#2136)", () => {
  expect(askStepLabel({ step: "replan", text: "decide from the list, then propose the cards" })).toBe(
    "Changing approach: decide from the list, then propose the cards",
  );
});

test("waiting out the AI endpoint's limit says what it waits for, in a short line (#2480)", () => {
  const words = (limit?: string) => askStepLabel({ step: "busy", limit });
  expect(words("parallel")).toBe("AI busy · waiting…");
  expect(words("tokens")).toBe("AI token limit · waiting…");
  expect(words("requests")).toBe("AI rate limit · waiting…");
  expect(words("rate")).toBe("AI rate limit · waiting…");
  // The call screen, and a limit a newer server names.
  expect(words()).toBe("AI busy · waiting…");
  expect(words("something_new")).toBe("AI busy · waiting…");
});
