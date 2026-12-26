import { expect, test } from "vitest";
import { mentionAt as appMentionAt } from "../components/rooms/roomModel";
import { mentionAt } from "./mention";

test("mentionAt reads the @partial at the caret", () => {
  expect(mentionAt("hi @ma", 6)).toEqual({ start: 3, query: "ma" });
  expect(mentionAt("mail@ma", 7)).toBeNull();
});

test("the visitor's copy reads mentions exactly as the operator's room box does", () => {
  for (const [text, caret] of [
    ["hi @ma", 6],
    ["mail@ma", 7],
    ["@", 1],
    ["café@pi", 7],
    ["café @pi", 8],
    ["a @@b", 5],
    ["x @Bot-1_z", 10],
  ] as const) {
    expect(mentionAt(text, caret)).toEqual(appMentionAt(text, caret));
  }
});
