/** Build-time compilation of the UI catalogs (#2614). Not imported by the app.
 *
 *  `src/locales/<lang>/<namespace>.json` holds ICU source strings, the form translators, the
 *  server (`src/agent_sessions/i18n.py`) and `i18n:check` read. The app ships Lingui's COMPILED
 *  form instead, so the message compiler never reaches the browser: this plugin rewrites each
 *  catalog's JSON before Vite's own JSON plugin turns it into a module. A message outside the
 *  subset (`messageSubset.ts`) fails the build, naming the file and the key; Lingui's own
 *  compiler would ship it as raw text. */
import { compileMessage } from "@lingui/message-utils/compileMessage";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";
import { CORE_NAMESPACES } from "./coreNamespaces";
import { checkMessage } from "./messageSubset";

/** `…/src/locales/<lang>/<namespace>.json`; the dotfiles beside them (fixtures, vectors) are not
 *  catalogs. */
export const CATALOG_PATH = /\/src\/locales\/([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)?)\/([a-z][A-Za-z0-9-]*)\.json$/;

export function compileCatalog(source: unknown, file = "catalog"): Record<string, unknown> {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new Error(`${file}: a catalog is a JSON object of key → message`);
  }
  const out: Record<string, unknown> = {};
  for (const [key, msg] of Object.entries(source)) {
    if (typeof msg !== "string") throw new Error(`${file}: "${key}" is not a string`);
    const err = checkMessage(msg);
    if (err) throw new Error(`${file}: "${key}" does not compile: ${err}`);
    try {
      out[key] = compileMessage(msg);
    } catch (e) {
      throw new Error(`${file}: "${key}" does not compile: ${(e as Error).message}`, { cause: e });
    }
  }
  return out;
}

/** The module the runtime loads non-English catalogs through: one loader per catalog file, keyed
 *  `<lang>/<namespace>.json`. */
export const CATALOGS_MODULE = "virtual:i18n-catalogs";
const RESOLVED = `\0${CATALOGS_MODULE}`;

/** The catalogs on disk: every `<lang>/<namespace>.json` under `dir` but English's. */
export function foreignCatalogFiles(dir: string): { lang: string; ns: string; path: string }[] {
  const out: { lang: string; ns: string; path: string }[] = [];
  for (const lang of readdirSync(dir).sort()) {
    const sub = join(dir, lang);
    if (lang === "en" || !statSync(sub).isDirectory()) continue;
    for (const file of readdirSync(sub).sort()) {
      const m = /^([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)?)\/([a-z][A-Za-z0-9-]*)\.json$/.exec(`${lang}/${file}`);
      if (m) out.push({ lang: m[1], ns: m[2], path: join(sub, file).replace(/\\/g, "/") });
    }
  }
  return out;
}

/** A built catalog's file: content-addressed, so the service worker may keep it forever. */
export function languageAssetFileName(lang: string, ns: string, source: string): string {
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 10);
  return `${LANGUAGE_CHUNK_DIR}/${lang}/${ns}-${hash}.json`;
}

export function i18nCatalogs(): Plugin {
  let build = false;
  let base = "/";
  let locales = "";
  return {
    name: "agent-sessions:i18n-catalogs",
    enforce: "pre",
    configResolved(config) {
      build = config.command === "build";
      base = config.base;
      locales = join(config.root, "src", "locales");
    },
    resolveId(id) {
      return id === CATALOGS_MODULE ? RESOLVED : null;
    },
    load(id) {
      if (id !== RESOLVED) return null;
      const files = foreignCatalogFiles(locales);
      for (const f of files) this.addWatchFile(f.path);
      if (!build) {
        // Dev server and Vitest: plain dynamic imports, compiled by `transform` below.
        const rows = files.map((f) => `  ${JSON.stringify(`${f.lang}/${f.ns}.json`)}: () => import(${JSON.stringify(f.path)}).then((m) => m.default),`);
        return `export default {\n${rows.join("\n")}\n};\n`;
      }
      // A build: each catalog is a compiled JSON file under LANGUAGE_CHUNK_DIR, fetched on use. A
      // fetch, not an import(): browsers remember a FAILED module import for the page's life, so a
      // namespace that failed offline could never be asked for again (#2614 L0's real-browser test).
      const rows = files.map((f) => {
        const source = JSON.stringify(compileCatalog(JSON.parse(readFileSync(f.path, "utf8")), f.path));
        const fileName = languageAssetFileName(f.lang, f.ns, source);
        this.emitFile({ type: "asset", fileName, source });
        return `  ${JSON.stringify(`${f.lang}/${f.ns}.json`)}: () => fetchCatalog(${JSON.stringify(base + fileName)}),`;
      });
      const fetcher = JSON.stringify(join(locales, "..", "lib", "i18n", "fetchCatalog.ts").replace(/\\/g, "/"));
      return `import { fetchCatalog } from ${fetcher};\nexport default {\n${rows.join("\n")}\n};\n`;
    },
    transform(code, id) {
      const path = id.split("?")[0];
      if (!CATALOG_PATH.test(path)) return null;
      return { code: JSON.stringify(compileCatalog(JSON.parse(code), path)), map: null };
    },
  };
}

/** Where every non-English catalog is written (#2614 L0). The service worker precaches nothing
 *  under it, so an install downloads no language it isn't using; it keeps a language's catalogs
 *  the first time they load (`swLanguageChunks.ts`). English is compiled into the entry. */
export const LANGUAGE_CHUNK_DIR = "assets/i18n";

/** The catalog budgets of #2614 (gzip bytes), checked on every build by `vite.config.ts`.
 *
 *  - One namespace, in any language, ≤ 12 kB: namespaces stay small enough to load per screen.
 *  - The namespaces active on one screen ≤ 60 kB. A language loads per screen (`runtime.ts`), so
 *    the build holds what loads on EVERY screen (`CORE_NAMESPACES`) to it; what one screen adds is
 *    measured per screen in the real browser (`e2e/i18n-language-chunks.spec.ts`).
 *  - One language's whole catalog ≤ 250 kB.
 *  - English, all of it compiled into the entry, ≤ 150 kB: every user downloads it before the first
 *    paint. Past that, English namespaces must move out of the entry with their screens. */
export const CATALOG_BUDGET = { namespace: 12_000, active: 60_000, language: 250_000, englishEntry: 150_000 } as const;

export interface CatalogSize {
  lang: string;
  ns: string;
  /** gzip -9 bytes of the compiled catalog as it ships. */
  gzip: number;
}

/** The budget's verdict on a build's catalogs: one line per language, and every breach. */
export function checkCatalogBudget(
  sizes: readonly CatalogSize[],
  budget = CATALOG_BUDGET,
  coreNamespaces: readonly string[] = CORE_NAMESPACES,
): {
  report: string[];
  errors: string[];
} {
  const byLang = new Map<string, CatalogSize[]>();
  for (const s of sizes) byLang.set(s.lang, [...(byLang.get(s.lang) ?? []), s]);
  const report: string[] = [];
  const errors: string[] = [];
  const kb = (n: number) => `${(n / 1000).toFixed(1)} kB`;
  for (const [lang, rows] of [...byLang].sort(([a], [b]) => a.localeCompare(b))) {
    const total = rows.reduce((n, r) => n + r.gzip, 0);
    const largest = rows.reduce((a, b) => (b.gzip > a.gzip ? b : a));
    report.push(`${lang}: ${kb(total)} gzip in ${rows.length} namespaces (largest ${largest.ns} ${kb(largest.gzip)})`);
    for (const r of rows) {
      if (r.gzip > budget.namespace) {
        errors.push(`${lang}/${r.ns}: ${kb(r.gzip)} gzip, over the ${kb(budget.namespace)} namespace budget: split it`);
      }
    }
    const core = rows.filter((r) => coreNamespaces.includes(r.ns)).reduce((n, r) => n + r.gzip, 0);
    if (lang !== "en" && core > budget.active) {
      errors.push(`${lang}: ${kb(core)} gzip loads on every screen (${coreNamespaces.join(", ")}), over the ${kb(budget.active)} budget`);
    }
    if (total > budget.language) errors.push(`${lang}: ${kb(total)} gzip, over the ${kb(budget.language)} language budget`);
    if (lang === "en" && total > budget.englishEntry) {
      errors.push(`en: ${kb(total)} gzip in the entry, over the ${kb(budget.englishEntry)} budget: move namespaces out with their screens`);
    }
  }
  return { report, errors };
}
