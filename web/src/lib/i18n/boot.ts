import { readStoredLanguage, resolveLanguage, SOURCE_LANGUAGE } from "./languages";
import { activateLanguage, activatePseudoLocale, PSEUDO_STORAGE_KEY, setHtmlLang } from "./runtime";

/** How long the first render waits for a cached non-English language before it paints in
 *  English and switches when the language arrives. */
export const BOOT_LANGUAGE_WAIT_MS = 1500;

/** Before the first render: label the page with the device's cached language and start loading
 *  it. `null` for English (already active: render at once); otherwise a promise that resolves
 *  when the language is active or after the wait, whichever is first. */
export function bootLanguage(): Promise<void> | null {
  if (readPseudo() === "en-XA") return activatePseudoLocale().catch(() => {});
  const lang = resolveLanguage(readStoredLanguage() ?? SOURCE_LANGUAGE);
  setHtmlLang(lang);
  if (lang === SOURCE_LANGUAGE) return null;
  return Promise.race([
    activateLanguage(lang).catch(() => {}),
    new Promise<void>((r) => setTimeout(r, BOOT_LANGUAGE_WAIT_MS)),
  ]);
}

function readPseudo(): string | null {
  try {
    return localStorage.getItem(PSEUDO_STORAGE_KEY);
  } catch {
    return null;
  }
}
