/** `t` for a component the public viewers render (#2614 L1), and for the few the operator app
 *  shares with them (the public header). Viewer-safe: it reads only Lingui's provider and the
 *  shared `translate.ts`, never the operator's runtime or its language state. */
import { i18n } from "@lingui/core";
import { LinguiContext } from "@lingui/react";
import { useCallback, useContext } from "react";
import { pickId } from "./translate";

/** Re-renders the component when the language lands. Outside the
 *  provider (a component test) it reads the active language without subscribing. */
export function useViewerT(): (id: string, values?: Record<string, unknown>) => string {
  const _ = useContext(LinguiContext)?._;
  return useCallback(
    (id: string, values?: Record<string, unknown>) => (_ ? _(pickId(id), values) : i18n._(pickId(id), values)),
    [_],
  );
}
