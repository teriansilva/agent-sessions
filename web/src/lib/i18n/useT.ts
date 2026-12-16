import { useLingui } from "@lingui/react";
import { useCallback } from "react";
import { pickId } from "./runtime";

/** `t` for a component: re-renders the component when the language (or the wording style)
 *  changes. */
export function useT(): (id: string, values?: Record<string, unknown>) => string {
  const { _ } = useLingui();
  return useCallback((id: string, values?: Record<string, unknown>) => _(pickId(id), values), [_]);
}
