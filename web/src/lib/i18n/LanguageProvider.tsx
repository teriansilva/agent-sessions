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
  /** A pick the server ACCEPTED that no read has confirmed yet: the refresh after the save failed or
   *  was superseded. Held until a read confirms it, because the config on screen may predate the
   *  write: a refresh that landed while the save was in flight still names the previous language,
   *  and showing it would say the save did nothing when the server holds the new one.
   *
   *  Only two things end the hold: a config that CARRIES the accepted pick, or a read this provider
   *  issued after the write committed and saw land (the save's own refresh, or the pickers' Check
   *  again). Any other config, whatever it says, may be a pre-commit snapshot and confirms nothing.
   *  The pickers say the pick is unconfirmed and offer Check again. */
  const [accepted, setAccepted] = useState<string | null>(null);
  // Confirmed by a config that carries it: dropped during render (React's derived-state pattern), so
  // a later config naming another language is never overridden by a pick that was already settled.
  if (accepted !== null && config?.ui_language === accepted) setAccepted(null);
  const server = config?.ui_language;
  const choice = pending ?? accepted ?? (isLanguageChoice(server) ? server : cached);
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

  /** One save at a time (Hermes 9904): a pick while one is still settling (its POST or its
   *  read-back) is ignored, so an older save can never settle over a newer one. A ref, so two picks
   *  in one frame see it. `op` numbers every save and every Check again: only the newest may end a
   *  hold, so a re-read that started before a save cannot clear that save's hold. */
  const saving = useRef(false);
  const op = useRef(0);

  const setChoice = useCallback(
    async (next: string) => {
      if (saving.current) return;
      saving.current = true;
      const mine = ++op.current;
      const before = accepted ?? (isLanguageChoice(server) ? server : readStoredLanguage());
      setPending(next);
      storeLanguage(next);
      try {
        try {
          await api.setUiLanguage(next);
        } catch (e) {
          // Refused: the device cache goes back too, so the next load never paints the refused pick,
          // and the page falls back to what the server holds.
          if (before) storeLanguage(before);
          setPending(null);
          throw e;
        }
        // Accepted. This refresh is issued after the write committed, so if it lands it is the
        // server's answer and ends any hold; a failed or superseded one leaves the pick held as
        // accepted-but-unconfirmed (see `accepted`).
        let fresh: boolean;
        try {
          fresh = await reloadConfig();
        } catch {
          fresh = false;
        }
        if (op.current === mine) setAccepted(fresh ? null : next);
        setPending(null);
      } finally {
        saving.current = false;
      }
    },
    [accepted, reloadConfig, server],
  );

  const recheck = useCallback(async () => {
    if (saving.current) return false; // the save's own read-back settles it
    const mine = ++op.current;
    let fresh: boolean;
    try {
      fresh = await reloadConfig();
    } catch {
      fresh = false;
    }
    // Issued after the write committed: if it landed, the server's answer is on screen, whatever it
    // is, unless a save started since, whose own read-back owns the outcome.
    if (fresh && op.current === mine) setAccepted(null);
    return fresh;
  }, [reloadConfig]);

  return (
    <LanguageCtx.Provider value={{ choice, language, setChoice, saving: pending !== null, unconfirmed: accepted !== null, recheck }}>
      <I18nProvider i18n={i18n}>{children}</I18nProvider>
    </LanguageCtx.Provider>
  );
}
