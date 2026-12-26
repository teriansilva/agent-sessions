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
/** Literals that name BattleLab as data, not as this instance's product: per file, the literal's
 *  whole text and why. Kept to what is really BattleLab's own whatever the brand is. */
const DATA: Record<string, Record<string, string>> = {
  // The issue form on BattleLab's own GitHub tracker, offered only on BattleLab (`isBattleLab`).
  "lib/links.ts": { "- BattleLab: ": "the version line of a report filed on BattleLab's own tracker" },
  // A bundled connector's publisher: the team that ships it, not the product it runs in.
  "routes/ConnectorsSettings.tsx": { BattleLab: "the publisher of the connectors BattleLab ships" },
  // Palette and colour-scheme names, like "Solarized" and "Nord": the stock look's own name.
  "theme/apiLook.ts": { BattleLab: "the name of the stock API-session palette" },
  "theme/termSchemes.ts": { BattleLab: "the name of the stock terminal colour scheme" },
  // A What's-new fixture for tests and the slideshow harness, never shipped copy.
  "whatsnew/fixtureRelease.ts": {
    "Open a file in the Files panel and press Edit — a full code editor on BattleLab's own colours, with Ctrl/Cmd+S to save.":
      "a test fixture's release note",
  },
};

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "test" ? [] : files(p);
    return /\.tsx?$/.test(e.name) && !/\.(test|spec|d)\.tsx?$/.test(e.name) ? [p] : [];
  });
}

/** "BattleLab" occurrences in a file's string literals, template text and JSX text, except the
 *  literals `data` names by their whole text. */
export function literalCount(code: string, name: string, data: Record<string, string> = {}): number {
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
      if (!Object.prototype.hasOwnProperty.call(data, node.text)) n += (node.text.match(/BattleLab/g) ?? []).length;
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
    const n = literalCount(readFileSync(f, "utf8"), f, DATA[rel]);
    if (n) out[rel] = n;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

test("the counter sees copy, never comments or identifiers", () => {
  const code = `// BattleLab in a comment
/* BattleLab */ const BattleLabThing = "Open BattleLab"; const t = \`\${x} BattleLab \${y} BattleLab\`;
const el = <p>Welcome to BattleLab</p>;`;
  expect(literalCount(code, "x.tsx")).toBe(4);
  expect(literalCount(code, "x.tsx", { "Open BattleLab": "data" })).toBe(3); // only that whole literal
  expect(literalCount(code, "x.tsx", { BattleLab: "data" })).toBe(4); // never a part of one
});

test("every data exemption still names a literal its file has", () => {
  for (const [rel, literals] of Object.entries(DATA)) {
    const code = readFileSync(join(SRC, rel), "utf8");
    for (const text of Object.keys(literals)) {
      expect(literalCount(code, rel, { [text]: "" }), `${rel}: ${text}`).toBeLessThan(literalCount(code, rel));
    }
  }
}, 60_000);

test('"BattleLab" in SPA strings only goes down', () => {
  const now = counts();
  if (process.env.BRAND_BASELINE_WRITE === "1") writeFileSync(BASELINE, JSON.stringify(now, null, 1) + "\n");
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as Record<string, number>;
  const grew = Object.entries(now).filter(([f, n]) => n > (baseline[f] ?? 0));
  expect(grew, "new 'BattleLab' literals: name the product with useBrand() (or the catalog's {{product}})").toEqual([]);
  const shrank = Object.entries(baseline).filter(([f, n]) => (now[f] ?? 0) < n);
  expect(shrank, "fewer literals than the baseline: lower brandLiteralBaseline.json to match").toEqual([]);
}, 60_000); // parses every SPA source file: seconds locally, longer on a loaded runner
