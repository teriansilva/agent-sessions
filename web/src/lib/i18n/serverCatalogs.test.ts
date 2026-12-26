/** The server's catalogs stay out of the browser and inside their own budget (#2614 L2, comment
 *  171286). The 350 kB language budget is what a browser downloads and caches; the server reads
 *  its own copy of `serverNamespaces.json`'s namespaces and renders pages, notifications and API
 *  errors from it, so the browser build never emits, registers or measures them. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, test, vi } from "vitest";
import {
  checkServerCatalogBudget,
  englishNamespaces,
  foreignCatalogFiles,
  i18nCatalogs,
  isServerNamespace,
  SERVER_CATALOG_BUDGET,
  type CatalogSize,
} from "./catalogPlugin";
import PUBLIC_NAMESPACES from "./publicNamespaces.json";
import SERVER_NAMESPACES from "./serverNamespaces.json";
// @ts-expect-error — a plain .mjs build script, no type declarations.
import { SERVER_NAMESPACES as EMITTED } from "../../../scripts/emit-locales.mjs";

const LOCALES = resolve(__dirname, "../../locales");

test("one list: the server's copy and the browser build name the same server namespaces", () => {
  expect(EMITTED).toEqual(SERVER_NAMESPACES);
  for (const ns of SERVER_NAMESPACES) expect(isServerNamespace(ns), ns).toBe(true);
  // A visitor's page loads its public namespaces in the browser: none of them is the server's.
  expect(PUBLIC_NAMESPACES.filter((ns) => isServerNamespace(ns))).toEqual([]);
});

describe("a server namespace in the locales folder", () => {
  /** A locales folder with a browser namespace and a server namespace, in English and German. */
  function plugin() {
    const root = mkdtempSync(join(tmpdir(), "server-ns-"));
    for (const lang of ["en", "de"]) {
      mkdirSync(join(root, "src", "locales", lang), { recursive: true });
      for (const ns of ["shell", "settings", SERVER_NAMESPACES[0]]) {
        writeFileSync(join(root, "src", "locales", lang, `${ns}.json`), JSON.stringify({ title: `${lang} ${ns}` }));
      }
    }
    const p = i18nCatalogs();
    (p.configResolved as (c: unknown) => void)({ command: "build", base: "/", root });
    const emitted: { fileName: string }[] = [];
    const ctx = { emitFile: vi.fn((f: { fileName: string }) => emitted.push(f)), addWatchFile: vi.fn() };
    const resolveId = (id: string) => (p.resolveId as (id: string) => string | null)(id);
    const load = (id: string) => (p.load as (this: unknown, id: string) => string | null).call(ctx, id);
    const transform = (code: string, id: string) =>
      (p.transform as (code: string, id: string) => { code: string } | null)(code, id);
    return { root, resolveId, load, transform, emitted };
  }
  const server = SERVER_NAMESPACES[0];

  test("is never a browser catalog: not listed, not emitted, not registered", () => {
    const { root, resolveId, load, emitted } = plugin();
    const locales = join(root, "src", "locales");
    expect(foreignCatalogFiles(locales).map((f) => f.ns)).toEqual(["settings", "shell"]);
    expect(englishNamespaces(locales)).toEqual(["settings", "shell"]);
    const catalogs = load(resolveId("virtual:i18n-catalogs")!)!;
    const english = load(resolveId("virtual:i18n-english")!)!;
    const publicMap = load(resolveId("virtual:i18n-public-catalogs")!)!;
    for (const code of [catalogs, english, publicMap]) expect(code).not.toContain(`${server}`);
    expect(emitted.length).toBeGreaterThan(0);
    expect(emitted.filter((f) => f.fileName.includes(`/${server}-`))).toEqual([]);
    expect(load(resolveId(`virtual:i18n-en/${server}`)!)).toBeNull();
  });

  test("brings no English into a module that names one of its ids", () => {
    const { root, transform } = plugin();
    expect(transform(`t("${server}.title")`, `${root}/src/routes/X.tsx`)).toBeNull();
    expect(transform('t("settings.title")', `${root}/src/routes/X.tsx`)?.code).toContain('import "virtual:i18n-en/settings";');
  });
});

describe("the server catalog budget", () => {
  const row = (lang: string, ns: string, gzip: number): CatalogSize => ({ lang, ns, gzip });

  test("each namespace and each language's total have their own limit", () => {
    expect(checkServerCatalogBudget([row("de", "server", 4000)]).errors).toEqual([]);
    expect(checkServerCatalogBudget([row("de", "server", SERVER_CATALOG_BUDGET.namespace + 1)]).errors).toEqual([
      expect.stringMatching(/de\/server: .* split it by area/),
    ]);
    const many = SERVER_NAMESPACES.slice(0, 4).map((ns) => row("de", ns, 11_000));
    expect(checkServerCatalogBudget(many, { namespace: 12_000, language: 40_000 }).errors).toEqual([
      expect.stringMatching(/de \(server\): 44.0 kB gzip, over the 40.0 kB server budget/),
    ]);
    expect(checkServerCatalogBudget([row("de", "shell", 10)]).errors).toEqual([expect.stringMatching(/not a server namespace/)]);
  });

  test("the server catalogs on disk are inside it", () => {
    const sizes: CatalogSize[] = [];
    for (const lang of readdirSync(LOCALES, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
      for (const ns of SERVER_NAMESPACES) {
        const p = join(LOCALES, lang, `${ns}.json`);
        if (existsSync(p)) sizes.push(row(lang, ns, gzipSync(readFileSync(p), { level: 9 }).length));
      }
    }
    const { report, errors } = checkServerCatalogBudget(sizes);
    for (const line of report) console.log(`i18n server catalogs: ${line}`);
    expect(errors).toEqual([]);
  });
});
