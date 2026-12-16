import { createContext, useContext } from "react";
import { SOURCE_LANGUAGE } from "./languages";

export interface LanguageStore {
  /** What the instance chose: `auto` or a shipped code. */
  choice: string;
  /** The language in force on this device. */
  language: string;
  /** Apply at once and persist for the instance; rejects when the server refuses. */
  setChoice: (choice: string) => Promise<void>;
}

/** Inert outside the provider (English, a no-op setter), as the theme's is. */
export const LanguageCtx = createContext<LanguageStore>({
  choice: SOURCE_LANGUAGE,
  language: SOURCE_LANGUAGE,
  setChoice: async () => {},
});

export function useLanguage(): LanguageStore {
  return useContext(LanguageCtx);
}
