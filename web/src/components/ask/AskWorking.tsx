/** The pending answer (#1171): the NIGHTJAR acquire bar (#1531, the `Loader` acquire look), the step
 *  the ask is on, and how long it has been at it. It replaced a static `…` that looked the same whether the ask had just started or
 *  had been stuck for a minute.
 *
 *  The words come from the server's own progress events, so they say what is actually happening
 *  — how many sessions the catalog holds, how many transcripts Stage 2 is reading — not a
 *  rotation of reassuring phrases. `role="status"` lets a screen reader hear a step change
 *  without the ticking seconds (they are `aria-hidden`), and all motion stops under
 *  the Reduced and Off motion modes (#1531, AskConsole.module.css).
 */
import { useEffect, useState } from "react";

import { useT } from "../../lib/i18n/useT";
import a from "./AskConsole.module.css";
import { askStepLabel, type AskStep } from "./askStep";

export function AskWorking({ step }: { step: AskStep | null }) {
  const t = useT();
  const [started] = useState(() => Date.now());
  const [now, setNow] = useState(started);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const secs = Math.max(0, Math.floor((now - started) / 1000));
  return (
    <div className={a.working} data-testid="ask-working">
      {/* The shared acquire bar (components/hud/nightjar.css): a half-filled track that holds still
          outside Full motion, so a frozen frame still says "working". */}
      <div className={`nj-acquire ${a.scan}`} aria-hidden="true" />
      <div className={a.workingRow}>
        <span role="status" className={a.step} data-testid="ask-step">
          {askStepLabel(step)}
        </span>
        <span className={a.elapsed} aria-hidden="true">
          {t("hqSteps.working.elapsed", { s: String(secs) })}
        </span>
      </div>
    </div>
  );
}
