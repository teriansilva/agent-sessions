/** The English-only formatting the plan retires (#2614), as patterns the ratchet counts across
 *  `src/` (`literals.ratchet.test.ts`). `lib/i18n/format.ts` is the one place allowed to format
 *  dates, numbers and plurals; everywhere else these counts may only go down. Not imported by the
 *  app. */
export const LITERALS: Record<string, RegExp> = {
  /** `toLocaleString("en-US")` and friends: a pinned locale ignores the UI language. */
  "pinned-locale": /["'`]en-(?:US|GB)["'`]/,
  /** A hand-made relative time ("5 mins ago"). */
  "ago-literal": /\sago(?:["'`]|\$\{|\s*$)|["'`]ago["'`]/,
  /** A hand-made plural (`n === 1 ? "" : "s"`). */
  "plural-ternary": /[=!]==\s*1\s*\?\s*["'`]/,
};

/** A source line's area: `components/<x>`, else the first folder (`routes`, `lib`, …). */
export function areaOf(relPath: string): string {
  const parts = relPath.split("/");
  if (parts[0] === "components" && parts.length > 2) return `components/${parts[1]}`;
  return parts.length > 1 ? parts[0] : "(root)";
}

/** Comment lines don't count: they describe code, they don't render. */
export function isCode(line: string): boolean {
  const t = line.trim();
  return !(t.startsWith("//") || t.startsWith("*") || t.startsWith("/*"));
}
