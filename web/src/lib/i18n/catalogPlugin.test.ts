import { describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CATALOG_BUDGET, checkCatalogBudget, foreignCatalogFiles, languageAssetFileName } from "./catalogPlugin";

describe("language catalogs (#2614 L0)", () => {
  test("every language's catalog files but English's are found", () => {
    const dir = mkdtempSync(join(tmpdir(), "locales-"));
    for (const f of ["en/shell.json", "de/shell.json", "de/settings-agents.json", "pt-BR/shell.json", "de/.meta.json"]) {
      mkdirSync(join(dir, f, ".."), { recursive: true });
      writeFileSync(join(dir, f), "{}");
    }
    writeFileSync(join(dir, ".cases.json"), "[]");
    expect(foreignCatalogFiles(dir).map((f) => `${f.lang}/${f.ns}`)).toEqual(["de/settings-agents", "de/shell", "pt-BR/shell"]);
  });

  test("a built catalog is content-addressed under assets/i18n/<lang>/", () => {
    const a = languageAssetFileName("de", "shell", '{"a":"x"}');
    expect(a).toMatch(/^assets\/i18n\/de\/shell-[0-9a-f]{10}\.json$/);
    expect(languageAssetFileName("de", "shell", '{"a":"x"}')).toBe(a);
    expect(languageAssetFileName("de", "shell", '{"a":"y"}')).not.toBe(a);
  });
});

describe("the catalog budget", () => {
  const ns = (lang: string, name: string, gzip: number) => ({ lang, ns: name, gzip });

  test("a build inside the budget reports each language and passes", () => {
    const { report, errors } = checkCatalogBudget([ns("de", "shell", 800), ns("de", "onboarding", 5000), ns("en", "shell", 700)]);
    expect(errors).toEqual([]);
    expect(report).toEqual([
      "de: 5.8 kB gzip in 2 namespaces (largest onboarding 5.0 kB)",
      "en: 0.7 kB gzip in 1 namespaces (largest shell 0.7 kB)",
    ]);
  });

  test("an oversized namespace, a language that loads too much at once, or a whole language too big fails", () => {
    const big = Array.from({ length: 6 }, (_, i) => ns("de", `ns${i}`, 11_000));
    expect(checkCatalogBudget([ns("de", "settings", CATALOG_BUDGET.namespace + 1)]).errors[0]).toMatch(/de\/settings: .* split it/);
    expect(checkCatalogBudget(big).errors).toEqual([expect.stringMatching(/de: 66.0 kB gzip loads at once/)]);
    // English is inlined in the entry: no "loads at once" limit, but an entry budget of its own.
    expect(checkCatalogBudget(big.map((r) => ({ ...r, lang: "en" }))).errors).toEqual([]);
    const entry = Array.from({ length: 14 }, (_, i) => ns("en", `ns${i}`, 11_000));
    expect(checkCatalogBudget(entry).errors).toEqual([expect.stringMatching(/en: 154.0 kB gzip in the entry, over the 150.0 kB budget/)]);
    const huge = Array.from({ length: 23 }, (_, i) => ns("de", `ns${i}`, 11_000));
    expect(checkCatalogBudget(huge, { ...CATALOG_BUDGET, active: Infinity }).errors).toEqual([
      expect.stringMatching(/de: 253.0 kB gzip, over the 250.0 kB language budget/),
    ]);
  });
});
