/** The literal ratchet (#2614 L0): pinned `en-US`/`en-GB` locales, hand-made "ago" strings and
 *  `=== 1 ?` plurals, counted per area. A count may only go down. When it does, lower the baseline
 *  to the printed value in the same PR, so the gain can't be spent again. The formatting PRs of
 *  L1 bring each area to zero by moving it onto `lib/i18n/format.ts`. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { expect, test } from "vitest";
import baseline from "./literals.baseline.json";
import { areaOf, isCode, LITERALS } from "./literals";

const SRC = resolve(process.cwd(), "src");
const EXEMPT = new Set(["lib/i18n/format.ts", "lib/i18n/literals.ts"]);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

function count(): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const f of sources(SRC)) {
    const rel = relative(SRC, f);
    if (EXEMPT.has(rel)) continue;
    for (const line of readFileSync(f, "utf8").split("\n")) {
      if (!isCode(line)) continue;
      for (const [name, re] of Object.entries(LITERALS)) {
        if (!re.test(line)) continue;
        const area = (out[name] ??= {});
        area[areaOf(rel)] = (area[areaOf(rel)] ?? 0) + 1;
      }
    }
  }
  for (const name of Object.keys(LITERALS)) out[name] = Object.fromEntries(Object.entries(out[name] ?? {}).sort());
  return out;
}

const now = count();
const base = baseline as Record<string, Record<string, number>>;

test.each(Object.keys(LITERALS))("%s: no area grows", (name) => {
  const grown = Object.entries(now[name]).filter(([area, n]) => n > (base[name]?.[area] ?? 0));
  expect(grown, `use lib/i18n/format.ts instead; counts now ${JSON.stringify(now[name])}`).toEqual([]);
});

test("the baseline is tight: a count that went down is lowered in the same PR", () => {
  expect(base, "set src/lib/i18n/literals.baseline.json to this").toEqual(now);
});

test("the ratchet is not vacuous: each pattern catches its shape and spares the right one", () => {
  const hits = (name: string, s: string) => LITERALS[name].test(s);
  expect(hits("pinned-locale", 'd.toLocaleDateString("en-GB")')).toBe(true);
  expect(hits("pinned-locale", "formatDate(d)")).toBe(false);
  expect(hits("ago-literal", "return `${m} mins ago`;")).toBe(true);
  expect(hits("ago-literal", '  return m + " ago";')).toBe(true);
  expect(hits("ago-literal", "const agony = 1;")).toBe(false);
  expect(hits("plural-ternary", '`${n} file${n === 1 ? "" : "s"}`')).toBe(true);
  expect(hits("plural-ternary", "n === 1 ? one : many")).toBe(false);
  expect(isCode("  // 5 mins ago")).toBe(false);
  expect(areaOf("components/hq/HqPane.tsx")).toBe("components/hq");
  expect(areaOf("routes/Dashboard.tsx")).toBe("routes");
});
