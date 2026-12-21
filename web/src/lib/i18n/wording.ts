/** The wording-style ratchet's counting (#2551 W4, `docs/wording.md`): how many military terms a
 *  neutral instance still shows. Pure functions over catalogs and source text, so the ratchet
 *  (`wording.ratchet.test.ts`) and its own tests share them. Not imported by the app. */
import ts from "typescript";
import { NEUTRAL_SUFFIX } from "./translate";

/** One language's terms (`wording.terms.json`) as one regex, global. */
export function termPattern(terms: readonly string[]): RegExp {
  return new RegExp(terms.map((t) => `(?:${t})`).join("|"), "g");
}

export function countTerms(text: string, re: RegExp): number {
  return [...text.matchAll(new RegExp(re.source, "g"))].length;
}

/** What a neutral instance shows for each logical key in one language: the `_neutral` value where
 *  the language has one, else its base value. `merged` is the language laid over English, as the
 *  runtime loads it, so a key the language lacks reads English. */
export function effectiveNeutral(merged: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, msg] of Object.entries(merged)) {
    if (id.endsWith(NEUTRAL_SUFFIX)) continue;
    out[id] = merged[id + NEUTRAL_SUFFIX] ?? msg;
  }
  return out;
}

/** Military terms in a language's effective neutral text. */
export function catalogCount(merged: Record<string, string>, re: RegExp): number {
  return Object.values(effectiveNeutral(merged)).reduce((n, msg) => n + countTerms(msg, re), 0);
}

/** The text a source file can put on screen: its string literals, template text and JSX text.
 *  Comments, identifiers and types don't render, so they don't count. */
export function displayedText(fileName: string, source: string): string[] {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, kind);
  const out: string[] = [];
  const walk = (node: ts.Node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node)
    ) {
      out.push(node.text);
    }
    // An import's path is no copy.
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return out;
}
