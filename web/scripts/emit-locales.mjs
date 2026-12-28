#!/usr/bin/env node
// The server's copy of the catalogs (#2614). The SPA's catalogs live in web/src/locales; the
// server renders pages, notifications and API errors from the SAME files, so this writes the
// ones it needs into the Python package (`src/agent_sessions/locales/`):
//
//   languages.json                 the shipped languages (validates the `ui_language` pref)
//   dates.json                     a day's and a clock's words and order per language
//                                  (`scripts/date-patterns.mjs`, `i18n.format_day`)
//   <lang>/<namespace>.json        only the server's namespaces (SERVER_NAMESPACES)
//
// The output is committed (the server ships without a web build in some installs) and
// `src/lib/i18n/serverLocales.test.ts` regenerates it in memory and fails on any drift. Run it
// after changing a catalog: `node scripts/emit-locales.mjs` (or `npm run build`, which runs it).
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const SRC = join(WEB, "src/locales");
export const OUT = resolve(WEB, "../src/agent_sessions/locales");
/** The namespaces the server renders from; the rest stay in the SPA. One list, shared with the
 *  browser build, which leaves these out (`src/lib/i18n/catalogPlugin.ts`, #2614 L2). */
export const SERVER_NAMESPACES = JSON.parse(readFileSync(join(WEB, "src/lib/i18n/serverNamespaces.json"), "utf8"));

/** Every file the server's copy holds, by path relative to OUT. */
export function localeFiles() {
  const files = {
    "languages.json": readFileSync(join(SRC, "languages.json"), "utf8"),
    "dates.json": readFileSync(join(SRC, "dates.json"), "utf8"),
  };
  for (const lang of readdirSync(SRC, { withFileTypes: true })) {
    if (!lang.isDirectory()) continue;
    for (const ns of SERVER_NAMESPACES) {
      const p = join(SRC, lang.name, `${ns}.json`);
      if (existsSync(p)) files[`${lang.name}/${ns}.json`] = readFileSync(p, "utf8");
    }
  }
  return files;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  rmSync(OUT, { recursive: true, force: true });
  for (const [name, text] of Object.entries(localeFiles())) {
    mkdirSync(dirname(join(OUT, name)), { recursive: true });
    writeFileSync(join(OUT, name), text);
  }
}
