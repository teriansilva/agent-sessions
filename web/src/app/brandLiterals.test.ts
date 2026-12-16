/** The ratchet for the product's name in the SPA (#2551 W1): "BattleLab" in user-visible strings
 *  may only go down. A renamed instance shows its own name, which the SPA reads from `useBrand()`;
 *  a literal shows BattleLab's to every partner. The remaining ones are SPA copy that #2614's L1
 *  extraction carries into the message catalogs as `{{product}}`, area by area. This counts what a
 *  user can see (string literals, template text and JSX text, never comments or identifiers) per
 *  file against `brandLiteralBaseline.json`: a new one fails, and a removed one asks for the
 *  baseline to be lowered, so the count shows what is left. The server's own ratchet is
 *  `tests/test_brand_product.py`. */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

const SRC = join(__dirname, "..");
const BASELINE = join(__dirname, "brandLiteralBaseline.json");
/** Where the stock brand itself is defined: its name is data there, not copy. */
const EXEMPT = new Set(["app/brand.ts"]);

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "test" ? [] : files(p);
    return /\.tsx?$/.test(e.name) && !/\.(test|spec|d)\.tsx?$/.test(e.name) ? [p] : [];
  });
}

/** "BattleLab" occurrences in a file's string literals, template text and JSX text. */
export function literalCount(code: string, name: string): number {
  const sf = ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true, name.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let n = 0;
  const visit = (node: ts.Node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node)
    ) {
      n += (node.text.match(/BattleLab/g) ?? []).length;
    }
    node.forEachChild(visit);
  };
  visit(sf);
  return n;
}

function counts(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of files(SRC)) {
    const rel = relative(SRC, f);
    if (EXEMPT.has(rel)) continue;
    const n = literalCount(readFileSync(f, "utf8"), f);
    if (n) out[rel] = n;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

test("the counter sees copy, never comments or identifiers", () => {
  const code = `// BattleLab in a comment
/* BattleLab */ const BattleLabThing = "Open BattleLab"; const t = \`\${x} BattleLab \${y} BattleLab\`;
const el = <p>Welcome to BattleLab</p>;`;
  expect(literalCount(code, "x.tsx")).toBe(4);
});

test('"BattleLab" in SPA strings only goes down', () => {
  const now = counts();
  if (process.env.BRAND_BASELINE_WRITE === "1") writeFileSync(BASELINE, JSON.stringify(now, null, 1) + "\n");
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as Record<string, number>;
  const grew = Object.entries(now).filter(([f, n]) => n > (baseline[f] ?? 0));
  expect(grew, "new 'BattleLab' literals: name the product with useBrand() (or the catalog's {{product}})").toEqual([]);
  const shrank = Object.entries(baseline).filter(([f, n]) => (now[f] ?? 0) < n);
  expect(shrank, "fewer literals than the baseline: lower brandLiteralBaseline.json to match").toEqual([]);
}, 60_000); // parses every SPA source file: seconds locally, longer on a loaded runner
