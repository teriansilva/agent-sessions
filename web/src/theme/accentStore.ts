import { createContext, useContext } from "react";
import { DEFAULT_ACCENT } from "./accent";

export interface AccentStore {
  accent: string; // normalized #rrggbb
  /** The operator's own choice on this device, `null` while they have none (#2551: a brand's
   *  accent then applies). `undefined` from a provider that doesn't track it: read as `accent`. */
  own?: string | null;
  setAccent: (hex: string) => void;
}

/** Current brand accent + setter. Default value is inert (the default accent, no-op setter)
 *  so a consumer rendered outside the provider degrades gracefully rather than throwing. */
export const AccentCtx = createContext<AccentStore>({
  accent: DEFAULT_ACCENT,
  setAccent: () => {},
});

export function useAccent(): AccentStore {
  return useContext(AccentCtx);
}
