/** The UI's message runtime (#2614): Lingui, with English shipped beside the code that uses it and
 *  every other language loaded on demand.
 *
 *  - English is active synchronously at import, so the first paint (and every test) is English
 *    with no flash and no await. The app frame's namespaces are in the entry; every other
 *    namespace's English ships in the chunk of the code that names its messages and registers as
 *    that chunk runs, before its screen renders (`englishRegistry.ts`, `catalogPlugin.ts`).
 *  - Another language loads one namespace at a time, laid OVER English, so a key a language
 *    lacks, or a namespace whose file failed to load (offline, or gone after an upgrade), shows
 *    English, never a blank or a key. A namespace that failed is tried again by
 *    {@link retryIncompleteLanguage} (the app calls it on navigation).
 *  - Namespaces load per screen (#2814's hold point): a namespace loads the first time the UI asks
 *    for one of its messages. A switch loads the namespaces this page has used before it
 *    activates; a boot loads the ones this device used before in the same section of the app
 *    (remembered in localStorage), so neither paints the screen in English first.
 *  - The white-label neutral wording (#2551 W4) is a sibling key `<id>_neutral` that {@link t}
 *    prefers while the neutral style is on. Plurals, interpolation and rich text stay Lingui's.
 *
 *  Catalogs are `src/locales/<lang>/<namespace>.json` (ICU source strings), compiled at build by
 *  `catalogPlugin.ts`; a message's id is `<namespace>.<key>`. A built app fetches another
 *  language's compiled JSON from `assets/i18n/<lang>/`, which the service worker keeps on first
 *  use and never precaches. */
import { i18n, type Messages } from "@lingui/core";
import foreignCatalogs from "virtual:i18n-catalogs";
import englishLoaders from "virtual:i18n-english";
import { CORE_NAMESPACES } from "./coreNamespaces";
import { ENGLISH, englishArrived, onEnglishArrival, registerEnglish } from "./englishRegistry";
import { SOURCE_LANGUAGE } from "./languages";
import { setNeutralWording, setUseListener } from "./translate";

export { i18n };
export { CORE_NAMESPACES, ENGLISH };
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

/** Every other language's catalogs, loaded on demand: fetched JSON in a build, a dynamic import in
 *  the dev server and in tests (`catalogPlugin.ts`). */
const LAZY_FILES: Record<string, () => Promise<Catalog>> = foreignCatalogs;

i18n.loadAndActivate({ locale: SOURCE_LANGUAGE, messages: ENGLISH });

/** One language's catalogs, each namespace on its own; a namespace that fails is left out and the
 *  result says so. `namespaces` limits it to those (all of the language's when absent). */
export async function loadLanguage(
  lang: string,
  files: Record<string, () => Promise<Catalog>> = LAZY_FILES,
  namespaces?: Iterable<string>,
): Promise<{ messages: Catalog; complete: boolean }> {
  const only = namespaces ? new Set(namespaces) : null;
  const mine = Object.entries(files).filter(([p]) => p.split("/").at(-2) === lang && (!only || only.has(nsOf(p))));
  const settled = await Promise.allSettled(mine.map(async ([p, load]) => [p, await load()] as const));
  const ok: Record<string, Catalog> = {};
  for (const r of settled) if (r.status === "fulfilled") ok[r.value[0]] = r.value[1];
  return { messages: namespaced(ok), complete: settled.every((r) => r.status === "fulfilled") };
}

const nsOf = (path: string) => /([^/]+)\.json$/.exec(path)?.[1] ?? "";

/** The real-browser sweep's switch (#2614 L0): set to `en-XA` in localStorage, the app boots in
 *  the pseudo-locale and stays there. Read only at boot; the module it loads is lazy. */
export const PSEUDO_STORAGE_KEY = "tr-pseudo-locale";
let pseudoActive = false;

let wanted = SOURCE_LANGUAGE;
let generation = 0;

export function setHtmlLang(lang: string): void {
  try {
    document.documentElement.lang = lang;
  } catch {
    /* no document (a worker): nothing to label */
  }
}

// --- Namespaces per screen ----------------------------------------------------------------------

/** One non-English language as far as this page has loaded it. `messages` is English with every
 *  loaded namespace laid over it; it is the object Lingui holds for the language, so a namespace
 *  that arrives later only has to be merged in and announced. */
interface LanguageState {
  messages: Catalog;
  loaded: Set<string>;
  failed: Set<string>;
  inflight: Map<string, Promise<void>>;
}
const states = new Map<string, LanguageState>();
function stateOf(lang: string): LanguageState {
  let st = states.get(lang);
  if (!st) {
    st = { messages: { ...ENGLISH }, loaded: new Set(), failed: new Set(), inflight: new Map() };
    states.set(lang, st);
  }
  return st;
}

/** The loaders of `files`, by language and namespace. */
const indexCache = new WeakMap<object, Map<string, Map<string, () => Promise<Catalog>>>>();
function indexOf(files: Record<string, () => Promise<Catalog>>) {
  let idx = indexCache.get(files);
  if (!idx) {
    idx = new Map();
    for (const [path, load] of Object.entries(files)) {
      const lang = path.split("/").at(-2) ?? "";
      if (!idx.has(lang)) idx.set(lang, new Map());
      idx.get(lang)!.set(nsOf(path), load);
    }
    indexCache.set(files, idx);
  }
  return idx;
}

/** The files the active language loads from (the build's, or a test's). */
let activeFiles: Record<string, () => Promise<Catalog>> = LAZY_FILES;
/** The non-English language a namespace's first use loads for; null in English and the
 *  pseudo-locale, which hold every message already. */
let lazyLang: string | null = null;

let announce: ReturnType<typeof setTimeout> | null = null;
/** Re-render for namespaces that arrived after their language was active: once for every
 *  namespace that lands within a frame, not once each. */
function announceArrivals(lang: string) {
  if (announce !== null || i18n.locale !== lang) return;
  announce = setTimeout(() => {
    announce = null;
    if (i18n.locale === lang) i18n.load(lang, {});
  }, 16);
}

/** Load `ns` of `lang` unless it is loaded, loading or failed (a failed one waits for
 *  {@link retryIncompleteLanguage}). A namespace the language has no file for is English. */
function ensureNamespace(lang: string, ns: string, files = activeFiles): Promise<void> {
  const st = stateOf(lang);
  if (st.loaded.has(ns) || st.failed.has(ns)) return Promise.resolve();
  const pending = st.inflight.get(ns);
  if (pending) return pending;
  const load = indexOf(files).get(lang)?.get(ns);
  if (!load) {
    st.loaded.add(ns);
    return Promise.resolve();
  }
  const p = load()
    .then(
      (messages) => {
        for (const [key, msg] of Object.entries(messages)) st.messages[`${ns}.${key}`] = msg;
        st.loaded.add(ns);
        announceArrivals(lang);
      },
      () => {
        st.failed.add(ns);
      },
    )
    .finally(() => st.inflight.delete(ns));
  st.inflight.set(ns, p);
  return p;
}

/** Vitest loads a language whole on activation, as every build did before per-screen loading, so
 *  a component test can activate German and then render. The per-screen behaviour has its own
 *  tests (`runtime.test.ts`) and the real-browser ones (`e2e/i18n-language-chunks.spec.ts`).
 *  Nothing is remembered for a later boot then: that write lands a second later, inside whichever
 *  test runs by then, and jsdom answers it with a timer of its own. */
let whole = false;
export function loadLanguagesWhole(on: boolean): void {
  whole = on;
}

// The namespaces this page has used, and those this device used before, per section of the app
// (the first segment of the path), so a boot can load what its screen will ask for.
export const SEEN_STORAGE_KEY = "tr-seen-namespaces";
const SEEN_LIMIT = { sections: 64, namespaces: 256 } as const;
const used = new Set<string>();
let seen: Map<string, Set<string>> | null = null;
let lastPath: string | null = null;
let sectionSeen: Set<string> | null = null;
let persist: ReturnType<typeof setTimeout> | null = null;

export const sectionOf = (path: string): string => /^\/([^/]+)/.exec(path)?.[1] ?? "";

function currentPath(): string {
  try {
    return location.pathname;
  } catch {
    return "/";
  }
}

function seenMap(): Map<string, Set<string>> {
  if (seen) return seen;
  seen = new Map();
  try {
    const raw = JSON.parse(localStorage.getItem(SEEN_STORAGE_KEY) ?? "{}") as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [section, list] of Object.entries(raw).slice(0, SEEN_LIMIT.sections)) {
        if (!Array.isArray(list)) continue;
        const names = list.filter((n): n is string => typeof n === "string" && /^[a-z][A-Za-z0-9-]*$/.test(n));
        seen.set(section, new Set(names.slice(0, SEEN_LIMIT.namespaces)));
      }
    }
  } catch {
    /* unreadable or unavailable: nothing remembered */
  }
  return seen;
}

function remember(ns: string) {
  if (whole) return;
  const path = currentPath();
  if (path !== lastPath || !sectionSeen) {
    lastPath = path;
    const map = seenMap();
    const section = sectionOf(path);
    if (!map.has(section) && map.size < SEEN_LIMIT.sections) map.set(section, new Set());
    sectionSeen = map.get(section) ?? null;
  }
  if (!sectionSeen || sectionSeen.has(ns) || sectionSeen.size >= SEEN_LIMIT.namespaces) return;
  sectionSeen.add(ns);
  persist ??= setTimeout(() => {
    persist = null;
    try {
      localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(Object.fromEntries([...seenMap()].map(([k, v]) => [k, [...v]]))));
    } catch {
      /* storage full or off: the next boot loads on first use instead */
    }
  }, 1000);
}

/** Every message the UI asks for names its namespace: remembered for later boots, and loaded now
 *  if the active language doesn't have it yet. */
function noteUse(id: string) {
  const dot = id.indexOf(".");
  if (dot <= 0) return;
  const ns = id.slice(0, dot);
  used.add(ns);
  // Remembering is for a later boot's per-screen loading. A component test loads languages whole,
  // so it remembers nothing, and arms no timer a fake-timer test would count.
  if (!whole) remember(ns);
  ensureEnglish(ns);
  if (lazyLang) {
    const st = states.get(lazyLang);
    if (!st || !(st.loaded.has(ns) || st.failed.has(ns) || st.inflight.has(ns))) void ensureNamespace(lazyLang, ns);
  }
}

// --- English that arrives after the start ------------------------------------------------------

/** The pseudo-locale's catalog builder, once the sweep's mode loaded it. */
let pseudoOf: ((messages: Catalog) => Catalog) | null = null;
let pseudoLocale = "";

/** A namespace's English arrived with its chunk: every language this page holds gets it under
 *  what it has of its own, and a screen that already asked for one of its messages re-renders. */
onEnglishArrival((ns, added) => {
  for (const st of states.values()) {
    for (const [id, msg] of Object.entries(added)) if (!(id in st.messages)) st.messages[id] = msg;
  }
  if (pseudoOf) i18n.load(pseudoLocale, pseudoOf(added));
  else if (used.has(ns)) announceArrivals(i18n.locale);
});

/** A namespace asked for before any module brought its English (a gap in the build's source scan)
 *  is fetched on that first use: its messages show their ids until the fetch lands, then the
 *  screen re-renders in English. A recovery, not a flash-free path: the build's scan is what keeps
 *  a screen's first paint English. */
const englishInflight = new Set<string>();
function ensureEnglish(ns: string) {
  if (englishArrived(ns) || englishInflight.has(ns)) return;
  const load = (englishLoaders as Record<string, () => Promise<Catalog>>)[ns];
  if (!load) return;
  englishInflight.add(ns);
  load().then(
    (messages) => registerEnglish(ns, messages),
    () => englishInflight.delete(ns),
  );
}

setUseListener(noteUse);

/** Make `lang` the UI language. Resolves once it is active, or once a newer call superseded it.
 *  English is immediate. Loads the core namespaces, those this page has used, and those this
 *  device used before in the current section; any other namespace loads on its first use. */
export async function activateLanguage(
  lang: string,
  files: Record<string, () => Promise<Catalog>> = LAZY_FILES,
): Promise<void> {
  if (pseudoActive) return;
  wanted = lang;
  const mine = ++generation;
  if (lang === SOURCE_LANGUAGE) {
    lazyLang = null;
    if (i18n.locale !== lang) i18n.activate(lang);
    setHtmlLang(lang);
    return;
  }
  activeFiles = files;
  lazyLang = lang;
  const need = whole
    ? [...(indexOf(files).get(lang)?.keys() ?? [])]
    : [...new Set([...CORE_NAMESPACES, ...used, ...(seenMap().get(sectionOf(currentPath())) ?? [])])];
  await Promise.all(need.map((ns) => ensureNamespace(lang, ns, files)));
  if (mine !== generation) return;
  const st = stateOf(lang);
  if (i18n.locale !== lang || i18n.messages !== st.messages) i18n.loadAndActivate({ locale: lang, messages: st.messages });
  setHtmlLang(lang);
}

/** Try the active language's failed namespaces again. Cheap when none failed. */
export function retryIncompleteLanguage(): void {
  if (pseudoActive || !lazyLang) return;
  const st = states.get(lazyLang);
  if (!st?.failed.size) return;
  const again = [...st.failed];
  st.failed.clear();
  for (const ns of again) void ensureNamespace(lazyLang, ns);
}

/** Ask for the active language's catalogs once more, results discarded: every namespace this page
 *  has loaded or tried. The app calls it when a service worker first takes control of the page
 *  (`app/swUpdate.ts`): on a fresh install the first load finished before the worker controlled
 *  anything, so the worker never saw it. Asked again through the worker, the catalogs are kept
 *  and the language works offline from then on, without the operator reloading. English (in the
 *  entry) and the pseudo-locale have nothing to keep. */
export async function keepActiveLanguage(files: Record<string, () => Promise<Catalog>> = LAZY_FILES): Promise<void> {
  if (pseudoActive || wanted === SOURCE_LANGUAGE) return;
  const lang = wanted;
  const st = states.get(lang);
  if (!st) return;
  const tried = new Set([...st.loaded, ...st.failed, ...st.inflight.keys()]);
  const byNs = indexOf(files).get(lang);
  await Promise.allSettled([...tried].flatMap((ns) => (byNs?.get(ns) ? [byNs.get(ns)!()] : [])));
}

/** Switch to the pseudo-locale for the rest of this page's life (the sweep's mode). */
export async function activatePseudoLocale(): Promise<void> {
  const { PSEUDO_LOCALE, pseudoCatalog } = await import("./pseudo");
  pseudoActive = true;
  pseudoOf = pseudoCatalog;
  pseudoLocale = PSEUDO_LOCALE;
  lazyLang = null;
  generation++;
  i18n.load(PSEUDO_LOCALE, pseudoCatalog(ENGLISH));
  i18n.activate(PSEUDO_LOCALE);
  setHtmlLang(PSEUDO_LOCALE);
}

/** Test seam: back to English, nothing cached or remembered, neutral off. */
export function resetI18nForTests(): void {
  generation++;
  pseudoActive = false;
  pseudoOf = null;
  wanted = SOURCE_LANGUAGE;
  lazyLang = null;
  activeFiles = LAZY_FILES;
  states.clear();
  used.clear();
  seen = null;
  lastPath = null;
  sectionSeen = null;
  if (persist !== null) clearTimeout(persist);
  persist = null;
  if (announce !== null) clearTimeout(announce);
  announce = null;
  try {
    localStorage.removeItem(SEEN_STORAGE_KEY);
  } catch {
    /* no storage */
  }
  setNeutralWording(false);
  i18n.loadAndActivate({ locale: SOURCE_LANGUAGE, messages: ENGLISH });
  setHtmlLang(SOURCE_LANGUAGE);
}
