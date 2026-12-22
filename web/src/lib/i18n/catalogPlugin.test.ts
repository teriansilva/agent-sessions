import { describe, expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CATALOG_BUDGET,
  checkCatalogBudget,
  foreignCatalogFiles,
  i18nCatalogs,
  languageAssetFileName,
  namespacesNamedIn,
} from "./catalogPlugin";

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

  test("an oversized namespace, core namespaces that load too much on every screen, or a whole language too big fails", () => {
    const big = Array.from({ length: 6 }, (_, i) => ns("de", `ns${i}`, 11_000));
    const core = big.map((r) => r.ns);
    expect(checkCatalogBudget([ns("de", "settings", CATALOG_BUDGET.namespace + 1)]).errors[0]).toMatch(/de\/settings: .* split it/);
    expect(checkCatalogBudget(big, CATALOG_BUDGET, core).errors).toEqual([expect.stringMatching(/de: 66.0 kB gzip loads on every screen/)]);
    // Per-screen loading (#2814): namespaces outside the core load with their screen, so many of
    // them pass the build; the real-browser spec measures what one screen loads.
    expect(checkCatalogBudget(big).errors).toEqual([]);
    // English has no per-screen limit, but a budget for what the entry loads.
    expect(checkCatalogBudget(big.map((r) => ({ ...r, lang: "en" })), CATALOG_BUDGET, core).errors).toEqual([]);
    const entry = Array.from({ length: 14 }, (_, i) => ns("en", `ns${i}`, 11_000));
    expect(checkCatalogBudget(entry).errors).toEqual([expect.stringMatching(/en: 154.0 kB gzip in the entry, over the 150.0 kB budget/)]);
    const huge = Array.from({ length: 23 }, (_, i) => ns("de", `ns${i}`, 11_000));
    expect(checkCatalogBudget(huge, { ...CATALOG_BUDGET, active: Infinity }).errors).toEqual([
      expect.stringMatching(/de: 253.0 kB gzip, over the 250.0 kB language budget/),
    ]);
  });
});

describe("English beside the code that names it (#2614 L1)", () => {
  const known = new Map([
    ["app", ["loading"]],
    ["shell", ["nav"]],
    ["settings", ["save"]],
    ["files", ["open.file", "open.folder"]],
    ["git", ["title", "branch"]],
    ["brand", ["COLOR_TOKENS"]],
    ["chat", ["thing"]],
    ["unknown", ["other"]],
  ]);

  test("a module's namespaces: literal ids, templates and ids kept in data; never the app frame's", () => {
    const source = [
      't("settings.save")',
      "tr(`files.open.${kind}`)",
      'const tab = { label: "git.title" };',
      't("app.loading"); t("shell.nav")',
      'fetch("/api/files"); const note = "unknown.key"; form.append("file", pack, "brand.zip");',
      "/** A brand's colours (`brand.COLOR_TOKENS`). */ // and `shell2.x`",
      'const url = "https://example.com/"; tr("git.branch") // `chat.thing`',
    ].join("\n");
    expect(namespacesNamedIn(source, known)).toEqual(["files", "git", "settings"]);
    expect(namespacesNamedIn('t("app.loading")', known)).toEqual([]);
    expect(namespacesNamedIn("t(`chat.${key}`)", known)).toEqual(["chat"]);
  });

  /** The plugin over a locales folder of its own, as `vite build` or the dev server runs it. */
  function plugin(command: "build" | "serve") {
    const root = mkdtempSync(join(tmpdir(), "en-root-"));
    for (const ns of ["app", "shell", "settings", "files"]) {
      mkdirSync(join(root, "src", "locales", "en"), { recursive: true });
      writeFileSync(join(root, "src", "locales", "en", `${ns}.json`), JSON.stringify({ title: `${ns} title` }));
    }
    const p = i18nCatalogs();
    (p.configResolved as (c: unknown) => void)({ command, base: "/", root });
    const emitted: { fileName: string; source: string }[] = [];
    const ctx = { emitFile: vi.fn((f: { fileName: string; source: string }) => emitted.push(f)), addWatchFile: vi.fn() };
    const resolve = (id: string) => (p.resolveId as (id: string) => string | null)(id);
    const load = (id: string) => (p.load as (this: unknown, id: string) => string | null).call(ctx, id);
    const transform = (code: string, id: string) =>
      (p.transform as (code: string, id: string) => { code: string } | null)(code, id);
    return { root, resolve, load, transform, emitted };
  }

  test("a build puts each module's English imports at its top; the app frame's are in the entry", () => {
    const { root, transform } = plugin("build");
    const out = transform('export const x = () => t("settings.title") + t("app.title");', `${root}/src/routes/X.tsx`);
    expect(out?.code.split("\n")[0]).toBe('import "virtual:i18n-en/settings";');
    expect(transform('t("app.title")', `${root}/src/routes/Y.tsx`)).toBeNull();
    expect(transform('t("settings.title")', `${root}/node_modules/pkg/src/a.js`)).toBeNull();
    expect(transform('t("settings.title")', "\0virtual:x")).toBeNull();
  });

  test("the dev server and Vitest change no module and register every namespace at start", () => {
    const { root, resolve, load, transform } = plugin("serve");
    expect(transform('t("settings.title")', `${root}/src/routes/X.tsx`)).toBeNull();
    const english = load(resolve("virtual:i18n-english")!)!;
    for (const ns of ["app", "files", "settings", "shell"]) expect(english).toContain(`import "virtual:i18n-en/${ns}";`);
    expect(english).toContain("export default {};");
  });

  test("a build's entry English is the app frame's; the rest is fetchable as content-addressed files", () => {
    const { resolve, load, emitted } = plugin("build");
    const english = load(resolve("virtual:i18n-english")!)!;
    expect(english).toContain('import "virtual:i18n-en/app";');
    expect(english).toContain('import "virtual:i18n-en/shell";');
    expect(english).not.toContain('import "virtual:i18n-en/settings";');
    expect(emitted.map((f) => f.fileName)).toEqual([
      expect.stringMatching(/^assets\/i18n\/en\/files-[0-9a-f]{10}\.json$/),
      expect.stringMatching(/^assets\/i18n\/en\/settings-[0-9a-f]{10}\.json$/),
    ]);
    expect(english).toContain(`"settings": () => fetchCatalog("/${emitted[1].fileName}")`);
  });

  test("one namespace's module registers that namespace's catalog; an unknown one is not served", () => {
    const { resolve, load } = plugin("build");
    const mod = load(resolve("virtual:i18n-en/settings")!)!;
    expect(mod).toMatch(/import \{ registerEnglish \} from ".*\/src\/lib\/i18n\/englishRegistry\.ts";/);
    expect(mod).toMatch(/import messages from ".*\/src\/locales\/en\/settings\.json";/);
    expect(mod).toContain('registerEnglish("settings", messages);');
    expect(load(resolve("virtual:i18n-en/nope")!)).toBeNull();
  });

  test("the entry budget counts only the English the entry loads", () => {
    const entry = Array.from({ length: 14 }, (_, i) => ({ lang: "en", ns: `ns${i}`, gzip: 11_000 }));
    const { report, errors } = checkCatalogBudget(entry, CATALOG_BUDGET, undefined, new Set(["ns0", "ns1"]));
    expect(errors).toEqual([]);
    expect(report).toContain("en in the entry: 22.0 kB gzip in 2 namespaces");
    const all = new Set(entry.map((r) => r.ns));
    expect(checkCatalogBudget(entry, CATALOG_BUDGET, undefined, all).errors).toEqual([
      expect.stringMatching(/en: 154.0 kB gzip in the entry, over the 150.0 kB budget/),
    ]);
  });
});
