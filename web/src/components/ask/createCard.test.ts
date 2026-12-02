/** "Create the card" (#2475): what the page may claim about its own request, and what the empty
 *  step shows. Only the server's own `asked: false` lets it say HQ was not asked. */
import { describe, expect, test } from "vitest";

import { ApiError } from "../../lib/api";
import type { AskStep, AskStepList } from "../../types/api";
import {
  afterFailure,
  emptySlot,
  provenUnasked,
  stillUncertain,
  turnIdFor,
  type CreateAttempt,
} from "./createCard";

const step = (over: Partial<AskStep> = {}): AskStep => ({
  sid: "s00000002",
  n: 2,
  title: "t",
  detail: "",
  needs: [],
  state: "now",
  reason: "",
  outcome: "",
  cards: [],
  settled_at: null,
  no_card: true,
  ...over,
});
const list = (over: Partial<AskStepList> = {}, s: AskStep = step()): AskStepList => ({
  id: "c".repeat(16),
  revision: 2,
  title: "L",
  status: "active",
  current: "s00000002",
  drawn_at_turn: "t1",
  created_turn: "t1",
  owed: false,
  steps: [s],
  ...over,
});
const want = { list_id: "c".repeat(16), revision: 2, sid: "s00000002" };
const attempt = (over: Partial<CreateAttempt> = {}): CreateAttempt => ({
  ...want,
  turnId: "T",
  state: "uncertain",
  detail: "",
  ...over,
});

describe("what a failed request proves", () => {
  test.each([
    ["the server's own word", new ApiError(409, "the steps changed", { asked: false }), true],
    ["a stored turn", new ApiError(409, "running elsewhere", { asked: true }), false],
    ["a refusal that does not say", new ApiError(409, "x", {}), false],
    ["a gateway's 503", new ApiError(503, "x"), false],
    ["a dropped stream", new ApiError(502, "The connection dropped"), false],
    ["no network", new TypeError("Failed to fetch"), false],
  ])("%s", (_n, err, proven) => expect(provenUnasked(err)).toBe(proven));

  test("a first proven refusal is a refusal; after a lost answer it proves nothing", () => {
    const f = { proven: true, detail: "the steps changed" };
    expect(afterFailure(attempt(), { ...f, retry: false })).toMatchObject({
      state: "refused",
      detail: "the steps changed",
    });
    expect(afterFailure(attempt(), { ...f, retry: true })).toMatchObject({
      state: "uncertain",
      detail: "",
    });
    expect(afterFailure(attempt(), { ...f, proven: false, retry: false }).state).toBe("uncertain");
  });
});

describe("the turn id of a press", () => {
  const fresh = () => "NEW";
  test("an uncertain request for the same step keeps its id", () =>
    expect(turnIdFor(attempt(), want, new Set(["other"]), fresh)).toEqual({ turnId: "T", retry: true }));
  test.each([
    ["nothing before", null, want],
    ["a proven refusal", attempt({ state: "refused" }), want],
    ["another revision", attempt(), { ...want, revision: 3 }],
    ["another step", attempt(), { ...want, sid: "s00000003" }],
  ])("%s takes a new one", (_n, a, w) =>
    expect(turnIdFor(a, w, new Set(), fresh)).toEqual({ turnId: "NEW", retry: false }));
  test("its turn was seen settled: a new one, never a replay of the old answer", () =>
    expect(turnIdFor(attempt(), want, new Set(["T"]), fresh)).toEqual({
      turnId: "NEW",
      retry: false,
    }));
});

describe("uncertainty ends when the server settles it", () => {
  const none = new Set<string>();
  test("still open", () => expect(stillUncertain(attempt(), none, [list()])).toBe(true));
  test.each([
    ["its turn is there", new Set(["T"]), list()],
    ["the list was revised", none, list({ revision: 3 })],
    ["another step is current", none, list({ current: "s00000003" })],
    ["the step has a card", none, list({}, step({ cards: ["p"], no_card: undefined }))],
    ["the list is gone", none, list({ id: "d".repeat(16) })],
  ])("%s", (_n, ids, l) => expect(stillUncertain(attempt(), ids, [l])).toBe(false));
  test("a refusal is not uncertain", () =>
    expect(stillUncertain(attempt({ state: "refused" }), none, [list()])).toBe(false));
});

describe("the empty slot", () => {
  const o = { writing: false, attempt: null, uncertain: false };
  test.each([
    ["no card", list(), step(), o, "empty"],
    ["HQ has not answered yet", list(), step({ no_card: undefined }), o, null],
    ["a running request", list(), step({ no_card: undefined }), { ...o, writing: true }, "writing"],
    ["it has a card", list(), step({ cards: ["p"] }), { ...o, writing: true }, null],
    ["held", list({ status: "held" }), step({ state: "held" }), o, null],
    ["ended", list({ status: "ended", current: null }), step(), o, null],
    ["not current", list({ current: "s00000009" }), step(), o, null],
    ["refused", list(), step(), { ...o, attempt: attempt({ state: "refused" }) }, "refused"],
    [
      "another step's refusal",
      list(),
      step(),
      { ...o, attempt: attempt({ state: "refused", sid: "s00000009" }) },
      "empty",
    ],
    ["uncertain", list(), step(), { ...o, attempt: attempt(), uncertain: true }, "uncertain"],
  ] as const)("%s", (_n, l, s, opts, slot) => expect(emptySlot(l, s, opts)).toBe(slot));
});
