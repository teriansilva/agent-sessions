import { I18nProvider } from "@lingui/react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useConfig, useConfigReload } from "../../app/config";
import { api } from "../api";
import { AUTO, isLanguageChoice, readStoredLanguage, resolveLanguage, SOURCE_LANGUAGE, storeLanguage } from "./languages";
import { LanguageCtx } from "./languageStore";
import { activateLanguage, i18n } from "./runtime";

/** Owns the UI language (#2614). Must render inside <ConfigProvider>.
 *
 *  The language is the INSTANCE's (one operator): the server's `ui_language` wins whenever
 *  /api/config carries it, and the device cache only chooses the first paint before it arrives.
 *  (The theme is the other way round, where the device wins; a language that differed per
 *  device would make every notification and background text disagree with some screen.)
 *
 *  With `auto` this device follows its browser, and reports what it resolved as
 *  `ui_language_effective`, the language unattended work (push, background text) uses. Only
 *  when the reported value differs, so a device reports once, not on every load. */
export function LanguageProvider({ children }: { children: ReactNode }) {
  const config = useConfig();
  const reloadConfig = useConfigReload();
  const [cached] = useState<string>(() => readStoredLanguage() ?? SOURCE_LANGUAGE);
  /** A pick being saved: shown at once, until the config that carries it has been read. */
  const [pending, setPending] = useState<string | null>(null);
  const server = config?.ui_language;
  const choice = pending ?? (isLanguageChoice(server) ? server : cached);
  const language = resolveLanguage(choice);

  useEffect(() => {
    if (isLanguageChoice(server)) storeLanguage(server);
  }, [server]);

  useEffect(() => {
    void activateLanguage(language);
  }, [language]);

  const reported = useRef<string | null>(null);
  const effective = config?.ui_language_effective;
  useEffect(() => {
    // `choice` too: until the server's `auto` has reached this device's state, `language` is still
    // the cached one, and reporting it would record a language this browser doesn't resolve to.
    if (server !== AUTO || choice !== AUTO) return;
    if (effective === language || reported.current === language) return;
    reported.current = language;
    api.reportUiLanguage(language).catch(() => {
      reported.current = null; // try again on the next change or load
    });
  }, [server, choice, effective, language]);

  const setChoice = useCallback(
    async (next: string) => {
      setPending(next);
      storeLanguage(next);
      try {
        await api.setUiLanguage(next);
        await reloadConfig();
      } finally {
        // A refused save falls back to the server's choice (and its cache, on the next read).
        setPending(null);
      }
    },
    [reloadConfig],
  );

  return (
    <LanguageCtx.Provider value={{ choice, language, setChoice }}>
      <I18nProvider i18n={i18n}>{children}</I18nProvider>
    </LanguageCtx.Provider>
  );
}
