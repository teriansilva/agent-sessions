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
import MagicString from "magic-string";
import type { Plugin } from "vite";
import { CORE_NAMESPACES } from "./coreNamespaces";
import PUBLIC_NAMESPACES from "./publicNamespaces.json";
import SERVER_NAMESPACES from "./serverNamespaces.json";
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

/** The namespaces only the server renders from (#2614 L2: pages, notifications, API errors): it
 *  reads its own copy (`scripts/emit-locales.mjs` → `src/agent_sessions/locales`), so the browser
 *  build never emits, registers or measures them. Their budget is {@link SERVER_CATALOG_BUDGET}. */
export function isServerNamespace(ns: string): boolean {
  return (SERVER_NAMESPACES as string[]).includes(ns);
}

/** The catalogs the browser loads: every `<lang>/<namespace>.json` under `dir` but English's and
 *  the server's namespaces. */
export function foreignCatalogFiles(dir: string): { lang: string; ns: string; path: string }[] {
  const out: { lang: string; ns: string; path: string }[] = [];
  for (const lang of readdirSync(dir).sort()) {
    const sub = join(dir, lang);
    if (lang === "en" || !statSync(sub).isDirectory()) continue;
    for (const file of readdirSync(sub).sort()) {
      const m = /^([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)?)\/([a-z][A-Za-z0-9-]*)\.json$/.exec(`${lang}/${file}`);
      if (m && !isServerNamespace(m[2])) out.push({ lang: m[1], ns: m[2], path: join(sub, file).replace(/\\/g, "/") });
    }
  }
  return out;
}

/** The module the public viewers (`share.html`, `reply.html`, `artifact.html`) load a visitor's
 *  language through: like {@link CATALOGS_MODULE}, but only the namespaces in
 *  `publicNamespaces.json`, fetched without credentials (`fetchPublicCatalog.ts`). A viewer never
 *  imports the operator's catalog map or runtime. */
export const PUBLIC_CATALOGS_MODULE = "virtual:i18n-public-catalogs";
const RESOLVED_PUBLIC = `\0${PUBLIC_CATALOGS_MODULE}`;

/** A built catalog's file: content-addressed, so the service worker may keep it forever. */
export function languageAssetFileName(lang: string, ns: string, source: string): string {
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 10);
  return `${LANGUAGE_CHUNK_DIR}/${lang}/${ns}-${hash}.json`;
}

/** One English namespace as a module: importing it registers the namespace
 *  (`englishRegistry.ts`). A built app imports it from every module that names one of its
 *  messages, so it ships in whichever chunk that code ships in. */
export const ENGLISH_NAMESPACE_PREFIX = "virtual:i18n-en/";
/** The English the runtime starts with: in a build the app frame's namespaces
 *  (`CORE_NAMESPACES`); in the dev server and Vitest every namespace. */
export const ENGLISH_MODULE = "virtual:i18n-english";
const RESOLVED_ENGLISH = `\0${ENGLISH_MODULE}`;

/** The English namespaces the browser loads (the server's left out). */
export function englishNamespaces(dir: string): string[] {
  return readdirSync(join(dir, "en"))
    .map((f) => /^([a-z][A-Za-z0-9-]*)\.json$/.exec(f)?.[1])
    .filter((ns): ns is string => !!ns && !isServerNamespace(ns))
    .sort();
}

/** The English namespaces a module's source may name a message of, the app frame's left out (they
 *  are in the entry already). Wider than the ids it names literally (`idsInSource`): a string
 *  counts when it starts with a namespace, a dot and the start of one of that namespace's keys,
 *  so an id built from a template (`` `settings.tabs.${id}` ``) or kept in data
 *  (`label: "settings.x"`) brings its English too, while `"brand.zip"` does not. Comments are left
 *  out. A false hit only ships a namespace's English earlier than needed; a miss is fetched on
 *  first use (`runtime.ts`). */
export function namespacesNamedIn(
  source: string,
  keys: ReadonlyMap<string, readonly string[]>,
  core: readonly string[] = CORE_NAMESPACES,
): string[] {
  const out = new Set<string>();
  // Comments name server modules (`brand.COLOR_TOKENS`) and are no ids; a URL's `//` is kept.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
  for (const m of code.matchAll(/["'`]([a-z][A-Za-z0-9-]*)\.(\$\{|[A-Za-z_][\w.-]*)/g)) {
    const [, ns, start] = m;
    if (out.has(ns) || core.includes(ns)) continue;
    // `` `settings.${key}` `` may be any of its keys.
    const prefix = start === "${" ? "" : start;
    if (keys.get(ns)?.some((key) => key.startsWith(prefix))) out.add(ns);
  }
  return [...out].sort();
}

/** A module the build gives its English: app source, not a catalog, a test or a virtual module. */
const APP_SOURCE = /\/src\/.*\.(?:tsx?|jsx?)$/;

export function i18nCatalogs(): Plugin {
  let build = false;
  let base = "/";
  let locales = "";
  let english = new Set<string>();
  let englishKeys = new Map<string, string[]>();
  /** Asset file names emitted in this build: the operator's and the viewers' maps share files. */
  const emitted = new Set<string>();
  const registry = () => JSON.stringify(join(locales, "..", "lib", "i18n", "englishRegistry.ts").replace(/\\/g, "/"));
  const englishFile = (ns: string) => JSON.stringify(join(locales, "en", `${ns}.json`).replace(/\\/g, "/"));
  return {
    name: "agent-sessions:i18n-catalogs",
    enforce: "pre",
    configResolved(config) {
      build = config.command === "build";
      base = config.base;
      locales = join(config.root, "src", "locales");
      english = new Set(englishNamespaces(locales));
      englishKeys = new Map(
        [...english].map((ns) => [ns, Object.keys(JSON.parse(readFileSync(join(locales, "en", `${ns}.json`), "utf8")))]),
      );
    },
    buildStart() {
      emitted.clear();
    },
    resolveId(id) {
      if (id === CATALOGS_MODULE) return RESOLVED;
      if (id === PUBLIC_CATALOGS_MODULE) return RESOLVED_PUBLIC;
      if (id === ENGLISH_MODULE) return RESOLVED_ENGLISH;
      if (id.startsWith(ENGLISH_NAMESPACE_PREFIX)) return `\0${id}`;
      return null;
    },
    load(id) {
      if (id.startsWith(`\0${ENGLISH_NAMESPACE_PREFIX}`)) {
        const ns = id.slice(ENGLISH_NAMESPACE_PREFIX.length + 1);
        if (!english.has(ns)) return null;
        return `import { registerEnglish } from ${registry()};\nimport messages from ${englishFile(ns)};\nregisterEnglish(${JSON.stringify(ns)}, messages);\n`;
      }
      if (id === RESOLVED_ENGLISH) {
        const eager = build ? [...english].filter((ns) => CORE_NAMESPACES.includes(ns)) : [...english];
        const imports = eager.map((ns) => `import ${JSON.stringify(ENGLISH_NAMESPACE_PREFIX + ns)};`).join("\n");
        if (!build) return `${imports}\nexport default {};\n`;
        // The rest, fetchable too: a namespace asked for before any module brought it (a gap in
        // the source scan) loads on use instead of showing its message ids.
        const rows = [...english].filter((ns) => !eager.includes(ns)).map((ns) => {
          const path = join(locales, "en", `${ns}.json`);
          const source = JSON.stringify(compileCatalog(JSON.parse(readFileSync(path, "utf8")), path));
          const fileName = languageAssetFileName("en", ns, source);
          this.emitFile({ type: "asset", fileName, source });
          return `  ${JSON.stringify(ns)}: () => fetchCatalog(${JSON.stringify(base + fileName)}),`;
        });
        const fetcher = JSON.stringify(join(locales, "..", "lib", "i18n", "fetchCatalog.ts").replace(/\\/g, "/"));
        return `${imports}\nimport { fetchCatalog } from ${fetcher};\nexport default {\n${rows.join("\n")}\n};\n`;
      }
      if (id === RESOLVED_PUBLIC) {
        const files = foreignCatalogFiles(locales).filter((f) => (PUBLIC_NAMESPACES as string[]).includes(f.ns));
        for (const f of files) this.addWatchFile(f.path);
        if (!build) {
          const rows = files.map((f) => `  ${JSON.stringify(`${f.lang}/${f.ns}.json`)}: () => import(${JSON.stringify(f.path)}).then((m) => m.default),`);
          return `export default {\n${rows.join("\n")}\n};\n`;
        }
        // The same content-addressed files as the operator's map: emitted once, whichever module
        // the build loads first.
        const rows = files.map((f) => {
          const source = JSON.stringify(compileCatalog(JSON.parse(readFileSync(f.path, "utf8")), f.path));
          const fileName = languageAssetFileName(f.lang, f.ns, source);
          if (!emitted.has(fileName)) {
            emitted.add(fileName);
            this.emitFile({ type: "asset", fileName, source });
          }
          return `  ${JSON.stringify(`${f.lang}/${f.ns}.json`)}: () => fetchPublicCatalog(${JSON.stringify(base + fileName)}),`;
        });
        const fetcher = JSON.stringify(join(locales, "..", "lib", "i18n", "fetchPublicCatalog.ts").replace(/\\/g, "/"));
        return `import { fetchPublicCatalog } from ${fetcher};\nexport default {\n${rows.join("\n")}\n};\n`;
      }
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
        if (!emitted.has(fileName)) {
          emitted.add(fileName);
          this.emitFile({ type: "asset", fileName, source });
        }
        return `  ${JSON.stringify(`${f.lang}/${f.ns}.json`)}: () => fetchCatalog(${JSON.stringify(base + fileName)}),`;
      });
      const fetcher = JSON.stringify(join(locales, "..", "lib", "i18n", "fetchCatalog.ts").replace(/\\/g, "/"));
      return `import { fetchCatalog } from ${fetcher};\nexport default {\n${rows.join("\n")}\n};\n`;
    },
    transform(code, id) {
      const path = id.split("?")[0].replace(/\\/g, "/");
      if (CATALOG_PATH.test(path)) return { code: JSON.stringify(compileCatalog(JSON.parse(code), path)), map: null };
      // A build puts each module's English beside it; the dev server and Vitest have it all.
      if (!build || id.startsWith("\0") || path.includes("/node_modules/") || !APP_SOURCE.test(path)) return null;
      const names = namespacesNamedIn(code, englishKeys);
      if (!names.length) return null;
      const s = new MagicString(code);
      s.prepend(names.map((ns) => `import ${JSON.stringify(ENGLISH_NAMESPACE_PREFIX + ns)};`).join("") + "\n");
      return { code: s.toString(), map: s.generateMap({ hires: true, source: id }) };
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
 *  - One language's whole catalog ≤ 350 kB, summed per namespace (raised from 250 kB at L1 batch 10,
 *    #2614 comment 168499: the per-screen and entry budgets are what a user downloads).
 *  - English in the entry ≤ 150 kB: every user downloads it before the first paint. A namespace's
 *    English ships beside the code that names it (`englishRegistry.ts`), so what counts is the
 *    English of the code the entry loads statically, which the build passes as `englishEntry`. */
export const CATALOG_BUDGET = { namespace: 12_000, active: 60_000, language: 350_000, englishEntry: 150_000 } as const;

/** The server catalogs' own budget (#2614 comment 171286). They never reach a browser, so the
 *  350 kB above (what a browser caches) doesn't count them: one namespace ≤ 12 kB (split `errors`
 *  by area), one language's server catalogs ≤ 185 kB, gzip of the source JSON the server reads.
 *  Raised from 150 kB at L2 step F's API sessions, chat and memory batch (de 153.7 kB, +20 %). */
export const SERVER_CATALOG_BUDGET = { namespace: 12_000, language: 185_000 } as const;

/** The server budget's verdict, one line per language and every breach. */
export function checkServerCatalogBudget(
  sizes: readonly CatalogSize[],
  budget = SERVER_CATALOG_BUDGET,
): { report: string[]; errors: string[] } {
  const report: string[] = [];
  const errors: string[] = [];
  const kb = (n: number) => `${(n / 1000).toFixed(1)} kB`;
  const langs = [...new Set(sizes.map((s) => s.lang))].sort();
  for (const lang of langs) {
    const rows = sizes.filter((s) => s.lang === lang);
    const total = rows.reduce((n, r) => n + r.gzip, 0);
    report.push(`${lang} (server): ${kb(total)} gzip in ${rows.length} namespaces`);
    for (const r of rows) {
      if (!isServerNamespace(r.ns)) errors.push(`${lang}/${r.ns}: not a server namespace (serverNamespaces.json)`);
      if (r.gzip > budget.namespace) errors.push(`${lang}/${r.ns}: ${kb(r.gzip)} gzip, over the ${kb(budget.namespace)} namespace budget: split it by area`);
    }
    if (total > budget.language) errors.push(`${lang} (server): ${kb(total)} gzip, over the ${kb(budget.language)} server budget`);
  }
  return { report, errors };
}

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
  /** The English namespaces in the entry's static graph; all of English when absent. */
  englishEntry?: ReadonlySet<string>,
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
    if (lang === "en") {
      const inEntry = englishEntry ? rows.filter((r) => englishEntry.has(r.ns)) : rows;
      const entry = inEntry.reduce((n, r) => n + r.gzip, 0);
      if (englishEntry) report.push(`en in the entry: ${kb(entry)} gzip in ${inEntry.length} namespaces`);
      if (entry > budget.englishEntry) {
        errors.push(`en: ${kb(entry)} gzip in the entry, over the ${kb(budget.englishEntry)} budget: move namespaces out with their screens`);
      }
    }
  }
  return { report, errors };
}
