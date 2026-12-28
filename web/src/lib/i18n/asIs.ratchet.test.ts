/** The `asIs` ratchet (#2614 L1): `asIs(…)` is the one way past the English-literal ratchet
 *  (`uiText.ratchet.test.ts`), so its call sites are counted per file and the counts may only go
 *  down: later copy can't skip the catalogs through it unnoticed. Raising a count is an exception a
 *  reviewer sees in `asIs.baseline.json`, with its reason from `asIs.ts` in the PR. When a count
 *  goes down, lower the baseline in the same PR. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";
import baseline from "./asIs.baseline.json";

const SRC = resolve(process.cwd(), "src");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return /\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name) && !name.endsWith(".d.ts") ? [full] : [];
  });
}

/** `asIs(…)` calls in one source: the syntax tree, never comments or strings. */
export function countAsIs(fileName: string, source: string): number {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  let n = 0;
  const walk = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "asIs") n++;
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return n;
}

function count(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of sources(SRC)) {
    const rel = relative(SRC, f).replace(/\\/g, "/");
    if (rel === "lib/i18n/asIs.ts") continue;
    const n = countAsIs(rel, readFileSync(f, "utf8"));
    if (n) out[rel] = n;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

const now = count();
const base = baseline as Record<string, number>;

test("no file marks more text asIs than its baseline", () => {
  const grown = Object.entries(now).filter(([file, n]) => n > (base[file] ?? 0));
  expect(grown, `copy goes through t(); a reviewed asIs raises asIs.baseline.json: ${JSON.stringify(grown)}`).toEqual([]);
});

test("the baseline is tight: a count that went down is lowered in the same PR", () => {
  expect(base, "set src/lib/i18n/asIs.baseline.json to this").toEqual(now);
});

test("the count is not vacuous: calls count, mentions don't", () => {
  expect(countAsIs("x.tsx", `// asIs("a")\nconst s = "asIs(b)";\nconst a = asIs("JetBrains Mono");\nconst b = <p>{asIs("Lab")}</p>;`)).toBe(2);
  expect(countAsIs("x.ts", `const t = other.asIs("x");`)).toBe(0);
});
