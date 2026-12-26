import { api } from "../../lib/api";
import type { HqSuggestion } from "../../types/hq";
import { usePolled } from "../dashboard/usePolled";
import a from "./AskConsole.module.css";
import { HqHints } from "./HqHints";

const POLL_MS = 120_000;

/** Home's suggestions (#2850): HQ's own first, the example questions in what is left of three.
 *  A failed first read shows the examples (a suggestion is optional, so nothing is reported
 *  missing); a failed refresh keeps what is there, as every home part does. The
 *  rows keep their place, unseen, until the first answer: an example must not turn into something
 *  else under the pointer. */
export function HqHomeHints({
  locked,
  onPick,
}: {
  locked: boolean;
  onPick: (text: string, suggestion?: string) => void;
}) {
  const [state] = usePolled<HqSuggestion[]>("hqSuggestions", api.hqSuggestions, POLL_MS);
  const own = state.status === "ok" ? state.data : [];
  return (
    <div className={state.status === "loading" ? a.hqHintsWait : undefined}>
      <HqHints locked={locked} onPick={onPick} own={own} plain />
    </div>
  );
}
