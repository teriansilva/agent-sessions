/** The UI's message runtime (#2614): Lingui, with English compiled into the entry chunk and every
 *  other language loaded on demand.
 *
 *  - English is loaded and active synchronously at import, so the first paint (and every test)
 *    is English with no flash and no await.
 *  - Another language loads as one chunk per namespace and is laid OVER English, so a key a
 *    language lacks, or a namespace whose chunk failed to load (offline, or gone after an
 *    upgrade), shows English, never a blank or a key. A language that loaded incompletely is
 *    tried again by {@link retryIncompleteLanguage} (the app calls it on navigation).
 *  - The white-label neutral wording (#2551 W4) is a sibling key `<id>_neutral` that {@link t}
 *    prefers while the neutral style is on. Plurals, interpolation and rich text stay Lingui's.
 *
 *  Catalogs are `src/locales/<lang>/<namespace>.json` (ICU source strings), compiled at build by
 *  `catalogPlugin.ts`; a message's id is `<namespace>.<key>`. */
import { i18n, type Messages } from "@lingui/core";
import { SOURCE_LANGUAGE } from "./languages";

export { i18n };

export const NEUTRAL_SUFFIX = "_neutral";

type Catalog = Messages;

/** `{ "./locales/en/shell.json": {…} }` → `{ "shell.nav": …, … }`. */
export function namespaced(files: Record<string, Catalog>): Catalog {
  const out: Catalog = {};
  for (const [path, messages] of Object.entries(files)) {
    const ns = /\/([^/]+)\.json$/.exec(path)?.[1];
    if (!ns) continue;
    for (const [key, msg] of Object.entries(messages)) out[`${ns}.${key}`] = msg;
  }
  return out;
}

const ENGLISH_FILES = import.meta.glob<Catalog>("../../locales/en/*.json", {
  eager: true,
  import: "default",
});
const LAZY_FILES = import.meta.glob<Catalog>(["../../locales/*/*.json", "!../../locales/en/*.json"], {
  import: "default",
});

export const ENGLISH: Catalog = namespaced(ENGLISH_FILES);

i18n.loadAndActivate({ locale: SOURCE_LANGUAGE, messages: ENGLISH });

/** One language's catalogs, each namespace on its own; a namespace that fails is left out and the
 *  result says so. */
export async function loadLanguage(
  lang: string,
  files: Record<string, () => Promise<Catalog>> = LAZY_FILES,
): Promise<{ messages: Catalog; complete: boolean }> {
  const mine = Object.entries(files).filter(([p]) => p.split("/").at(-2) === lang);
  const settled = await Promise.allSettled(mine.map(async ([p, load]) => [p, await load()] as const));
  const ok: Record<string, Catalog> = {};
  for (const r of settled) if (r.status === "fulfilled") ok[r.value[0]] = r.value[1];
  return { messages: namespaced(ok), complete: settled.every((r) => r.status === "fulfilled") };
}

/** The real-browser sweep's switch (#2614 L0): set to `en-XA` in localStorage, the app boots in
 *  the pseudo-locale and stays there. Read only at boot; the module it loads is lazy. */
export const PSEUDO_STORAGE_KEY = "tr-pseudo-locale";
let pseudoActive = false;

let wanted = SOURCE_LANGUAGE;
let generation = 0;
const complete = new Set<string>([SOURCE_LANGUAGE]);

export function setHtmlLang(lang: string): void {
  try {
    document.documentElement.lang = lang;
  } catch {
    /* no document (a worker): nothing to label */
  }
}

/** Make `lang` the UI language. Resolves once it is active, or once a newer call superseded it.
 *  English is immediate. */
export async function activateLanguage(
  lang: string,
  files?: Record<string, () => Promise<Catalog>>,
): Promise<void> {
  if (pseudoActive) return;
  wanted = lang;
  const mine = ++generation;
  if (complete.has(lang)) {
    if (i18n.locale !== lang) i18n.activate(lang);
    setHtmlLang(lang);
    return;
  }
  const { messages, complete: whole } = await loadLanguage(lang, files);
  if (mine !== generation) return;
  i18n.load(lang, { ...ENGLISH, ...messages });
  if (whole) complete.add(lang);
  i18n.activate(lang);
  setHtmlLang(lang);
}

/** Try the wanted language again when its last load was incomplete. Cheap otherwise. */
export function retryIncompleteLanguage(): void {
  if (!pseudoActive && !complete.has(wanted)) void activateLanguage(wanted);
}

/** Switch to the pseudo-locale for the rest of this page's life (the sweep's mode). */
export async function activatePseudoLocale(): Promise<void> {
  const { PSEUDO_LOCALE, pseudoCatalog } = await import("./pseudo");
  pseudoActive = true;
  generation++;
  i18n.load(PSEUDO_LOCALE, pseudoCatalog(ENGLISH));
  i18n.activate(PSEUDO_LOCALE);
  setHtmlLang(PSEUDO_LOCALE);
}

let neutral = false;

/** The white-label neutral wording style (#2551 W4). Re-renders every translated string. */
export function setNeutralWording(on: boolean): void {
  if (neutral === on) return;
  neutral = on;
  i18n.activate(i18n.locale);
}

export function pickId(id: string, messages: Catalog = i18n.messages, on: boolean = neutral): string {
  const alt = id + NEUTRAL_SUFFIX;
  return on && Object.prototype.hasOwnProperty.call(messages, alt) ? alt : id;
}

/** A message in the active language. Outside React, or in code that re-reads on change itself;
 *  components use `useT()` so they re-render when the language changes. */
export function t(id: string, values?: Record<string, unknown>): string {
  return i18n._(pickId(id), values);
}

/** Test seam: back to English, nothing cached, neutral off. */
export function resetI18nForTests(): void {
  generation++;
  pseudoActive = false;
  wanted = SOURCE_LANGUAGE;
  complete.clear();
  complete.add(SOURCE_LANGUAGE);
  neutral = false;
  i18n.loadAndActivate({ locale: SOURCE_LANGUAGE, messages: ENGLISH });
  setHtmlLang(SOURCE_LANGUAGE);
}
