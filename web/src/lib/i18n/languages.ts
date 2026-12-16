/** The languages this build ships (#2614), from the one list the server validates against too
 *  (`src/locales/languages.json`, copied to the server by `scripts/emit-locales.mjs`). A language
 *  appears here when its phase lands; the picker never offers one that doesn't ship. */
import rows from "../../locales/languages.json";

export interface Language {
  /** BCP 47 code: `en`, `de`, `pt-BR`. */
  code: string;
  /** The language in its own name ("Deutsch"), as the picker shows it. */
  name: string;
  /** No native speaker has reviewed it yet: shown with a beta chip. */
  beta: boolean;
}

export const LANGUAGES: readonly Language[] = rows;
export const SOURCE_LANGUAGE = "en";
/** The `ui_language` choice that follows the browser. */
export const AUTO = "auto";

export function isShipped(code: unknown): code is string {
  return typeof code === "string" && LANGUAGES.some((l) => l.code === code);
}

/** A valid `ui_language` pref: `auto` or a shipped code. */
export function isLanguageChoice(value: unknown): value is string {
  return value === AUTO || isShipped(value);
}

/** The first shipped language among `tags` (best first): the exact code (`pt-BR`), else its
 *  primary subtag (`de-AT` → `de`), else a shipped regional variant of it (`pt` → `pt-BR`).
 *  Mirrors `i18n.best_match` on the server. */
export function bestMatch(tags: readonly string[]): string | null {
  for (const tag of tags) {
    const t = tag.toLowerCase();
    const primary = t.split("-")[0];
    const hit =
      LANGUAGES.find((l) => l.code.toLowerCase() === t) ??
      LANGUAGES.find((l) => l.code.toLowerCase() === primary) ??
      LANGUAGES.find((l) => l.code.toLowerCase().split("-")[0] === primary);
    if (hit) return hit.code;
  }
  return null;
}

function browserLanguages(): readonly string[] {
  try {
    return navigator.languages?.length ? navigator.languages : [navigator.language].filter(Boolean);
  } catch {
    return [];
  }
}

/** The language a choice means on this device: `auto` follows the browser, an unknown value is
 *  English. */
export function resolveLanguage(choice: unknown, tags: readonly string[] = browserLanguages()): string {
  if (choice === AUTO) return bestMatch(tags) ?? SOURCE_LANGUAGE;
  return isShipped(choice) ? choice : SOURCE_LANGUAGE;
}

/** The device cache of the choice, read synchronously at boot so a non-English UI is chosen
 *  before the first paint. The server's value replaces it when /api/config arrives (the language
 *  is the instance's, not the device's). */
export const LANGUAGE_STORAGE_KEY = "tr-ui-language";

export function readStoredLanguage(): string | null {
  try {
    const v = localStorage.getItem(LANGUAGE_STORAGE_KEY);
    return isLanguageChoice(v) ? v : null;
  } catch {
    return null;
  }
}

export function storeLanguage(choice: string): void {
  try {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, choice);
  } catch {
    /* storage disabled: the server's value still applies on every load */
  }
}
