import { expect, test } from "vitest";
import { asIs } from "./asIs";
import { countUiText } from "./uiText";

/** `asIs` (#2614 L1) changes nothing at run time and is the one way the ratchet skips a literal. */

test("returns what it is given, unchanged", () => {
  expect(asIs("JetBrains Mono")).toBe("JetBrains Mono");
});

test("the ratchet counts the same text without it and skips it with it", () => {
  expect(countUiText("a.ts", `const x = { label: "Solarized Dark" };`)).toBe(1);
  expect(countUiText("a.ts", `const x = { label: asIs("Solarized Dark") };`)).toBe(0);
  expect(countUiText("a.tsx", `const x = <p>{asIs("Command & Code")}</p>;`)).toBe(0);
});

test("only the string inside asIs is skipped: the values given to t() still count", () => {
  expect(countUiText("a.ts", `const s = t("x.y", { label: "Shown to a reader" });`)).toBe(1);
  expect(countUiText("a.ts", `const s = asIs([{ text: "Shown to a reader" }]);`)).toBe(1);
});
