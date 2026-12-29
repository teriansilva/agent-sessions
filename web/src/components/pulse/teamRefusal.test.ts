/** The team card says "Nothing was written." once (#2940): by the server's fact, in whatever
 *  language the sentence reads; a server older than the page sends none, and then its English. */
import { expect, test } from "vitest";
import { ApiError } from "../../lib/api";
import { refusalOf, refusalText } from "./teamRefusal";

const t = (id: string, values?: Record<string, unknown>) =>
  id === "missionPlan.team.nothingWritten" ? `${String(values?.text)}. Nothing was written.` : id;

test("a sentence the server says says it is shown as it is, in any language", () => {
  const de = "kein Schritt ließ sich zuweisen (x); es wurde nichts geschrieben";
  const r = refusalOf(new ApiError(422, de, { detail: de, code: "nothing_assignable", says_nothing_written: true }), null);
  expect(r).toMatchObject({ code: "nothing_assignable", saysNothingWritten: true });
  expect(refusalText(t, r)).toBe(`${de}.`);
});

test("a sentence that does not say it gets it added, whatever its words", () => {
  const r = refusalOf(new ApiError(422, "Schritt x ist kein Agentenschritt", { detail: "Schritt x ist kein Agentenschritt", code: "not_assignable" }), "s.x");
  expect(r.saysNothingWritten).toBeUndefined();
  expect(refusalText(t, r)).toBe("Schritt x ist kein Agentenschritt. Nothing was written.");
});

test("an older server's English is matched, for one release", () => {
  const en = "no step could be assigned (x); nothing was written";
  expect(refusalText(t, refusalOf(new ApiError(422, en, { detail: en, code: "nothing_assignable" }), null))).toBe(`${en}.`);
  expect(refusalText(t, { text: "a refusal." })).toBe("a refusal. Nothing was written.");
});
