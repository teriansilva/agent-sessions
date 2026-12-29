/** The public viewers' message runtime (#2614 L1): `share.html`, `reply.html` and `artifact.html`.
 *
 *  A visitor isn't the operator, so the language is the VISITOR's: the first shipped language
 *  among the browser's own (`navigator.languages`), else English. Nothing else chooses it: not the
 *  operator's `ui_language`, not the admin cookie, and not the operator app's device cache in this
 *  origin's localStorage (`tr-ui-language`), which the operator's own browser holds when they open
 *  their own link. This module never reads storage or cookies, and never imports the operator's
 *  runtime (`runtime.ts`, `LanguageProvider`, `boot.ts`); the viewer bundle tests pin that.
 *
 *  - English is active at import, so the first paint is English with no await, and the page never
 *    waits for a catalog: a share link's unlock (and the token leaving the address bar) is not
 *    delayed by it. A viewer's English ships beside its code (`catalogPlugin.ts`).
 *  - Another language loads only the public namespaces (`publicNamespaces.json`) through
 *    `virtual:i18n-public-catalogs`, without credentials, laid over English: a key it lacks, or a
 *    file that failed, reads English. Components re-render through Lingui's provider when it lands.
 *  - No picker, no neutral wording switch and no pseudo-locale: a visitor's page has no settings. */
import { i18n, type Messages } from "@lingui/core";
import publicCatalogs from "virtual:i18n-public-catalogs";
import { ENGLISH } from "./englishRegistry";
import { bestMatch, SOURCE_LANGUAGE } from "./languages";
import PUBLIC_NAMESPACES from "./publicNamespaces.json";

export { i18n };
export { t } from "./translate";
export { useViewerT } from "./useViewerT";

type Loaders = Record<string, () => Promise<Messages>>;

if (!i18n.locale) i18n.loadAndActivate({ locale: SOURCE_LANGUAGE, messages: ENGLISH });

/** The browser's own languages, best first; nothing when it has none to say. */
export function visitorLanguages(): readonly string[] {
  try {
    return navigator.languages?.length ? navigator.languages : [navigator.language].filter(Boolean);
  } catch {
    return [];
  }
}

/** The language this visitor reads: the first shipped one among `tags`, else English. */
export function visitorLanguage(tags: readonly string[] = visitorLanguages()): string {
  return bestMatch(tags) ?? SOURCE_LANGUAGE;
}

function setHtmlLang(lang: string): void {
  try {
    document.documentElement.lang = lang;
  } catch {
    /* no document: nothing to label */
  }
}

/** Activate the visitor's language for `namespaces` (each must be public). Resolves with the
 *  language now active: English when the browser asks for nothing shipped, or when no namespace
 *  of the language could be read. A namespace that failed reads English.
 *
 *  `owns` is asked once the catalogs are in, right before anything is activated: a page that
 *  handed the language to someone else meanwhile (the connect page mounting the operator app,
 *  whose runtime shares this Lingui instance) answers false, and then nothing changes. */
export async function startVisitorLanguage(
  namespaces: readonly string[],
  tags: readonly string[] = visitorLanguages(),
  files: Loaders = publicCatalogs,
  owns: () => boolean = () => true,
): Promise<string> {
  for (const ns of namespaces) {
    if (!(PUBLIC_NAMESPACES as string[]).includes(ns)) throw new Error(`${ns} is not a public namespace`);
  }
  const lang = visitorLanguage(tags);
  if (lang === SOURCE_LANGUAGE) {
    setHtmlLang(lang);
    return lang;
  }
  const settled = await Promise.allSettled(
    namespaces.map(async (ns) => {
      const load = files[`${lang}/${ns}.json`];
      if (!load) throw new Error(`no ${lang} ${ns}`);
      return [ns, await load()] as const;
    }),
  );
  if (!owns()) return i18n.locale;
  const loaded = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (!loaded.length) {
    setHtmlLang(SOURCE_LANGUAGE);
    return SOURCE_LANGUAGE;
  }
  const messages: Messages = { ...ENGLISH };
  for (const [ns, catalog] of loaded) for (const [key, msg] of Object.entries(catalog)) messages[`${ns}.${key}`] = msg;
  i18n.loadAndActivate({ locale: lang, messages });
  setHtmlLang(lang);
  return lang;
}
