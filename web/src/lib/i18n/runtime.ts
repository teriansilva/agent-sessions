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
 *  `catalogPlugin.ts`; a message's id is `<namespace>.<key>`. A built app fetches another
 *  language's compiled JSON from `assets/i18n/<lang>/`, which the service worker keeps on first
 *  use and never precaches. */
import { i18n, type Messages } from "@lingui/core";
import foreignCatalogs from "virtual:i18n-catalogs";
import { SOURCE_LANGUAGE } from "./languages";
import { setNeutralWording } from "./translate";

export { i18n };
export { NEUTRAL_SUFFIX, pickId, setNeutralWording, t } from "./translate";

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
/** Every other language's catalogs, loaded on demand: fetched JSON in a build, a dynamic import in
 *  the dev server and in tests (`catalogPlugin.ts`). */
const LAZY_FILES: Record<string, () => Promise<Catalog>> = foreignCatalogs;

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

/** Ask for the active language's catalogs once more, results discarded. The app calls it when a
 *  service worker first takes control of the page (`app/swUpdate.ts`): on a fresh install the
 *  first load finished before the worker controlled anything, so the worker never saw it. Asked
 *  again through the worker, the catalogs are kept and the language works offline from then on,
 *  without the operator reloading. English (in the entry) and the pseudo-locale have nothing to
 *  keep. */
export async function keepActiveLanguage(files: Record<string, () => Promise<Catalog>> = LAZY_FILES): Promise<void> {
  if (pseudoActive || wanted === SOURCE_LANGUAGE) return;
  const lang = wanted;
  await Promise.allSettled(
    Object.entries(files)
      .filter(([p]) => p.split("/").at(-2) === lang)
      .map(([, load]) => load()),
  );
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

/** Test seam: back to English, nothing cached, neutral off. */
export function resetI18nForTests(): void {
  generation++;
  pseudoActive = false;
  wanted = SOURCE_LANGUAGE;
  complete.clear();
  complete.add(SOURCE_LANGUAGE);
  setNeutralWording(false);
  i18n.loadAndActivate({ locale: SOURCE_LANGUAGE, messages: ENGLISH });
  setHtmlLang(SOURCE_LANGUAGE);
}
