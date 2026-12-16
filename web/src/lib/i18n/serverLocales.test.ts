/** The server renders from a COPY of the catalogs (#2614, `scripts/emit-locales.mjs`). A copy that
 *  drifts is a server speaking a different language list than the app, so it is regenerated here
 *  and compared byte for byte. Fix a failure with `node scripts/emit-locales.mjs`. */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, test } from "vitest";
// @ts-expect-error — a plain .mjs build script, no type declarations.
import { OUT, localeFiles } from "../../../scripts/emit-locales.mjs";

const files = (localeFiles as () => Record<string, string>)();

test.each(Object.keys(files))("%s is the app's", (name) => {
  const p = join(OUT as string, name);
  expect(existsSync(p), `${name} is committed`).toBe(true);
  expect(readFileSync(p, "utf8")).toBe(files[name]);
});

test("nothing stale sits beside them", () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? walk(p) : [relative(OUT as string, p)];
    });
  expect(walk(OUT as string).sort()).toEqual(Object.keys(files).sort());
});
