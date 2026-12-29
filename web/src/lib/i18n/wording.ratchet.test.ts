/** The wording-style ratchet (#2551 W4, `docs/wording.md`): the military terms a NEUTRAL instance
 *  still shows, per language and per area. A count may only go down; when it does, lower
 *  `wording.baseline.json` to the printed value in the same PR, so the gain can't be spent again.
 *
 *  - `catalogs`: each shipped language's own terms (`wording.terms.json`) in its effective neutral
 *    text (the `_neutral` value where one exists, else the base value; the language laid over
 *    English as the runtime loads it). A `_neutral` value that still says "Commander" counts.
 *  - `source`: English terms in UI copy not in a catalog yet (string literals, template text, JSX
 *    text; never comments or identifiers), per area. That copy reads English in EVERY language, so
 *    it counts against all of them. #2614's extraction moves it into a catalog with its `_neutral`
 *    variant.
 *
 *  The parity rule (every English `_neutral` key in every shipped language) is `i18n:check`'s
 *  (`catalogCheck.ts`). #2662 P2 is done when every count here is zero. */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { expect, test } from "vitest";
import languages from "../../locales/languages.json";
import baseline from "./wording.baseline.json";
import { areaOf } from "./literals";
import terms from "./wording.terms.json";
import { catalogCount, countTerms, displayedText, effectiveNeutral, termPattern } from "./wording";

const SRC = resolve(process.cwd(), "src");
const LOCALES = join(SRC, "locales");

/** Not application copy (`docs/wording.md`): the Generals package keeps its names (W3); test
 *  fixtures and harnesses never ship. */
const EXEMPT = new Set([
  "components/hq/contacts.ts",
  "lib/i18n/wording.ts",
  "lib/i18n/literals.ts",
  "whatsnew/fixtureRelease.ts",
]);
const EXEMPT_DIRS = ["test/"];
/** A whole displayed string that uses a term in its plain sense: the General settings section,
 *  in source and in the English catalog alike. */
const PLAIN = new Set(["General"]);

const TERMS = terms as Record<string, string[]>;

function catalog(lang: string): Record<string, string> {
  const dir = join(LOCALES, lang);
  if (!existsSync(dir)) return {};
  const out: Record<string, string> = {};
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    for (const [k, v] of Object.entries(JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, string>)) {
      out[`${f.slice(0, -5)}.${k}`] = v;
    }
  }
  return out;
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return /\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name) ? [full] : [];
  });
}

function count(): { catalogs: Record<string, number>; source: Record<string, number> } {
  const en = catalog("en");
  const catalogs: Record<string, number> = {};
  for (const { code } of languages) {
    const merged = Object.entries({ ...en, ...catalog(code) }).filter(([, v]) => !PLAIN.has(v.trim()));
    catalogs[code] = catalogCount(Object.fromEntries(merged), termPattern(TERMS[code] ?? TERMS.en));
  }
  const re = termPattern(TERMS.en);
  const source: Record<string, number> = {};
  for (const f of sources(SRC)) {
    const rel = relative(SRC, f);
    if (EXEMPT.has(rel) || EXEMPT_DIRS.some((d) => rel.startsWith(d))) continue;
    const text = readFileSync(f, "utf8");
    if (!re.test(text)) continue; // the parse is for the few files that name a term at all
    re.lastIndex = 0;
    const n = displayedText(rel, text).reduce((sum, s) => sum + (PLAIN.has(s.trim()) ? 0 : countTerms(s, re)), 0);
    if (n) source[areaOf(rel)] = (source[areaOf(rel)] ?? 0) + n;
  }
  return { catalogs, source: Object.fromEntries(Object.entries(source).sort()) };
}

const now = count();
const base = baseline as { catalogs: Record<string, number>; source: Record<string, number> };

test("every shipped language has a term list", () => {
  for (const { code } of languages) expect(TERMS[code], `wording.terms.json has no "${code}"`).toBeDefined();
});

test("no language shows more military terms in the neutral style", () => {
  const grown = Object.entries(now.catalogs).filter(([lang, n]) => n > (base.catalogs[lang] ?? 0));
  expect(grown, `add the _neutral variants; counts now ${JSON.stringify(now.catalogs)}`).toEqual([]);
});

test("no area's uncatalogued copy shows more military terms", () => {
  const grown = Object.entries(now.source).filter(([area, n]) => n > (base.source[area] ?? 0));
  expect(grown, `put the copy in a catalog with a _neutral variant; counts now ${JSON.stringify(now.source)}`).toEqual([]);
});

test("the baseline is tight: a count that went down is lowered in the same PR", () => {
  expect(base, "set src/lib/i18n/wording.baseline.json to this").toEqual(now);
});

test("the ratchet is not vacuous", () => {
  const en = termPattern(TERMS.en);
  const de = termPattern(TERMS.de);
  expect(countTerms("Welcome, Commander. Secure your deck; the Generals and a General.", en)).toBe(4);
  expect(countTerms("Willkommen, Commander. Deck absichern; die Generäle, ein General, die taktische Karte.", de)).toBe(5);
  expect(countTerms("General settings are off", en)).toBe(1); // counted: an exemption is a decision
  expect(countTerms("hq-generals onlyGenerals decking", en)).toBe(0);
  // A neutral variant wins; a neutral variant that still says it counts; English under a language.
  expect(effectiveNeutral({ a: "Commander", a_neutral: "you", b: "deck" })).toEqual({ a: "you", b: "deck" });
  expect(catalogCount({ a: "Commander", a_neutral: "Commander Sam" }, en)).toBe(1);
  // Comments and identifiers never render; literals, template text and JSX text do.
  const texts = displayedText(
    "x.tsx",
    `// Commander\nconst Commander = 1; /* deck */ const a = "Secure your deck"; const b = \`Hi \${x}, Commander\`;\nexport const C = () => <p>Your General</p>;`,
  );
  expect(texts.join("|")).toBe("Secure your deck|Hi |, Commander|Your General");
});
