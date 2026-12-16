/** Build-time compilation of the UI catalogs (#2614). Not imported by the app.
 *
 *  `src/locales/<lang>/<namespace>.json` holds ICU source strings, the form translators, the
 *  server (`src/agent_sessions/i18n.py`) and `i18n:check` read. The app ships Lingui's COMPILED
 *  form instead, so the message compiler never reaches the browser: this plugin rewrites each
 *  catalog's JSON before Vite's own JSON plugin turns it into a module. A message outside the
 *  subset (`messageSubset.ts`) fails the build, naming the file and the key; Lingui's own
 *  compiler would ship it as raw text. */
import { compileMessage } from "@lingui/message-utils/compileMessage";
import type { Plugin } from "vite";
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

export function i18nCatalogs(): Plugin {
  return {
    name: "agent-sessions:i18n-catalogs",
    enforce: "pre",
    transform(code, id) {
      const path = id.split("?")[0];
      if (!CATALOG_PATH.test(path)) return null;
      return { code: JSON.stringify(compileCatalog(JSON.parse(code), path)), map: null };
    },
  };
}
