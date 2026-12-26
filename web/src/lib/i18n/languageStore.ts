import { createContext, useContext } from "react";
import { SOURCE_LANGUAGE } from "./languages";

export interface LanguageStore {
  /** What the instance chose: `auto` or a shipped code. */
  choice: string;
  /** The language in force on this device. */
  language: string;
  /** Apply at once and persist for the instance; rejects when the server refuses. Ignored (resolves)
   *  while an earlier pick is still settling. */
  setChoice: (choice: string) => Promise<void>;
  /** A pick is being saved or read back; another pick is ignored until it settles. */
  saving: boolean;
  /** The server accepted the last pick but this page has not read it back yet (the refresh after
   *  the save failed): `choice` shows the accepted pick, and the pickers say it is unconfirmed. */
  unconfirmed: boolean;
  /** Read the config again; resolves whether a fresh one landed. */
  recheck: () => Promise<boolean>;
}

/** Inert outside the provider (English, a no-op setter), as the theme's is. */
export const LanguageCtx = createContext<LanguageStore>({
  choice: SOURCE_LANGUAGE,
  language: SOURCE_LANGUAGE,
  setChoice: async () => {},
  saving: false,
  unconfirmed: false,
  recheck: async () => false,
});

export function useLanguage(): LanguageStore {
  return useContext(LanguageCtx);
}
