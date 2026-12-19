import { LinguiContext } from "@lingui/react";
import { useCallback, useContext } from "react";
import { i18n, pickId } from "./runtime";

/** `t` for a component: re-renders the component when the language (or the wording style)
 *  changes. Outside the provider (a component rendered on its own, as most tests do) it reads the
 *  runtime's active language without subscribing, like `LanguageCtx`'s inert default. */
export function useT(): (id: string, values?: Record<string, unknown>) => string {
  const _ = useContext(LinguiContext)?._;
  return useCallback(
    (id: string, values?: Record<string, unknown>) => (_ ? _(pickId(id), values) : i18n._(pickId(id), values)),
    [_],
  );
}
