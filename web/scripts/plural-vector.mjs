#!/usr/bin/env node
// The plural/number vector (#2614): what the browser's Intl says, for every language the plan
// ships, so the server's resolver (src/agent_sessions/i18n.py) is tested against the real thing
// instead of against a copy of the CLDR rules typed in twice. Committed as
// src/locales/.plural-vector.json; `src/lib/i18n/pluralVector.test.ts` regenerates it and fails on
// drift (a Node/ICU upgrade that changes a rule), and `tests/test_i18n.py` holds Python to it.
// Regenerate: `node scripts/plural-vector.mjs`.
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const OUT = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "src/locales/.plural-vector.json");
/** The plan's languages (#2614 Goals), not only the ones shipped today. */
export const LANGS = ["en", "de", "fr", "es", "it", "pt-BR", "nl", "pl", "tr", "ja", "zh", "ko"];
export const NUMBERS = [
  0, 1, 2, 3, 4, 5, 10, 11, 12, 14, 21, 22, 25, 100, 101, 102, 112, 1000, 10000, 1000000, 1500000,
  2000000, 0.5, 1.5, 2.5, 0.001, 0.0005, 1.0005, 1234.5678, 12345.6789,
];

export function vector() {
  return Object.fromEntries(
    LANGS.map((lang) => {
      const pr = new Intl.PluralRules(lang);
      const nf = new Intl.NumberFormat(lang);
      return [lang, NUMBERS.map((n) => ({ n, category: pr.select(n), number: nf.format(n) }))];
    }),
  );
}

export const render = () => JSON.stringify(vector(), null, 1) + "\n";

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(OUT, render());
