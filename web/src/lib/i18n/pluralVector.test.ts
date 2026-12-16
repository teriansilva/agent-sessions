/** The plural/number vector the server is held to (#2614) is what this runtime's Intl says. A
 *  failure means Node's ICU changed a rule: regenerate with `node scripts/plural-vector.mjs` and
 *  fix `src/agent_sessions/i18n.py` until tests/test_i18n.py passes again. */
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
// @ts-expect-error — a plain .mjs build script, no type declarations.
import { OUT, render } from "../../../scripts/plural-vector.mjs";

test("the committed plural vector is this runtime's Intl", () => {
  expect(readFileSync(OUT, "utf8")).toBe((render as () => string)());
});
