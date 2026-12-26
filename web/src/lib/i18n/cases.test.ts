/** The shared resolver cases (#2614, `src/locales/.cases.json`) against Lingui, resolved the way
 *  the runtime does it: the language laid over English, the neutral variant picked by id. The
 *  same file runs against the server's resolver in tests/test_i18n.py. */
import { setupI18n, type Messages } from "@lingui/core";
import { describe, expect, test } from "vitest";
import cases from "../../locales/.cases.json";
import { compileCatalog } from "./catalogPlugin";
import { namespaced, pickId } from "./runtime";

type Fixture = Record<string, Record<string, Record<string, string>>>;

function catalog(lang: string): Messages {
  const files: Record<string, Messages> = {};
  for (const [ns, msgs] of Object.entries((cases.catalogs as Fixture)[lang] ?? {})) {
    files[`./${lang}/${ns}.json`] = compileCatalog(msgs) as Messages;
  }
  return namespaced(files);
}

describe("the shared resolver cases", () => {
  test.each(cases.cases)("$lang $id $values neutral=$neutral", (c) => {
    const merged = { ...catalog("en"), ...catalog(c.lang) };
    const i18n = setupI18n({ locale: c.lang, messages: { [c.lang]: merged } });
    expect(i18n._(pickId(c.id, merged, Boolean(c.neutral)), c.values)).toBe(c.expect);
  });
});
